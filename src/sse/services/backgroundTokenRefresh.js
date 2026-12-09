// Background proactive OAuth token refresh — independent of inbound requests.
// Fail-open everywhere: tick errors and per-connection failures never kill the interval.

import * as log from "../utils/logger.js";
import { getRefreshLeadMs } from "../../../open-sse/services/tokenRefresh.js";
import { PROVIDER_OAUTH } from "../../../open-sse/config/providers.js";
import { getCredentialExpiryMs, shouldRefreshCredentials } from "../../../open-sse/services/oauthCredentialManager.js";
import { noteRefreshFailure, clearRefreshFailure } from "../../../open-sse/services/refreshFailureBuffer.js";

/** Refresh when expiry is within 30 minutes (or the provider on-request lead, whichever larger). */
import { isBrowser } from "../../shared/utils/typeChecks.js";
export const BACKGROUND_REFRESH_LEAD_MS = 30 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const INITIAL_DELAY_MS = 10 * 1000;

let started = false;
let intervalHandle = null;
let initialTimeoutHandle = null;
let tickRunning = false;

function isTruthyEnv(value) {
  if (value == null || value === "") return false;
  const v = String(value).trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function isNonServerRuntime() {
  if (isBrowser()) return true;
  const phase = process.env.NEXT_PHASE || "";
  if (
  phase === "phase-production-build" ||
  phase === "phase-export" ||
  phase === "phase-static")
  {
    return true;
  }
  // Next.js build / static generation markers
  if (process.env.NEXT_RUNTIME === "edge") return true;
  return false;
}

/**
 * Pure selection: OAuth connections with a refreshToken whose access token
 * expires within max(provider on-request lead, BACKGROUND_REFRESH_LEAD_MS).
 *
 * @param {Array<object>} connections
 * @param {number} [nowMs]
 * @returns {Array<object>}
 */
export function selectConnectionsNeedingRefresh(connections, nowMs = Date.now()) {
  if (!Array.isArray(connections) || connections.length === 0) return [];

  const out = [];
  for (const conn of connections) {
    if (!conn) continue;

    const authType = String(conn.authType || "").toLowerCase().replace(/_/g, "");
    if (authType !== "oauth") continue;
    if (!conn.refreshToken) continue;

    const expiresAtMs = getCredentialExpiryMs(conn);
    if (expiresAtMs === null) continue;

    const providerLead = getRefreshLeadMs(conn.provider);
    const leadMs = Math.max(
      Number.isFinite(providerLead) ? providerLead : 0,
      BACKGROUND_REFRESH_LEAD_MS
    );

    if (expiresAtMs - nowMs < leadMs) {
      out.push(conn);
      continue;
    }

    // Age-based renewal (oauth.maxRefreshAgeMs) is otherwise only evaluated on
    // the request path, so an idle account is never rotated: CodeBuddy CN issues
    // a ~28-day access token beside a ~30-day refresh token, and an unused grant
    // is invalidated server-side before the expiry lead ever fires. Reuse the
    // request-path predicate so a row with no lastRefreshAt also renews once
    // here (and gets its stamp persisted) instead of waiting for the first use.
    const maxAgeMs = Number(PROVIDER_OAUTH[conn.provider]?.maxRefreshAgeMs);
    if (Number.isFinite(maxAgeMs) && maxAgeMs > 0 && shouldRefreshCredentials(conn.provider, conn, nowMs)) {
      out.push(conn);
    }
  }
  return out;
}

async function loadActiveConnections() {
  // Dynamic import avoids circular load with db / app graph at module eval time.
  const { getProviderConnections } = await import("../../lib/db/repos/connectionsRepo.js");
  return getProviderConnections({ isActive: true });
}

async function refreshOne(connection) {
  // checkAndRefreshToken belongs to the request path: it swallows refresh
  // failures and returns the credentials it started with, so its return value
  // says nothing about whether the renewal worked. This tick needs the raw
  // outcome, which is exactly checkAndRefreshToken's first step — call the same
  // refreshProviderCredentials, so the backoff here is measured against the same
  // single-use refresh token the request path spends.
  const { refreshProviderCredentials, resolveCredentialProxyOptions, providerKeepsSignInOnDailyRenewal } = await import(
    "../../../open-sse/services/oauthCredentialManager.js"
  );
  const { updateProviderCredentials } = await import("./tokenRefresh.js");

  const refreshed = await refreshProviderCredentials(
    connection.provider,
    connection,
    log,
    resolveCredentialProxyOptions(connection, null)
  );
  if (refreshed && (refreshed.accessToken || refreshed.apiKey || refreshed.copilotToken)) {
    // The grant is alive, so any backoff an earlier blip earned is over.
    clearRefreshFailure(connection.id);
    return updateProviderCredentials(connection.id, {
      ...refreshed,
      existingProviderSpecificData: connection.providerSpecificData
    });
  }
  // A null result (or an error object) is the "failed without proving the grant
  // dead" case: hold the account for a growing window and leave the row alone.
  // Going through checkAndRefreshToken instead would retry this on the very next
  // tick, spending the same refresh token again.
  const { failures, retryInMs } = noteRefreshFailure(connection.id);
  // For a sign-in that is renewed on a timer, a failed renewal is the whole
  // failure mode: nobody reads this loop's log, so the account is first noticed
  // when the vendor ends the grant. Say it in the words a sign-out report can be
  // matched to, and say why the old token is being kept.
  const keptBecause = providerKeepsSignInOnDailyRenewal(connection.provider) ?
  "its current access token is kept, and renewal is tried again after the wait" :
  "backing off, row untouched";
  log.warn("BG_TOKEN_REFRESH", `Renewal failed without proving the grant dead; ${keptBecause}`, {
    id: connection.id,
    provider: connection.provider,
    failures,
    retryInMs,
    refreshTokenExpiresAt: connection.providerSpecificData?.refreshExpiresAt ?? null
  });
  return null;
}

/**
 * One scheduler tick. Fail-open at top level and per connection.
 * @param {{ loadConnections?: Function, refreshConnection?: Function }} [deps]
 */
export async function runBackgroundTokenRefreshTick(deps = {}) {
  if (tickRunning) {
    log.debug("BG_TOKEN_REFRESH", "Tick already running, skip");
    return;
  }
  tickRunning = true;
  try {
    const load = deps.loadConnections || loadActiveConnections;
    const refresh = deps.refreshConnection || refreshOne;

    const connections = await load();
    const due = selectConnectionsNeedingRefresh(connections, Date.now());

    if (due.length === 0) {
      log.debug("BG_TOKEN_REFRESH", "No connections due for refresh", {
        active: Array.isArray(connections) ? connections.length : 0
      });
      return;
    }

    log.info("BG_TOKEN_REFRESH", "Refreshing due OAuth connections", {
      due: due.length,
      ids: due.map((c) => c.id).filter(Boolean)
    });

    await Promise.allSettled(
      due.map(async (conn) => {
        try {
          await refresh(conn);
          log.info("BG_TOKEN_REFRESH", "Connection refresh finished", {
            id: conn.id,
            provider: conn.provider
          });
        } catch (err) {
          log.warn("BG_TOKEN_REFRESH", "Connection refresh failed (swallowed)", {
            id: conn?.id,
            provider: conn?.provider,
            error: err?.message ?? String(err)
          });
        }
      })
    );
  } catch (err) {
    log.warn("BG_TOKEN_REFRESH", "Tick failed (swallowed)", {
      error: err?.message ?? String(err)
    });
  } finally {
    tickRunning = false;
  }
}

/**
 * Start the background interval. Safe to call multiple times (no-op if already started).
 * @param {{ intervalMs?: number }} [opts]
 * @returns {boolean} true if started this call
 */
export function startBackgroundTokenRefresh({ intervalMs } = {}) {
  if (started) return false;
  if (isTruthyEnv(process.env.DISABLE_BACKGROUND_TOKEN_REFRESH)) {
    log.info("BG_TOKEN_REFRESH", "Disabled via DISABLE_BACKGROUND_TOKEN_REFRESH");
    return false;
  }
  if (isNonServerRuntime()) {
    log.debug("BG_TOKEN_REFRESH", "Skip start outside long-running server runtime");
    return false;
  }

  started = true;
  const period = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : DEFAULT_INTERVAL_MS;

  const safeTick = () => {
    runBackgroundTokenRefreshTick().catch((err) => {
      log.warn("BG_TOKEN_REFRESH", "Unhandled tick rejection (swallowed)", {
        error: err?.message ?? String(err)
      });
    });
  };

  // First pass soon after boot so idle connections don't wait a full interval.
  initialTimeoutHandle = setTimeout(safeTick, INITIAL_DELAY_MS);
  if (initialTimeoutHandle.unref) initialTimeoutHandle.unref();

  intervalHandle = setInterval(safeTick, period);
  if (intervalHandle.unref) intervalHandle.unref();

  log.info("BG_TOKEN_REFRESH", "Scheduler started", {
    intervalMs: period,
    initialDelayMs: INITIAL_DELAY_MS,
    leadMs: BACKGROUND_REFRESH_LEAD_MS
  });
  return true;
}

export function stopBackgroundTokenRefresh() {
  if (initialTimeoutHandle) {
    clearTimeout(initialTimeoutHandle);
    initialTimeoutHandle = null;
  }
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
  if (started) {
    started = false;
    log.info("BG_TOKEN_REFRESH", "Scheduler stopped");
  }
}