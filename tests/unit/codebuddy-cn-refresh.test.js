/**
 * Unit tests for the CodeBuddy CN (Tencent) OAuth token refresh.
 *
 * The refresh path must mirror `refreshSession` in the official
 * `@tencent-ai/codebuddy-code` CLI, because the CN SaaS endpoint authenticates
 * the refresh with a header, not a form body:
 *   POST /v2/plugin/auth/token/refresh
 *   X-Refresh-Token: <refresh token>
 *   X-Auth-Refresh-Source: plugin
 *   X-Domain: <endpoint host>
 *   body: {}
 * and no Authorization header. The response envelope is { code: 0, data: {...} }.
 *
 * Where this departs from the official client: it raises UnauthorizedError on a
 * bare 401/403 and tells the user to log in again. A gateway holding many
 * accounts cannot do that, because a connection pinned to reauth_required is
 * never retried — so only a body-level proof (invalid_grant and friends) is
 * reported as the permanent `unrecoverable_refresh_error`; every other answer,
 * a bare 401/403 included, becomes `transient_refresh_failure`, which holds the
 * account for a bounded backoff and leaves the row alone. A silent `null` is
 * equally wrong: the request path reads it as "nothing to do".
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { proxyAwareFetchMock } = vi.hoisted(() => ({
  proxyAwareFetchMock: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: proxyAwareFetchMock,
}));

import { PROVIDER_OAUTH } from "../../open-sse/config/providers.js";
import { refreshCodebuddyToken } from "../../open-sse/services/tokenRefresh/providers.js";
import { isUnrecoverableRefreshError } from "../../open-sse/services/tokenRefresh.js";
import { __clearRefreshDedupCacheForTesting } from "../../open-sse/services/tokenRefresh/dedup.js";

const CODEBUDDY_OAUTH = PROVIDER_OAUTH["codebuddy-cn"];

function createLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function queueJsonResponse(payload, status = 200) {
  proxyAwareFetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json" },
    })
  );
}

function queueRawResponse(text, status = 200) {
  proxyAwareFetchMock.mockResolvedValueOnce(
    new Response(text, {
      status,
      headers: { "Content-Type": "application/json" },
    })
  );
}

function lastRequest() {
  const call = proxyAwareFetchMock.mock.calls.at(-1);
  return { url: call?.[0], init: call?.[1], proxyOptions: call?.[2] };
}

describe("refreshCodebuddyToken (CN)", () => {
  beforeEach(() => {
    // dedupRefresh caches successful results per refresh token + proxy route,
    // so a stale entry would short-circuit the next case's fetch stub.
    __clearRefreshDedupCacheForTesting();
    proxyAwareFetchMock.mockReset();
  });

  afterEach(() => {
    __clearRefreshDedupCacheForTesting();
  });

  it("posts the refresh token as a header with the official plugin headers", async () => {
    queueJsonResponse({
      code: 0,
      data: {
        accessToken: "cbcn-new-access",
        refreshToken: "cbcn-rotated-refresh",
        expiresIn: 3600,
      },
    });
    const log = createLog();
    const proxyOptions = { proxyUrl: "http://proxy.internal:3128" };

    const result = await refreshCodebuddyToken("cbcn-header-case", log, proxyOptions);

    const { url, init, proxyOptions: forwardedProxy } = lastRequest();
    expect(url).toBe(CODEBUDDY_OAUTH.refreshUrl);
    expect(url).toContain("/v2/plugin/auth/token/refresh");
    expect(init.method).toBe("POST");
    expect(init.body).toBe("{}");
    expect(init.headers).toMatchObject({
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Refresh-Token": "cbcn-header-case",
      "X-Auth-Refresh-Source": "plugin",
      "X-Product": "SaaS",
      "X-Domain": "copilot.tencent.com",
      "User-Agent": CODEBUDDY_OAUTH.userAgent,
    });
    // The CN refresh endpoint authenticates from X-Refresh-Token alone; sending
    // a bearer here is what the official client avoids.
    expect(init.headers.Authorization).toBeUndefined();
    expect(init.headers.authorization).toBeUndefined();
    expect(forwardedProxy).toBe(proxyOptions);

    expect(result).toMatchObject({
      accessToken: "cbcn-new-access",
      refreshToken: "cbcn-rotated-refresh",
      expiresIn: 3600,
    });
    expect(log.error).not.toHaveBeenCalled();
  });

  it("accepts the envelope even when the server omits the code field", async () => {
    queueJsonResponse({
      data: { accessToken: "cbcn-nocode-access", expiresIn: 1200 },
    });

    const result = await refreshCodebuddyToken("cbcn-no-code-case", null);

    expect(result).toMatchObject({ accessToken: "cbcn-nocode-access", expiresIn: 1200 });
    // No rotation in the payload: the existing refresh token must be preserved.
    expect(result.refreshToken).toBe("cbcn-no-code-case");
  });

  it("accepts a top-level token object without a data envelope", async () => {
    queueJsonResponse({ accessToken: "cbcn-flat-access", expiresIn: 900 });

    const result = await refreshCodebuddyToken("cbcn-flat-case", null);

    expect(result.accessToken).toBe("cbcn-flat-access");
    expect(result.expiresIn).toBe(900);
    expect(result.refreshToken).toBe("cbcn-flat-case");
  });

  it("normalizes a string lifetime and drops trailing token whitespace", async () => {
    queueJsonResponse({
      code: 0,
      data: {
        accessToken: "  cbcn-trimmed-access  ",
        refreshToken: "  cbcn-trimmed-refresh  ",
        expiresIn: "1800",
      },
    });

    const result = await refreshCodebuddyToken("cbcn-string-expiry-case", null);

    expect(result.accessToken).toBe("cbcn-trimmed-access");
    expect(result.refreshToken).toBe("cbcn-trimmed-refresh");
    expect(result.expiresIn).toBe(1800);
  });

  it("falls back to expiresAt when no usable expiresIn is returned", async () => {
    queueJsonResponse({
      code: 0,
      data: {
        accessToken: "cbcn-expiresat-access",
        expiresAt: "2026-11-01T00:00:00.000Z",
      },
    });

    const result = await refreshCodebuddyToken("cbcn-expires-at-case", null);

    expect(result.accessToken).toBe("cbcn-expiresat-access");
    expect(result.expiresAt).toBe("2026-11-01T00:00:00.000Z");
    expect(result).not.toHaveProperty("expiresIn");
  });

  it("omits a zero lifetime instead of forwarding it as expiresIn or expiresAt", async () => {
    // The official calculateExpiresAt guards on truthiness, so expiresIn: 0
    // yields no deadline at all; providerCredentials rejects 0 as malformed.
    queueJsonResponse({
      code: 0,
      data: { accessToken: "cbcn-zero-expiry-access", expiresIn: 0 },
    });

    const result = await refreshCodebuddyToken("cbcn-zero-expiry-case", null);

    expect(result.accessToken).toBe("cbcn-zero-expiry-access");
    expect(result).not.toHaveProperty("expiresIn");
    expect(result).not.toHaveProperty("expiresAt");
  });

  // A bare status is not proof. `{"code":401,"msg":"refresh token expired"}`
  // is exactly the shape a real CodeBuddy 401 takes: the envelope field is
  // `msg`, which classifyOAuthRefreshError does not read, so there is no
  // lifetime marker in it. Pinning reauth_required on that alone is how a
  // healthy account gets signed out for good — the row is never retried after.
  it("holds a bare 401 as transient instead of pinning the account", async () => {
    queueRawResponse(
      JSON.stringify({ code: 401, msg: "refresh token expired" }),
      401
    );
    const log = createLog();

    const result = await refreshCodebuddyToken("cbcn-401-case", log);

    expect(isUnrecoverableRefreshError(result)).toBe(false);
    expect(result).toMatchObject({ error: "transient_refresh_failure", status: 401 });
    // A 401 whose body says nothing about the refresh token is not its verdict:
    // the vendor states a refusal as HTTP 200 + code 12153, so this is the
    // front door, not the grant (see refreshRefused in magpie-plugins workbuddy).
    expect(log.error).toHaveBeenCalledWith(
      "TOKEN_REFRESH",
      "CodeBuddy refresh refused without naming the refresh token; holding the account",
      expect.objectContaining({ status: 401 })
    );
  });

  it("notes when that 401 named the access token rather than the refresh token", async () => {
    proxyAwareFetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "invalid_token" }), {
        status: 401,
        headers: {
          "Content-Type": "application/json",
          "WWW-Authenticate": 'Bearer realm="copilot", error="invalid_token"',
        },
      })
    );
    const log = createLog();

    const result = await refreshCodebuddyToken("cbcn-401-invalid-token-case", log);

    expect(isUnrecoverableRefreshError(result)).toBe(false);
    expect(log.error).toHaveBeenCalledWith(
      "TOKEN_REFRESH",
      "CodeBuddy refresh refused without naming the refresh token; holding the account",
      expect.objectContaining({ accessTokenRefused: true })
    );
  });

  it("holds a bare 403 as transient instead of pinning the account", async () => {
    queueRawResponse(JSON.stringify({ error: "forbidden" }), 403);
    const log = createLog();

    const result = await refreshCodebuddyToken("cbcn-403-case", log);

    expect(isUnrecoverableRefreshError(result)).toBe(false);
    expect(result).toMatchObject({ error: "transient_refresh_failure", status: 403 });
  });

  // The official CLI lands here ("Response body is not JSON") and refreshes.
  it("holds a 200 that is not JSON as transient", async () => {
    queueRawResponse("<html>gateway</html>", 200);

    const result = await refreshCodebuddyToken("cbcn-html-200-case", null);

    expect(result).toMatchObject({ error: "transient_refresh_failure" });
  });

  // ...and here ("Token refresh response is missing data.data"). An empty body
  // is not the vendor declining the refresh token though: that refusal always
  // carries code 12153 and a "refresh token failed" message. A gateway or proxy
  // in front of the vendor can also answer 200 with nothing in it, and pinning
  // on that benches a healthy account for the reauth cooldown.
  it("holds an empty 200 envelope as transient instead of pinning", async () => {
    queueRawResponse("", 200);
    const log = createLog();

    const result = await refreshCodebuddyToken("cbcn-empty-200-case", log);

    expect(isUnrecoverableRefreshError(result)).toBe(false);
    expect(result).toMatchObject({ error: "transient_refresh_failure", status: 200 });
  });

  it("pins the vendor's own refusal: 200 with code 12153", async () => {
    queueJsonResponse({
      code: 12153,
      msg: "refresh token failed:400 Bad Request: invalid_grant: Invalid refresh token",
    });
    const log = createLog();

    const result = await refreshCodebuddyToken("cbcn-12153-case", log);

    expect(isUnrecoverableRefreshError(result)).toBe(true);
    expect(log.error).toHaveBeenCalledWith(
      "TOKEN_REFRESH",
      "CodeBuddy refresh token refused by the provider. Re-auth required.",
      expect.objectContaining({ code: 12153 })
    );
  });

  it("pins a revoked refresh token even when the status is 401", async () => {
    queueRawResponse(
      JSON.stringify({ error: "invalid_grant", error_description: "refresh token revoked" }),
      401
    );

    const result = await refreshCodebuddyToken("cbcn-401-invalid-grant-case", null);

    expect(isUnrecoverableRefreshError(result)).toBe(true);
    expect(result.code).toBe("invalid_grant");
  });

  it("treats invalid_grant as a permanent refresh failure", async () => {
    queueRawResponse(
      JSON.stringify({ error: "invalid_grant", error_description: "token revoked" }),
      400
    );

    const result = await refreshCodebuddyToken("cbcn-invalid-grant-case", null);

    expect(isUnrecoverableRefreshError(result)).toBe(true);
    expect(result.code).toBe("invalid_grant");
  });

  it("returns a transient failure for a server error so the caller can retry", async () => {
    queueRawResponse(JSON.stringify({ error: "server_error" }), 500);
    const log = createLog();

    const result = await refreshCodebuddyToken("cbcn-500-case", log);

    expect(result).toMatchObject({ error: "transient_refresh_failure", status: 500 });
    expect(log.error).toHaveBeenCalledWith(
      "TOKEN_REFRESH",
      "Failed to refresh CodeBuddy token",
      expect.objectContaining({ status: 500 })
    );
  });

  // 200 + code 0 + no token says nothing about the grant by itself: only a body
  // that names the refresh token is proof. Anything else is held, not pinned.
  it("holds a 200 envelope that carries no access token when it names nothing", async () => {
    queueJsonResponse({ code: 0, data: { refreshToken: "cbcn-refresh-only" } });
    const log = createLog();

    const result = await refreshCodebuddyToken("cbcn-no-access-case", log);

    expect(isUnrecoverableRefreshError(result)).toBe(false);
    expect(result).toMatchObject({ error: "transient_refresh_failure", code: 0, status: 200 });
    expect(log.error).toHaveBeenCalledWith(
      "TOKEN_REFRESH",
      "CodeBuddy token refresh returned no access token; holding the account",
      expect.objectContaining({ code: 0 })
    );
  });

  it("returns null and logs a sanitized network error when the request throws", async () => {
    proxyAwareFetchMock.mockRejectedValueOnce(
      new Error("connect ECONNREFUSED refresh_token=cbcn-live-secret-network")
    );
    const log = createLog();

    const result = await refreshCodebuddyToken("cbcn-network-case", log);

    expect(result).toBeNull();
    const logged = JSON.stringify(log.error.mock.calls);
    expect(logged).toContain("Network error refreshing CodeBuddy token");
    expect(logged).not.toContain("cbcn-live-secret-network");
  });

  it("redacts credentials echoed back by a failing upstream", async () => {
    queueRawResponse(
      JSON.stringify({
        error: "server_error",
        refresh_token: "cbcn-live-secret-echo",
      }),
      500
    );
    const log = createLog();

    await refreshCodebuddyToken("cbcn-redaction-case", log);

    const logged = JSON.stringify(log.error.mock.calls);
    expect(logged).not.toContain("cbcn-live-secret-echo");
  });

  it("derives X-Domain from the configured endpoint authority", async () => {
    queueJsonResponse({ code: 0, data: { accessToken: "cbcn-domain-access" } });
    const originalBaseUrl = CODEBUDDY_OAUTH.baseUrl;
    CODEBUDDY_OAUTH.baseUrl = "https://www.workbuddy.cn";
    try {
      await refreshCodebuddyToken("cbcn-domain-case", null);
      expect(lastRequest().init.headers["X-Domain"]).toBe("www.workbuddy.cn");
    } finally {
      CODEBUDDY_OAUTH.baseUrl = originalBaseUrl;
    }
  });

  it("does not call the network without a refresh token", async () => {
    const result = await refreshCodebuddyToken("", null);

    expect(result).toBeNull();
    expect(proxyAwareFetchMock).not.toHaveBeenCalled();
  });

  // Age-based renewal (oauth.maxRefreshAgeMs) decides from lastRefreshAt whether
  // a still-valid grant should be rotated. The main chat path persists only the
  // fields this result carries, so the result itself must stamp lastRefreshAt —
  // otherwise a 28-day token that is "a day old" is re-refreshed on every call.
  it("reports the token lifetime and the refresh window a renewal bought", async () => {
    queueJsonResponse({
      code: 0,
      data: { accessToken: "cbcn-access-life", refreshToken: "cbcn-refresh-life", expiresIn: 2419200, refreshExpiresIn: 2592000 },
    });

    const result = await refreshCodebuddyToken("cbcn-life-case", null);

    expect(result.tokenLifeMs).toBe(2419200 * 1000);
    expect(result.refreshExpiresIn).toBe(2592000);
  });

  it("leaves the lifetime unstated when the answer does not state it", async () => {
    queueJsonResponse({ code: 0, data: { accessToken: "cbcn-access-nolife", refreshToken: "cbcn-refresh-nolife" } });

    const result = await refreshCodebuddyToken("cbcn-nolife-case", null);

    expect(result).not.toHaveProperty("tokenLifeMs");
    expect(result).not.toHaveProperty("refreshExpiresIn");
  });

  it("stamps lastRefreshAt so age-based renewal never re-refreshes a valid grant", async () => {
    const before = Date.now();
    queueJsonResponse({ code: 0, data: { accessToken: "cbcn-stamp-access", expiresIn: 3600 } });

    const result = await refreshCodebuddyToken("cbcn-stamp-case", null);

    expect(result).toMatchObject({ accessToken: "cbcn-stamp-access", expiresIn: 3600 });
    expect(typeof result.lastRefreshAt).toBe("string");
    const stamped = new Date(result.lastRefreshAt).getTime();
    expect(Number.isFinite(stamped)).toBe(true);
    expect(stamped).toBeGreaterThanOrEqual(before);
  });
});
