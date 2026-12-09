// READ THE CYCLE NOTE BEFORE TOUCHING THESE IMPORTS.
//
// `tokenRefresh.js` imports this file back (its auth helpers live here), so
// whichever of the two loads first gets the other's bindings mid-evaluation.
// Re-exported values are what suffers: `getRefreshLeadMs` and
// `TOKEN_EXPIRY_BUFFER_MS` both read `undefined` here under one load order,
// and every expiry comparison in this file then silently disagrees with the
// request path — which is how `codebuddy-cn-refresh-uncertainty.test.js` fails
// only when another suite loaded the pair first. The lead is read straight
// from `config/appConstants.js` (no cycle); `isUnrecoverableRefreshError` and
// `refreshTokenByProvider` are hoisted function declarations, so they resolve
// correctly no matter which side evaluates first.
import { REFRESH_LEAD_MS } from "../config/appConstants.js";
import { isUnrecoverableRefreshError, refreshTokenByProvider } from "./tokenRefresh.js";
import { proxyRouteFingerprint } from "./tokenRefresh/dedup.js";
import { serializeRefresh } from "./refreshSerializer.js";
import { PROVIDER_OAUTH } from "../providers/index.js";
import { MEMORY_CONFIG } from "../config/runtimeConfig.js";
import { digestMemoryKey } from "../utils/memoryKey.js";
import { isRefreshFailureHeld } from "./refreshFailureBuffer.js";

// Single source: codex.oauth.maxRefreshAgeMs (8 days) — proactive refresh window
import { isNumber, isObject, isString } from "../../src/shared/utils/typeChecks.js";
export const CODEX_MAX_REFRESH_AGE_MS = PROVIDER_OAUTH["codex"]?.maxRefreshAgeMs;

/**
 * How early before expiry a provider's token is renewed. Same rule as
 * `getRefreshLeadMs` in `./tokenRefresh.js` — kept local so this module never
 * depends on that one's re-exports (see the import note above).
 *
 * @param {string} provider
 * @returns {number} milliseconds
 */
function refreshLeadMs(provider) {
  return REFRESH_LEAD_MS[provider] || 5 * 60 * 1000;
}

const refreshLocks = new Map();

function deleteRefreshLock(key, expectedEntry = null) {
  const current = refreshLocks.get(key);
  if (!current || expectedEntry && current !== expectedEntry) return false;
  if (current.timer) clearTimeout(current.timer);
  refreshLocks.delete(key);
  return true;
}

function pruneRefreshLocks(now = Date.now()) {
  for (const [key, entry] of refreshLocks) {
    if (entry.expiresAt <= now) deleteRefreshLock(key, entry);
  }
}

function makeRoomForRefreshLock() {
  pruneRefreshLocks();
  while (refreshLocks.size >= MEMORY_CONFIG.refreshDedupMaxSize) {
    const oldestKey = refreshLocks.keys().next().value;
    if (oldestKey === undefined) break;
    deleteRefreshLock(oldestKey);
  }
}

function parseTimeMs(value) {
  if (value === undefined || value === null || value === "") return null;
  if (isNumber(value)) {
    return value < 1e12 ? value * 1000 : value;
  }

  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function toExpiresAt(expiresIn, nowMs = Date.now()) {
  if (!expiresIn) return null;
  return new Date(nowMs + expiresIn * 1000).toISOString();
}

export function getCredentialExpiryMs(credentials) {
  return parseTimeMs(credentials?.expiresAt ?? credentials?.tokenExpiresAt);
}

export function getCredentialLastRefreshMs(credentials) {
  return parseTimeMs(
    credentials?.lastRefreshAt ??
    credentials?.lastRefresh ??
    credentials?.providerSpecificData?.lastRefreshAt
  );
}

export function isCodexRefreshStale(credentials, nowMs = Date.now(), maxAgeMs = CODEX_MAX_REFRESH_AGE_MS) {
  const lastRefreshMs = getCredentialLastRefreshMs(credentials);
  return !lastRefreshMs || nowMs - lastRefreshMs >= maxAgeMs;
}

/**
 * The credential's own lifetime in ms, from the access token's JWT `iat`/`exp`
 * claims. Returns 0 when the token is not a readable JWT (opaque tokens have no
 * claims to read) — 0 means "unknown", never "short-lived".
 *
 * Ports magpie-plugins' `lifeOf` (packages/workbuddy/index.mjs).
 *
 * @param {object|null} credentials
 * @returns {number}
 */
export function getCredentialTokenLifeMs(credentials) {
  const claims = readAccessTokenClaims(credentials);
  const iat = Number(claims?.iat);
  const exp = Number(claims?.exp);
  return iat > 0 && exp > iat ? (exp - iat) * 1000 : 0;
}

/**
 * The lifetime the issuer stated when it minted the token, in ms.
 *
 * The JWT claims say how long the token was minted to live; the refresh answer
 * also states it (`expiresIn`), and a shorter one there means a short-lived
 * token even when the claims cannot be read. `refreshCodebuddyToken` reports
 * both, and the main refresh path drops what the provider does not declare, so
 * this only ever consults a value that came from the issuer.
 *
 * @param {object|null} credentials
 * @returns {number} 0 when nothing states a lifetime.
 */
export function getCredentialStatedLifeMs(credentials) {
  const fromClaims = getCredentialTokenLifeMs(credentials);
  if (fromClaims > 0) return fromClaims;
  const stated = Number(credentials?.tokenLifeMs);
  return Number.isFinite(stated) && stated > 0 ? stated : 0;
}

function readAccessTokenClaims(credentials) {
  const token = credentials?.accessToken;
  if (!isString(token) || token.length === 0) return null;
  const segment = token.split(".")[1];
  if (!segment) return null;
  try {
    const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
    const json =
      typeof Buffer !== "undefined"
        ? Buffer.from(normalized, "base64").toString("utf8")
        : atob(normalized);
    const claims = JSON.parse(json);
    return isObject(claims) ? claims : null;
  } catch {
    return null;
  }
}

/**
 * Whether the age-based renewal policy may fire for this credential.
 *
 * `oauth.maxRefreshAgeMs` is deliberately conservative (a day for CodeBuddy CN)
 * and assumes every renewal mints a refresh token with a fresh multi-week
 * window. When the access token's real lifetime is short, that assumption is
 * wrong in both directions: the renewal buys almost nothing, and each one
 * spends a single-use refresh token — the resource a rotation race revokes.
 *
 * So the age rule only applies once the token has been seen to live at least
 * twice the renewal interval (mirrors magpie's `lifeOf(a) >= LONG_MS` guard,
 * where `LONG_MS = 2 * AHEAD_MS`). An opaque token (lifetime 0 / unknown)
 * keeps the previous unconditional behaviour so opaque-issuer providers are not
 * silently switched off.
 *
 * @param {object|null} credentials
 * @param {number} maxAgeMs
 * @returns {boolean}
 */
export function ageRenewalApplies(credentials, maxAgeMs) {
  if (!maxAgeMs || maxAgeMs <= 0) return false;
  const lifeMs = getCredentialStatedLifeMs(credentials);
  return lifeMs === 0 || lifeMs >= 2 * maxAgeMs;
}

/**
 * Whether a provider opted into the bounded refresh-failure backoff
 * (`oauth.refreshFailureBackoff`). See ./refreshFailureBuffer.js.
 *
 * @param {string} provider
 * @returns {boolean}
 */
export function providerBacksOffRefreshFailures(provider) {
  return PROVIDER_OAUTH[provider]?.refreshFailureBackoff === true;
}

/**
 * Whether the daily renewal is the only thing keeping a grant alive — the
 * sign-out-timer shape (CodeBuddy CN: 28-day access token, 30-day refresh
 * token, renewed on use).
 *
 * For these, a renewal that fails and keeps the old token silently is the whole
 * failure mode: the grant is renewed on a timer nobody reads a log for, so the
 * account is first noticed when the vendor ends it. The failure has to be said
 * out loud, and only once per backoff window rather than on every tick
 * (magpie-plugins workbuddy 0.2.64, `keptSaid`).
 *
 * @param {string} provider
 * @returns {boolean}
 */
export function providerKeepsSignInOnDailyRenewal(provider) {
  return PROVIDER_OAUTH[provider]?.trackRefreshAt === true;
}

export function shouldRefreshCredentials(provider, credentials, nowMs = Date.now()) {
  if (!credentials) return false;

  // `held` marks a refresh that failed without proving the grant dead (5xx,
  // timeout, network). It gates the age-based renewal only — that one would
  // otherwise retry on the very next tick with the same single-use refresh
  // token, which is how a blip turns into a sign-out. The row is never touched.
  // See ./refreshFailureBuffer.js for why a plain 401 must not count as proof.
  //
  // The expiry lead below is deliberately NOT gated: an access token about to
  // stop working must still renew, or the backoff would cost a request.
  const maxAgeMs = PROVIDER_OAUTH[provider]?.maxRefreshAgeMs;
  const held = providerBacksOffRefreshFailures(provider) && isRefreshFailureHeld(credentials.connectionId, nowMs);

  const expiresAtMs = getCredentialExpiryMs(credentials);
  if (expiresAtMs !== null && expiresAtMs - nowMs < refreshLeadMs(provider)) {
    return true;
  }

  // Proactive stale refresh for providers declaring oauth.maxRefreshAgeMs (e.g. codex).
  // Gated last, after the expiry lead: see the backoff note above.
  if (
  maxAgeMs &&
  !held &&
  credentials.refreshToken &&
  ageRenewalApplies(credentials, maxAgeMs) &&
  isCodexRefreshStale(credentials, nowMs, maxAgeMs))
  {
    return true;
  }

  return false;
}

export function mergeProviderSpecificData(existing, next) {
  if (!next || !isObject(next)) return existing;
  return {
    ...(existing || {}),
    ...next
  };
}

export function mergeRefreshedCredentials(provider, currentCredentials, refreshedCredentials, nowMs = Date.now()) {
  if (!refreshedCredentials) return null;
  if (isUnrecoverableRefreshError(refreshedCredentials)) return refreshedCredentials;

  const next = {};
  const nowIso = new Date(nowMs).toISOString();

  if (refreshedCredentials.accessToken) next.accessToken = refreshedCredentials.accessToken;
  if (refreshedCredentials.apiKey) next.apiKey = refreshedCredentials.apiKey;
  if (refreshedCredentials.token) next.token = refreshedCredentials.token;

  const refreshToken = refreshedCredentials.refreshToken ?? currentCredentials?.refreshToken;
  if (refreshToken) next.refreshToken = refreshToken;

  const idToken = refreshedCredentials.idToken ?? currentCredentials?.idToken;
  if (idToken) next.idToken = idToken;

  if (refreshedCredentials.expiresIn) {
    next.expiresIn = refreshedCredentials.expiresIn;
    next.expiresAt = toExpiresAt(refreshedCredentials.expiresIn, nowMs);
  } else if (refreshedCredentials.expiresAt) {
    next.expiresAt = refreshedCredentials.expiresAt;
  }

  if (refreshedCredentials.projectId) next.projectId = refreshedCredentials.projectId;

  if (refreshedCredentials.providerSpecificData) {
    next.providerSpecificData = mergeProviderSpecificData(
      currentCredentials?.providerSpecificData,
      refreshedCredentials.providerSpecificData
    );
  }

  if (refreshedCredentials.copilotToken) next.copilotToken = refreshedCredentials.copilotToken;
  if (refreshedCredentials.copilotTokenExpiresAt) {
    next.copilotTokenExpiresAt = refreshedCredentials.copilotTokenExpiresAt;
  }

  // trackRefreshAt providers (e.g. codex) always stamp lastRefreshAt for staleness tracking
  if (
  PROVIDER_OAUTH[provider]?.trackRefreshAt ||
  next.accessToken ||
  next.apiKey ||
  next.token ||
  next.refreshToken ||
  next.copilotToken)
  {
    next.lastRefreshAt = refreshedCredentials.lastRefreshAt || nowIso;
  }

  return next;
}

/**
 * Reconstruct the immutable OAuth egress contract from persisted credentials,
 * then merge any request-local resolved pool fields supplied by the caller.
 *
 * Persisted `oauthProxy.mode` remains authoritative for the fail-open/fail-closed
 * policy. Resolved URLs stay request-local and are never written by this helper.
 *
 * @param {object|null} credentials Provider credentials.
 * @param {object|null} explicitProxyOptions Resolved request-local routing.
 * @returns {object} Effective proxy options for refresh and retry.
 */
export function resolveCredentialProxyOptions(credentials, explicitProxyOptions = null) {
  const data = credentials?.providerSpecificData || {};
  const oauthProxy = data.oauthProxy && isObject(data.oauthProxy) ?
  data.oauthProxy :
  {};
  const explicit = explicitProxyOptions && isObject(explicitProxyOptions) ?
  explicitProxyOptions :
  {};

  const options = {
    oauthProxy,
    proxyMode: oauthProxy.mode || data.proxyMode || "legacy",
    proxyPoolId:
    oauthProxy.poolId ||
    data.proxyPoolId ||
    data.connectionProxyPoolId ||
    null,
    connectionProxyPoolId:
    data.connectionProxyPoolId ||
    data.proxyPoolId ||
    oauthProxy.poolId ||
    null,
    connectionProxyEnabled: data.connectionProxyEnabled === true,
    connectionProxyUrl: data.connectionProxyUrl || "",
    connectionNoProxy: data.connectionNoProxy || "",
    vercelRelayUrl: data.vercelRelayUrl || "",
    strictProxy: data.strictProxy === true,
    disableEnvProxy: data.disableEnvProxy === true,
    ...explicit
  };
  // Persisted metadata is the authority. Request-local options may supply a
  // resolved endpoint but may not replace a stored mode or pool identity.
  if (oauthProxy.mode) options.oauthProxy = oauthProxy;
  options.proxyMode = options.oauthProxy?.mode || options.proxyMode;
  options.proxyPoolId =
  options.oauthProxy?.poolId ||
  options.proxyPoolId ||
  options.connectionProxyPoolId ||
  null;
  options.connectionProxyPoolId =
  options.connectionProxyPoolId ||
  options.proxyPoolId ||
  null;

  // A caller cannot weaken the durable direct/strict-pool contract by omitting
  // or replacing request-local booleans. Legacy mode intentionally remains
  // best-effort and may use environment/configured proxy fallback.
  if (options.proxyMode === "direct") {
    options.proxyPoolId = null;
    options.connectionProxyPoolId = null;
    options.connectionProxyEnabled = false;
    options.connectionProxyUrl = "";
    options.connectionNoProxy = "";
    options.vercelRelayUrl = "";
    options.disableEnvProxy = true;
    options.strictProxy = false;
  } else if (options.proxyMode === "strict-pool") {
    options.disableEnvProxy = true;
    options.strictProxy = true;
  }

  return options;
}

function getRefreshLockKey(provider, credentials, proxyOptions) {
  const stableId =
  credentials?.connectionId ||
  credentials?.id ||
  credentials?.email ||
  credentials?.name ||
  credentials?.refreshToken?.slice?.(-16) ||
  "default";
  return digestMemoryKey(
    "credential-refresh-lock",
    provider,
    stableId,
    proxyRouteFingerprint(proxyOptions)
  );
}

export async function withCredentialRefreshLock(provider, credentials, refreshFn, proxyOptions = null) {
  const key = getRefreshLockKey(provider, credentials, proxyOptions);
  const existing = refreshLocks.get(key);
  if (existing && existing.expiresAt > Date.now()) return existing.promise;
  if (existing) deleteRefreshLock(key, existing);

  makeRoomForRefreshLock();
  const entry = { promise: null, expiresAt: Date.now() + MEMORY_CONFIG.refreshDedupInFlightTtlMs, timer: null };

  const pending = Promise.resolve().
  then(refreshFn).
  finally(() => {
    deleteRefreshLock(key, entry);
  });

  entry.promise = pending;
  refreshLocks.set(key, entry);
  entry.timer = setTimeout(() => {
    deleteRefreshLock(key, entry);
  }, MEMORY_CONFIG.refreshDedupInFlightTtlMs);
  entry.timer.unref?.();
  return pending;
}

export function __getCredentialRefreshLockSnapshotForTesting() {
  return {
    keys: [...refreshLocks.keys()],
    size: refreshLocks.size,
    maxSize: MEMORY_CONFIG.refreshDedupMaxSize,
    ttlMs: MEMORY_CONFIG.refreshDedupInFlightTtlMs
  };
}

export function __clearCredentialRefreshLocksForTesting() {
  for (const [key, entry] of refreshLocks) deleteRefreshLock(key, entry);
}

/**
 * Refresh and merge provider credentials without changing the request's egress
 * route. The optional trailing proxy context is used by reactive 401/403 paths;
 * proactive paths reconstruct it from the selected connection credentials.
 */
export async function refreshProviderCredentials(provider, credentials, log, proxyOptions = null) {
  if (!credentials) return null;
  const effectiveProxyOptions = resolveCredentialProxyOptions(credentials, proxyOptions);

  return withCredentialRefreshLock(provider, credentials, async () => {
    // Serialize the network refresh across every connection in the same
    // rotation group (e.g. Codex + openai share one Auth0 client_id; all Claude
    // accounts share the anthropic-oauth family). Two sibling accounts must
    // never POST to /oauth/token concurrently, or Auth0/Anthropic refresh_token
    // family revocation bricks the losers. The per-token withCredentialRefreshLock
    // dedup above cannot see cross-account collisions; non-rotating providers
    // pass straight through serializeRefresh with no locking.
    const refreshed = await serializeRefresh(provider, () =>
    refreshTokenByProvider(
      provider,
      credentials,
      log,
      effectiveProxyOptions
    )
    );
    return mergeRefreshedCredentials(provider, credentials, refreshed);
  }, effectiveProxyOptions);
}