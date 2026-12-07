/**
 * The middle state between "the grant is dead" and "nothing happened".
 *
 * Two failures were possible before this contract existed, both visible in
 * production as sign-outs:
 *
 *   1. A refresh failed for a reason that says nothing about the grant (502,
 *      timeout, bare 401) and the row was pinned to reauth_required anyway. A
 *      pinned row is never retried, so a healthy account stayed signed out
 *      until a human reconnected it.
 *   2. The same failure returned a silent `null`, which the caller read as
 *      "return the connection unchanged" — and the next tick spent the same
 *      single-use refresh token again. That replay is the one the vendor
 *      answers by revoking the whole token family.
 *
 * See `open-sse/services/refreshFailureBuffer.js`, `ageRenewalApplies` in
 * `open-sse/services/oauthCredentialManager.js`, and docs/providers/subscription.md
 * § Unproven refresh failures.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { proxyAwareFetchMock } = vi.hoisted(() => ({
  proxyAwareFetchMock: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: proxyAwareFetchMock,
}));

import { refreshCodebuddyToken } from "../../open-sse/services/tokenRefresh/providers.js";
import {
  REFRESH_FAILURE_RETRY_MAX_MS,
  REFRESH_FAILURE_RETRY_MS,
  clearRefreshFailure,
  getRefreshFailureCount,
  isRefreshFailureHeld,
  noteRefreshFailure,
  __clearRefreshFailureBufferForTesting,
} from "../../open-sse/services/refreshFailureBuffer.js";
import {
  ageRenewalApplies,
  getCredentialTokenLifeMs,
  providerBacksOffRefreshFailures,
  shouldRefreshCredentials,
} from "../../open-sse/services/oauthCredentialManager.js";
import { refreshAndUpdateCredentials } from "../../src/shared/services/providerCredentials.js";

const NOW = Date.parse("2026-01-01T00:00:00.000Z");
const DAY = 86_400_000;

function base64url(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function jwt(iat, exp) {
  return `${base64url({ alg: "none" })}.${base64url({ iat, exp })}.sig`;
}

function codebuddyConnection(overrides = {}) {
  return {
    id: "cb-1",
    provider: "codebuddy-cn",
    authType: "oauth",
    accessToken: jwt(NOW / 1000, NOW / 1000 + 28 * DAY / 1000),
    refreshToken: "cb-refresh",
    expiresAt: new Date(NOW + 20 * DAY).toISOString(),
    ...overrides,
  };
}

function dependencies(executor) {
  return {
    getExecutorImpl: vi.fn(() => executor),
    // The route re-reads the row after a failure; answer with the same row so
    // a persistence bug cannot hide behind "the connection disappeared".
    getProviderConnectionByIdImpl: vi.fn(async () => codebuddyConnection()),
    updateProviderConnectionImpl: vi.fn(async (id, patch) => ({ ...patch })),
    now: () => NOW,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    reconcileDelays: [0],
  };
}

describe("unproven refresh failure buffer", () => {
  beforeEach(() => __clearRefreshFailureBufferForTesting());
  afterEach(() => __clearRefreshFailureBufferForTesting());

  it("waits a minute on the first failure and doubles from there", () => {
    expect(noteRefreshFailure("a", NOW).retryInMs).toBe(REFRESH_FAILURE_RETRY_MS);
    expect(noteRefreshFailure("a", NOW).retryInMs).toBe(REFRESH_FAILURE_RETRY_MS * 2);
    expect(noteRefreshFailure("a", NOW).retryInMs).toBe(REFRESH_FAILURE_RETRY_MS * 4);
  });

  it("caps the wait instead of growing without bound", () => {
    for (let i = 0; i < 12; i++) noteRefreshFailure("a", NOW);
    expect(noteRefreshFailure("a", NOW).retryInMs).toBe(REFRESH_FAILURE_RETRY_MAX_MS);
  });

  it("holds until the window passes, then lets the next attempt through", () => {
    noteRefreshFailure("a", NOW);
    expect(isRefreshFailureHeld("a", NOW + REFRESH_FAILURE_RETRY_MS - 1)).toBe(true);
    expect(isRefreshFailureHeld("a", NOW + REFRESH_FAILURE_RETRY_MS)).toBe(false);
  });

  it("tracks connections independently and clears on success", () => {
    noteRefreshFailure("a", NOW);
    expect(getRefreshFailureCount("b")).toBe(0);
    clearRefreshFailure("a");
    expect(isRefreshFailureHeld("a", NOW)).toBe(false);
  });
});

describe("age renewal requires a token that lives long enough to gain", () => {
  it("reads the access token's own lifetime", () => {
    const life = 28 * DAY;
    const conn = codebuddyConnection({ accessToken: jwt(1000, 1000 + life / 1000) });
    expect(getCredentialTokenLifeMs(conn)).toBe(life);
    expect(ageRenewalApplies(conn, DAY)).toBe(true);
  });

  it("skips the rotation for a token that is barely longer than one interval", () => {
    const conn = codebuddyConnection({ accessToken: jwt(1000, 1000 + (DAY + 60_000) / 1000) });
    expect(ageRenewalApplies(conn, DAY)).toBe(false);
  });

  it("keeps the old behaviour for an opaque token with no claims to read", () => {
    const conn = codebuddyConnection({ accessToken: "opaque" });
    expect(getCredentialTokenLifeMs(conn)).toBe(0);
    expect(ageRenewalApplies(conn, DAY)).toBe(true);
  });

  it("is off for providers without the knob or with a non-positive value", () => {
    expect(ageRenewalApplies(codebuddyConnection(), 0)).toBe(false);
    expect(ageRenewalApplies(codebuddyConnection(), -1)).toBe(false);
  });
});

describe("backoff gates the daily rotation, not a token about to expire", () => {
  beforeEach(() => __clearRefreshFailureBufferForTesting());

  it("only providers that opt in back off", () => {
    expect(providerBacksOffRefreshFailures("codebuddy-cn")).toBe(true);
    expect(providerBacksOffRefreshFailures("codex")).toBe(false);
  });

  it("skips the age renewal while held", () => {
    const stale = codebuddyConnection({
      lastRefreshAt: new Date(NOW - 2 * DAY).toISOString(),
    });
    expect(shouldRefreshCredentials("codebuddy-cn", stale, NOW)).toBe(true);
    noteRefreshFailure("cb-1", NOW);
    expect(shouldRefreshCredentials("codebuddy-cn", stale, NOW + 30_000)).toBe(false);
  });

  // `codebuddy-cn` declares no `refreshLeadMs`, so it renews inside the default
  // 5-minute lead. The hold must not swallow that one: the access token is
  // about to stop working, and skipping the renewal costs a request.
  it("still renews a connection inside the expiry lead while held", () => {
    const expiring = codebuddyConnection({
      lastRefreshAt: new Date(NOW - 2 * DAY).toISOString(),
      expiresAt: new Date(NOW + 4 * 60_000).toISOString(),
    });
    noteRefreshFailure("cb-1", NOW);
    expect(shouldRefreshCredentials("codebuddy-cn", expiring, NOW)).toBe(true);
  });

  it("holds a connection whose expiry is still outside the lead", () => {
    const comfortable = codebuddyConnection({
      lastRefreshAt: new Date(NOW - 2 * DAY).toISOString(),
      expiresAt: new Date(NOW + 6 * 60_000).toISOString(),
    });
    noteRefreshFailure("cb-1", NOW);
    expect(shouldRefreshCredentials("codebuddy-cn", comfortable, NOW)).toBe(false);
  });
});

describe("the refresh result distinguishes proof from uncertainty", () => {
  beforeEach(() => proxyAwareFetchMock.mockReset());

  function reply(body, status = 200) {
    proxyAwareFetchMock.mockResolvedValueOnce(
      new Response(typeof body === "string" ? body : JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      })
    );
  }

  it("reports a body-level lifetime marker as proof, whatever the status", async () => {
    reply({ error: "invalid_grant" }, 401);
    const result = await refreshCodebuddyToken("cb-proof", null);
    expect(result).toMatchObject({ error: "unrecoverable_refresh_error", code: "invalid_grant" });
  });

  it("reports a bare status as uncertainty, not proof", async () => {
    reply({ code: 401, msg: "refresh token expired" }, 401);
    const result = await refreshCodebuddyToken("cb-bare", null);
    expect(result).toMatchObject({ error: "transient_refresh_failure", status: 401 });
  });

  it("reports a non-JSON 200 as uncertainty", async () => {
    reply("<html>gateway</html>", 200);
    const result = await refreshCodebuddyToken("cb-html", null);
    expect(result).toMatchObject({ error: "transient_refresh_failure" });
  });

  it("reports an empty envelope as proof — the upstream answered about the token", async () => {
    reply("", 200);
    const result = await refreshCodebuddyToken("cb-empty", null);
    expect(result.error).toBe("unrecoverable_refresh_error");
  });
});

describe("the refresh route keeps the row alone on uncertainty", () => {
  beforeEach(() => __clearRefreshFailureBufferForTesting());
  afterEach(() => __clearRefreshFailureBufferForTesting());

  function executorReturning(result) {
    return { needsRefresh: vi.fn(() => true), refreshCredentials: vi.fn(async () => result) };
  }

  it("returns the connection untouched and starts a backoff", async () => {
    const deps = dependencies(executorReturning(null));

    const result = await refreshAndUpdateCredentials(codebuddyConnection(), false, null, deps);

    expect(result).toMatchObject({ refreshed: false });
    expect(deps.updateProviderConnectionImpl).not.toHaveBeenCalled();
    expect(getRefreshFailureCount("cb-1")).toBe(1);
  });

  it("records a transient failure result the same way", async () => {
    const deps = dependencies(executorReturning({ error: "transient_refresh_failure", status: 502 }));

    await refreshAndUpdateCredentials(codebuddyConnection(), false, null, deps);

    expect(deps.updateProviderConnectionImpl).not.toHaveBeenCalled();
    expect(getRefreshFailureCount("cb-1")).toBe(1);
  });

  it("still pins a proven dead grant", async () => {
    const deps = dependencies(executorReturning({ error: "invalid_grant", code: "invalid_grant" }));

    await expect(
      refreshAndUpdateCredentials(codebuddyConnection(), false, null, deps)
    ).rejects.toMatchObject({ code: "PROVIDER_REAUTH_REQUIRED" });
    expect(deps.updateProviderConnectionImpl).toHaveBeenCalledWith(
      "cb-1",
      expect.objectContaining({ testStatus: "reauth_required", errorCode: "REAUTH" })
    );
  });

  it("clears the backoff once a renewal succeeds", async () => {
    noteRefreshFailure("cb-1", NOW);
    const deps = dependencies(
      executorReturning({ accessToken: "access-new", refreshToken: "refresh-new", expiresIn: 3600 })
    );

    await refreshAndUpdateCredentials(codebuddyConnection(), false, null, deps);

    expect(getRefreshFailureCount("cb-1")).toBe(0);
    expect(deps.updateProviderConnectionImpl).toHaveBeenCalledWith(
      "cb-1",
      expect.objectContaining({ accessToken: "access-new" })
    );
  });
});
