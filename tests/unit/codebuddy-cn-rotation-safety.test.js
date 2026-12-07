/**
 * CodeBuddy CN refresh-safety invariants.
 *
 * Production logs (2026-12-05 → 12-07) showed four grants dying at once: the
 * 24h `oauth.maxRefreshAgeMs` sweep refreshed six accounts inside a 120 ms
 * window, each rotation spending a single-use refresh token, and the vendor
 * answered `12153 invalid_grant` for the whole family afterwards. Three
 * independent defects let that happen:
 *
 *   1. `codebuddy-cn` had no rotation group, so the background scheduler, the
 *      usage poller and the chat path could all POST a sibling's refresh token
 *      at the same moment.
 *   2. `selectConnectionsNeedingRefresh` only looked at expiry, so the daily
 *      renewal declared for CodeBuddy CN never ran while the account was idle —
 *      the very state that lets a ~30-day refresh token lapse.
 *   3. A refresh proven dead (`testStatus: "reauth_required"`) was benched for
 *      the generic 2-minute 401 cooldown and re-selected on every tick.
 *
 * These assertions run the real modules against the real registry entry.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { getRefreshSpacingMs, rotationGroupFor, serializeRefresh } from "../../open-sse/services/refreshSerializer.js";
import { PROVIDER_OAUTH } from "../../open-sse/config/providers.js";
import { REAUTH_REQUIRED_COOLDOWN_MS, COOLDOWN_MS } from "../../open-sse/config/errorConfig.js";
import { selectConnectionsNeedingRefresh } from "../../src/sse/services/backgroundTokenRefresh.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

function grant(overrides = {}) {
  return {
    id: "cbcn-1",
    provider: "codebuddy-cn",
    authType: "oauth",
    accessToken: "cbcn-access",
    refreshToken: "cbcn-refresh",
    expiresAt: new Date(NOW + 26 * DAY).toISOString(),
    ...overrides
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("codebuddy-cn rotation serialization", () => {
  it("declares a rotation group so sibling refreshes never share an instant", () => {
    expect(rotationGroupFor("codebuddy-cn")).toBe("codebuddy-cn");
    // Each provider must have its own lane: CodeBuddy tokens are unrelated to
    // the Auth0 or Anthropic families, so queueing them together would add
    // latency without protecting anything.
    expect(rotationGroupFor("codex")).toBe("openai-auth0");
    expect(rotationGroupFor("codebuddy-cn")).not.toBe(rotationGroupFor("codex"));
  });

  it("lets a lone refresh take the no-lock fast path", async () => {
    const order = [];
    const result = await serializeRefresh("codebuddy-cn", async (() => {
      order.push("refresh");
      return "rotated";
    }));
    expect(result).toBe("rotated");
    expect(order).toEqual(["refresh"]);
  });

  it("serializes concurrent codebuddy-cn refreshes instead of overlapping them", async () => {
    // With the settle gap disabled this must still never interleave, because
    // the lane itself (not the gap) is what prevents the double-spend.
    vi.stubEnv("CODEX_REFRESH_SPACING_MS", "0");
    expect(getRefreshSpacingMs()).toBe(0);

    let inflight = 0;
    let peak = 0;
    const run = (tag) =>
      serializeRefresh("codebuddy-cn", async () => {
        inflight += 1;
        peak = Math.max(peak, inflight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inflight -= 1;
        return tag;
      });

    const results = await Promise.all([run("a"), run("b"), run("c")]);

    expect(peak).toBe(1);
    expect(results).toEqual(["a", "b", "c"]);
  });

  it("still runs unrelated providers concurrently", async () => {
    let inflight = 0;
    let peak = 0;
    const run = (provider) =>
      serializeRefresh(provider, async () => {
        inflight += 1;
        peak = Math.max(peak, inflight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inflight -= 1;
      });

    await Promise.all([run("codebuddy-cn"), run("qwen"), run("claude")]);

    expect(peak).toBeGreaterThan(1);
  });
});

describe("codebuddy-cn background renewal", () => {
  it("picks up a grant that is a day old even with weeks of access left", () => {
    // This is the case the old expiry-only filter missed: the access token is
    // still valid for 26 days, so no lead ever fires and the ~30-day refresh
    // token idles into server-side invalidation.
    const aged = grant({ lastRefreshAt: new Date(NOW - 25 * 60 * 60 * 1000).toISOString() });
    expect(selectConnectionsNeedingRefresh([aged], NOW)).toHaveLength(1);
  });

  it("leaves a grant refreshed an hour ago alone", () => {
    const fresh = grant({ lastRefreshAt: new Date(NOW - 60 * 60 * 1000).toISOString() });
    expect(selectConnectionsNeedingRefresh([fresh], NOW)).toHaveLength(0);
  });

  it("back-fills a legacy row with no lastRefreshAt once", () => {
    expect(selectConnectionsNeedingRefresh([grant()], NOW)).toHaveLength(1);
  });

  it("keeps the plain expiry lead working", () => {
    const expiring = grant({
      lastRefreshAt: new Date(NOW).toISOString(),
      expiresAt: new Date(NOW + 60 * 1000).toISOString()
    });
    expect(selectConnectionsNeedingRefresh([expiring], NOW)).toHaveLength(1);
  });

  it("does not copy the age policy onto providers that opted out", () => {
    const other = grant({
      provider: "openai",
      lastRefreshAt: new Date(NOW - 25 * 60 * 60 * 1000).toISOString()
    });
    expect(PROVIDER_OAUTH["openai"]?.maxRefreshAgeMs).toBeUndefined();
    expect(selectConnectionsNeedingRefresh([other], NOW)).toHaveLength(0);
  });

  it("ignores non-OAuth rows and rows without a refresh token", () => {
    const apiKeyRow = grant({ authType: "apikey" });
    const noRefresh = grant({ refreshToken: "" });
    expect(selectConnectionsNeedingRefresh([apiKeyRow, noRefresh], NOW)).toHaveLength(0);
  });
});

describe("reauth_required cooldown", () => {
  it("outlives the generic 401 bench so a dead grant is not re-picked every 2 minutes", () => {
    expect(REAUTH_REQUIRED_COOLDOWN_MS).toBeGreaterThan(COOLDOWN_MS.unauthorized);
    expect(REAUTH_REQUIRED_COOLDOWN_MS).toBe(30 * 60 * 1000);
  });
});
