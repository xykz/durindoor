/**
 * Unit tests for CodeBuddy (Tencent) OAuth token refresh.
 *
 * Regression target — a dead refresh token used to be swallowed into a bare
 * `null`, so the scheduler retried it every tick forever while the request path
 * reported a fake "TOKEN REFRESHED". The refresh now distinguishes:
 *   - terminal failures (HTTP 401 / business code 12153 / "refresh token is
 *     invalid") → { error: "unrecoverable_refresh_error" }
 *   - retryable failures (5xx, malformed body, thrown network error) → null
 * and always reports a positive expiresIn so expiresAt advances on success.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const { proxyAwareFetchMock } = vi.hoisted(() => ({
  proxyAwareFetchMock: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: proxyAwareFetchMock,
}));

/** Minimal fetch Response stand-in: only the members the refresh reads. */
function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(JSON.stringify(payload)),
    json: () => Promise.resolve(payload),
  };
}

function textResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(body),
    json: () => Promise.reject(new Error("not json")),
  };
}

describe("CodeBuddy refresh token", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Fresh module graph per test: dedupRefresh caches results per refresh token.
    vi.resetModules();
  });

  describe("refreshCodebuddyToken", () => {
    it("defaults expiresIn to the login-path lifetime when the server omits it", async () => {
      proxyAwareFetchMock.mockResolvedValue(
        jsonResponse(200, { code: 0, data: { accessToken: "new-access", refreshToken: "rotated-refresh" } })
      );

      const { refreshCodebuddyToken } = await import("../../open-sse/services/tokenRefresh.js");
      const { CODEBUDDY_DEFAULT_TOKEN_LIFETIME_S } = await import("../../open-sse/config/appConstants.js");
      const result = await refreshCodebuddyToken("cb-token-no-expiry", null);

      expect(result.accessToken).toBe("new-access");
      expect(result.refreshToken).toBe("rotated-refresh");
      expect(result.expiresIn).toBe(CODEBUDDY_DEFAULT_TOKEN_LIFETIME_S);
      // A positive integer is mandatory: the credential layer rejects <= 0 / non-numeric.
      expect(Number.isSafeInteger(result.expiresIn)).toBe(true);
      expect(result.expiresIn).toBeGreaterThan(0);
    });

    it("keeps a valid expiresIn reported by the server", async () => {
      proxyAwareFetchMock.mockResolvedValue(
        jsonResponse(200, { code: 0, data: { accessToken: "new-access", expiresIn: 7200 } })
      );

      const { refreshCodebuddyToken } = await import("../../open-sse/services/tokenRefresh.js");
      const result = await refreshCodebuddyToken("cb-token-with-expiry", null);

      expect(result.expiresIn).toBe(7200);
    });

    it("classifies HTTP 401 + code 12153 as an unrecoverable refresh error", async () => {
      proxyAwareFetchMock.mockResolvedValue(
        textResponse(401, JSON.stringify({ code: 12153, msg: "12153:refresh token is invalid", requestId: "r1" }))
      );

      const { refreshCodebuddyToken, isUnrecoverableRefreshError } = await import(
        "../../open-sse/services/tokenRefresh.js"
      );
      const result = await refreshCodebuddyToken("cb-token-dead-401", null);

      expect(isUnrecoverableRefreshError(result)).toBe(true);
      expect(result.code).toBe(12153);
    });

    it("classifies HTTP 200 + business code 12153 as an unrecoverable refresh error", async () => {
      proxyAwareFetchMock.mockResolvedValue(
        jsonResponse(200, { code: 12153, msg: "12153:refresh token is invalid" })
      );

      const { refreshCodebuddyToken, isUnrecoverableRefreshError } = await import(
        "../../open-sse/services/tokenRefresh.js"
      );
      const result = await refreshCodebuddyToken("cb-token-dead-body", null);

      expect(isUnrecoverableRefreshError(result)).toBe(true);
      expect(result.code).toBe(12153);
    });

    it("keeps HTTP 5xx retryable (bare null, no structured error)", async () => {
      proxyAwareFetchMock.mockResolvedValue(textResponse(503, "upstream unavailable"));

      const { refreshCodebuddyToken, isUnrecoverableRefreshError } = await import(
        "../../open-sse/services/tokenRefresh.js"
      );
      const result = await refreshCodebuddyToken("cb-token-5xx", null);

      expect(result).toBeNull();
      expect(isUnrecoverableRefreshError(result)).toBeFalsy();
    });

    it("keeps non-terminal business errors retryable", async () => {
      proxyAwareFetchMock.mockResolvedValue(jsonResponse(200, { code: 1, msg: "system busy" }));

      const { refreshCodebuddyToken, isUnrecoverableRefreshError } = await import(
        "../../open-sse/services/tokenRefresh.js"
      );
      const result = await refreshCodebuddyToken("cb-token-busy", null);

      expect(result).toBeNull();
      expect(isUnrecoverableRefreshError(result)).toBeFalsy();
    });

    it("swallows a thrown network error and returns null instead of rejecting", async () => {
      proxyAwareFetchMock.mockRejectedValue(new Error("ECONNRESET"));

      const { refreshCodebuddyToken } = await import("../../open-sse/services/tokenRefresh.js");

      await expect(refreshCodebuddyToken("cb-token-network", null)).resolves.toBeNull();
    });
  });

  describe("rotation lock", () => {
    it("serializes codebuddy-cn refreshes into a dedicated lane", async () => {
      const { rotationGroupFor } = await import("../../open-sse/services/refreshSerializer.js");

      expect(rotationGroupFor("codebuddy-cn")).toBe("codebuddy-cn");
      // A lone lane means the fast path stays lock-free for a single account,
      // while concurrent refreshes of the same provider can no longer interleave
      // and invalidate each other's freshly rotated refresh token.
      expect(rotationGroupFor("unknown-provider")).toBeNull();
    });
  });
});
