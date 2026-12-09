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
  validateApiKey: vi.fn(),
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
  validateApiKey: dbMocks.validateApiKey,
}));

const { getProviderCredentials } = await import("../../src/sse/services/auth.js");
const { REAUTH_REQUIRED_COOLDOWN_MS } = await import("../../open-sse/config/errorConfig.js");

const NOW = Date.parse("2026-11-18T06:00:00.000Z");
const PROVIDER = "codebuddy-cn";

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
    updatedAt: new Date(NOW - REAUTH_REQUIRED_COOLDOWN_MS - 60_000).toISOString(),
    ...extra,
  };
}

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
    dbMocks.getProviderConnections.mockResolvedValue([
      row("dead", 1, {
        testStatus: "reauth_required",
        errorCode: "REAUTH",
        lastErrorAt: new Date(NOW - REAUTH_REQUIRED_COOLDOWN_MS - 1000).toISOString(),
      }),
      row("alive", 2),
    ]);

    const selected = await getProviderCredentials(PROVIDER, null, "claude-sonnet-4", { now: NOW });

    expect(selected.connectionId).toBe("alive");
  });

  it("treats a lone errorCode REAUTH the same way", async () => {
    dbMocks.getProviderConnections.mockResolvedValue([
      row("dead", 1, { errorCode: "REAUTH", lastErrorAt: new Date(NOW - REAUTH_REQUIRED_COOLDOWN_MS - 1000).toISOString() }),
      row("alive", 2),
    ]);

    const selected = await getProviderCredentials(PROVIDER, null, "claude-sonnet-4", { now: NOW });

    expect(selected.connectionId).toBe("alive");
  });

  it("still routes to it for the 30-minute window after the pin", async () => {
    dbMocks.getProviderConnections.mockResolvedValue([
      row("dead", 1, {
        testStatus: "reauth_required",
        errorCode: "REAUTH",
        lastErrorAt: new Date(NOW - 60_000).toISOString(),
      }),
      row("alive", 2),
    ]);

    const selected = await getProviderCredentials(PROVIDER, null, "claude-sonnet-4", { now: NOW });

    expect(selected.connectionId).toBe("dead");
  });

  it("reports the pool as empty rather than handing out a dead grant", async () => {
    dbMocks.getProviderConnections.mockResolvedValue([
      row("dead", 1, {
        testStatus: "reauth_required",
        errorCode: "REAUTH",
        lastErrorAt: new Date(NOW - REAUTH_REQUIRED_COOLDOWN_MS - 1000).toISOString(),
      }),
    ]);

    const selected = await getProviderCredentials(PROVIDER, null, "claude-sonnet-4", { now: NOW });

    expect(selected).toBeNull();
  });
});
