/**
 * A row the issuer proved dead must stop being picked.
 *
 * `persistReauthRequired` deliberately does not deactivate the row, so the
 * account keeps answering with its still-valid access token — and when that
 * token runs out days later, it "signs itself out" with nothing pointing at the
 * cause. Renewal already refuses such rows; selection is the other half.
 *
 * The 30-minute window after the pin is the exception: live traffic discovers
 * the failure through it and benches the row (`markAccountUnavailable`).
 *
 * Source: `src/shared/utils/connectionStatus.js` (`isReauthPinned`,
 * `reauthPinnedRowStillRoutable`) and the selection gate in
 * `src/sse/services/auth.js`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  getProxyPools: vi.fn(),
  getQuotaFetchState: vi.fn(),
  getQuotaReservationPressure: vi.fn(),
  getConnectionTokenTotals24h: vi.fn(),
  validateApiKey: vi.fn()
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: dbMocks.getProviderConnections,
  getProviderConnectionById: dbMocks.getProviderConnectionById,
  updateProviderConnection: dbMocks.updateProviderConnection,
  getSettings: dbMocks.getSettings,
  getProxyPools: dbMocks.getProxyPools,
  getQuotaFetchState: dbMocks.getQuotaFetchState,
  getQuotaReservationPressure: dbMocks.getQuotaReservationPressure,
  getConnectionTokenTotals24h: dbMocks.getConnectionTokenTotals24h,
  validateApiKey: dbMocks.validateApiKey
}));

const { getProviderCredentials } = await import("../../src/sse/services/auth.js");
const { REAUTH_REQUIRED_COOLDOWN_MS } = await import("../../open-sse/config/errorConfig.js");
const { isReauthPinned, reauthPinnedRowStillRoutable } =
  await import("../../src/shared/utils/connectionStatus.js");

const NOW = Date.parse("2026-11-18T06:00:00.000Z");
const PROVIDER = "codebuddy-cn";
const LONG_AGO = new Date(NOW - REAUTH_REQUIRED_COOLDOWN_MS - 60_000).toISOString();
const PINNED_LONG_AGO = new Date(NOW - REAUTH_REQUIRED_COOLDOWN_MS - 1000).toISOString();

function row(id, priority, extra = {}) {
  return {
    id,
    provider: PROVIDER,
    name: id,
    authType: "oauth",
    accessToken: `token-${id}`,
    refreshToken: `refresh-${id}`,
    priority,
    isActive: true,
    updatedAt: LONG_AGO,
    ...extra
  };
}

function pinnedRow(id, priority) {
  return row(id, priority, {
    testStatus: "reauth_required",
    errorCode: "REAUTH",
    lastErrorAt: PINNED_LONG_AGO
  });
}

describe("isReauthPinned / reauthPinnedRowStillRoutable", () => {
  it("recognises the pin by testStatus or by errorCode alone", () => {
    expect(isReauthPinned({ testStatus: "reauth_required" })).toBe(true);
    expect(isReauthPinned({ errorCode: "REAUTH" })).toBe(true);
    expect(isReauthPinned({ testStatus: "active" })).toBe(false);
    expect(isReauthPinned(null)).toBe(false);
  });

  it("keeps a pinned row routable inside the grace window and drops it after", () => {
    const fresh = pinnedRow("fresh", 1);
    fresh.lastErrorAt = new Date(NOW - 60_000).toISOString();
    expect(reauthPinnedRowStillRoutable(fresh, NOW)).toBe(true);

    expect(reauthPinnedRowStillRoutable(pinnedRow("stale", 1), NOW)).toBe(false);
  });

  it("never routes an inactive row, pinned or not", () => {
    expect(reauthPinnedRowStillRoutable(row("off", 1, { isActive: false }), NOW)).toBe(false);
    expect(reauthPinnedRowStillRoutable({ ...pinnedRow("off-pinned", 1), isActive: false }, NOW)).toBe(false);
  });

  it("treats a pinned row without a usable timestamp as unroutable", () => {
    expect(
      reauthPinnedRowStillRoutable(
        { id: "x", isActive: true, testStatus: "reauth_required", lastErrorAt: null, updatedAt: null },
        NOW
      )
    ).toBe(false);
  });
});

describe("selection drops rows pinned as reauth_required", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.getSettings.mockResolvedValue({});
    dbMocks.getProxyPools.mockResolvedValue([]);
    dbMocks.getQuotaFetchState.mockResolvedValue(null);
    dbMocks.getQuotaReservationPressure.mockResolvedValue(new Map());
    dbMocks.getConnectionTokenTotals24h.mockResolvedValue(new Map());
    dbMocks.updateProviderConnection.mockImplementation(async (id, patch) => ({ ...row(id, 1), ...patch }));
  });

  it("skips the pinned row even though it has the highest priority", async () => {
    dbMocks.getProviderConnections.mockResolvedValue([pinnedRow("dead", 1), row("alive", 2)]);

    const selected = await getProviderCredentials(PROVIDER, null, "claude-sonnet-4", { now: NOW });

    expect(selected.connectionId).toBe("alive");
  });

  it("treats a lone errorCode REAUTH the same way", async () => {
    dbMocks.getProviderConnections.mockResolvedValue([
      row("dead", 1, { errorCode: "REAUTH", lastErrorAt: PINNED_LONG_AGO }),
      row("alive", 2)
    ]);

    const selected = await getProviderCredentials(PROVIDER, null, "claude-sonnet-4", { now: NOW });

    expect(selected.connectionId).toBe("alive");
  });

  it("still routes to it for the 30-minute window after the pin", async () => {
    dbMocks.getProviderConnections.mockResolvedValue([
      row("dead", 1, {
        testStatus: "reauth_required",
        errorCode: "REAUTH",
        lastErrorAt: new Date(NOW - 60_000).toISOString()
      }),
      row("alive", 2)
    ]);

    const selected = await getProviderCredentials(PROVIDER, null, "claude-sonnet-4", { now: NOW });

    expect(selected.connectionId).toBe("dead");
  });

  it("reports the pool as empty rather than handing out a dead grant", async () => {
    dbMocks.getProviderConnections.mockResolvedValue([pinnedRow("dead", 1)]);

    const selected = await getProviderCredentials(PROVIDER, null, "claude-sonnet-4", { now: NOW });

    expect(selected).toBeNull();
  });

  it("cannot rank a pinned row back in through use-before-expiry", async () => {
    // The allowance plan sorts the rows it is handed; a pinned row that reached
    // it would be picked whenever its allowance share is the largest. The pin
    // gate runs before the plan, so the plan never sees it.
    dbMocks.getProviderConnections.mockResolvedValue([pinnedRow("dead", 1), row("alive", 2)]);

    const selected = await getProviderCredentials(PROVIDER, null, "claude-sonnet-4", {
      now: NOW,
      accountStrategy: "use-before-expiry"
    });

    expect(selected.connectionId).toBe("alive");
  });

  it("cannot rank a pinned row back in through least-used", async () => {
    dbMocks.getProviderConnections.mockResolvedValue([pinnedRow("dead", 1), row("alive", 2)]);

    const selected = await getProviderCredentials(PROVIDER, null, "claude-sonnet-4", {
      now: NOW,
      accountStrategy: "least-used"
    });

    expect(selected.connectionId).toBe("alive");
  });
});
