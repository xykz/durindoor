// The scheduler's own suite injects `refreshConnection`, so the default
// `refreshOne` path — the one production actually runs — is never exercised.
// That leaves the whole point of the feature untested: `refreshOne` must renew
// through `refreshAndUpdateCredentials`, the same commit path a request uses, so
// a background renewal spends one refresh token and stamps the daily-renewal
// clock instead of doing neither.
//
// Dependency-injection over module mocks on purpose: `refreshAndUpdateCredentials`
// accepts `getExecutorImpl` / `getProviderConnectionByIdImpl` /
// `updateProviderConnectionImpl`, so the real decision logic (lead, force, CAS,
// stamp) runs while only the upstream call and the DB write are swapped.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refreshCredentials: vi.fn(),
}));

const {
  runBackgroundTokenRefreshTick,
  selectConnectionsNeedingRefresh,
  BACKGROUND_REFRESH_LEAD_MS,
  refreshOne,
} = await import("../../src/sse/services/backgroundTokenRefresh.js");
const { refreshAndUpdateCredentials } = await import("../../src/shared/services/providerCredentials.js");

// Resolves the DI seam refreshOne hands to the commit path.
function stubCommit(connection) {
  return (target, force) =>
    refreshAndUpdateCredentials(target, force, null, {
      getExecutorImpl: () => ({ needsRefresh: () => false, refreshCredentials: mocks.refreshCredentials }),
      getProviderConnectionByIdImpl: async () => null,
      updateProviderConnectionImpl: async (id, updateData) => ({
        applied: true,
        connection: { ...connection, id, ...updateData },
      }),
      now: () => Date.now(),
      wait: async () => {},
      reconcileDelays: [],
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });
}
const { getRefreshLeadMs } = await import("../../open-sse/services/tokenRefresh.js");
const { shouldRefreshCredentials } = await import("../../open-sse/services/oauthCredentialManager.js");

// github's on-request lead is 5 minutes; the scheduler's is 30. A token 10
// minutes out sits between the two, which is exactly the window force exists for.
const PROVIDER = "github";
const TEN_MINUTES = 10 * 60 * 1000;

function connectionExpiringIn(ms, overrides = {}) {
  return {
    id: "conn-integration",
    connectionId: "conn-integration",
    provider: PROVIDER,
    authType: "oauth",
    refreshToken: "refresh-token",
    accessToken: "old-access-token",
    expiresAt: new Date(Date.now() + ms).toISOString(),
    providerSpecificData: {},
    ...overrides,
  };
}

describe("background refresh: real refreshOne path", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Pins the premise: if these leads ever converge, the test below stops
  // proving anything and this assertion says so loudly.
  it("sits in the gap between the provider lead and the scheduler lead", () => {
    const providerLead = getRefreshLeadMs(PROVIDER);
    expect(providerLead).toBeLessThan(TEN_MINUTES);
    expect(BACKGROUND_REFRESH_LEAD_MS).toBeGreaterThan(TEN_MINUTES);

    const conn = connectionExpiringIn(TEN_MINUTES);
    // The scheduler wants it refreshed...
    expect(selectConnectionsNeedingRefresh([conn])).toHaveLength(1);
    // ...but the on-request check alone would skip it.
    expect(shouldRefreshCredentials(PROVIDER, conn)).toBe(false);
  });

  // `refreshOne` is called directly: the tick's internal inflight guard is
  // module-wide, and sibling suites leave it set, so routing through the tick
  // here would test the guard rather than the renewal.
  it("refreshes a token the on-request lead would have skipped", async () => {
    mocks.refreshCredentials.mockResolvedValue({
      accessToken: "new-access-token",
      refreshToken: "new-refresh-token",
      expiresIn: 3600,
    });

    // No refreshImpl injected — the real refreshOne, through the DI seam, runs
    // the real commit logic.
    const conn = connectionExpiringIn(TEN_MINUTES);
    const result = await refreshOne(conn, { refreshImpl: stubCommit(conn) });

    expect(mocks.refreshCredentials).toHaveBeenCalledTimes(1);
    expect(result?.accessToken).toBe("new-access-token");
  });

  it("still refreshes a token already inside the provider's own lead", async () => {
    mocks.refreshCredentials.mockResolvedValue({
      accessToken: "new-access-token",
      expiresIn: 3600,
    });

    const conn = connectionExpiringIn(60 * 1000);
    const result = await refreshOne(conn, { refreshImpl: stubCommit(conn) });

    expect(mocks.refreshCredentials).toHaveBeenCalledTimes(1);
    expect(result?.accessToken).toBe("new-access-token");
  });

  // Selection, not force, is what keeps healthy tokens alone: force is only
  // applied to connections the scheduler already chose.
  it("leaves a token outside the scheduler lead untouched", () => {
    expect(selectConnectionsNeedingRefresh([connectionExpiringIn(24 * 60 * 60 * 1000)])).toHaveLength(0);
  });

  it("swallows an upstream refresh failure so one bad connection cannot kill the tick", async () => {
    mocks.refreshCredentials.mockRejectedValue(new Error("upstream 503"));

    const conn = connectionExpiringIn(TEN_MINUTES);
    await expect(refreshOne(conn, { refreshImpl: stubCommit(conn) })).resolves.toBeNull();
    expect(mocks.refreshCredentials).toHaveBeenCalledTimes(1);
  });

  // A row the issuer proved dead is revived only by a fresh login, so the
  // scheduler must not spend a refresh attempt (and a log line) on it every
  // tick forever.
  it("never refreshes a row pinned as reauth_required", async () => {
    await runBackgroundTokenRefreshTick({
      loadConnections: async () => [
        connectionExpiringIn(TEN_MINUTES, { testStatus: "reauth_required", errorCode: "REAUTH" }),
        connectionExpiringIn(TEN_MINUTES, { errorCode: "REAUTH" }),
      ],
    });

    expect(mocks.refreshCredentials).not.toHaveBeenCalled();
  });
});
