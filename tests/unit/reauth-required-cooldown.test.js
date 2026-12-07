/**
 * A dead OAuth grant must not be re-attempted on the generic 2-minute 401 cadence.
 *
 * `persistReauthRequired` pins a connection to `testStatus: "reauth_required"`
 * when the refresh token is provably dead — the only cure is a fresh login.
 * But `markAccountUnavailable` still benched a 401 for `COOLDOWN_MS.unauthorized` (2 min),
 * so the row re-entered selection every two minutes and the scheduler spent a
 * refresh attempt on a grant the upstream had already refused. Production logs
 * for CodeBuddy CN show exactly this loop on the accounts whose grant died.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";

const dbMocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
  getProviderConnectionById: vi.fn(),
  getSettings: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: dbMocks.getProviderConnections,
  updateProviderConnection: dbMocks.updateProviderConnection,
  getProviderConnectionById: dbMocks.getProviderConnectionById,
  getSettings: dbMocks.getSettings,
  validateApiKey: vi.fn(),
}));
vi.mock("@/shared/services/providerRateLimitEvidence", () => ({
  recordProviderRateLimitEvidence: vi.fn(),
  clearProviderRateLimitEvidence: vi.fn(),
}));

import { REAUTH_REQUIRED_COOLDOWN_MS, COOLDOWN_MS } from "../../open-sse/config/errorConfig.js";

const { markAccountUnavailable } = await import("../../src/sse/services/auth.js");

function connectionsFor(row) {
  return [{ id: "cbcn-a", provider: "codebuddy-cn", name: "cbcn-a", backoffLevel: 0, ...row }];
}

describe("dead OAuth grant cooldown", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.updateProviderConnection.mockResolvedValue({});
    dbMocks.getProviderConnectionById.mockResolvedValue(null);
  });

  it("benches a reauth_required connection well past the generic 401 window", async () => {
    dbMocks.getProviderConnections.mockResolvedValue(
      connectionsFor({ testStatus: "reauth_required", errorCode: "REAUTH" })
    );

    const result = await markAccountUnavailable("cbcn-a", 401, "Unauthorized", "codebuddy-cn", "deepseek-v4");

    expect(result.shouldFallback).toBe(true);
    expect(result.cooldownMs).toBeGreaterThanOrEqual(REAUTH_REQUIRED_COOLDOWN_MS);
    expect(result.cooldownMs).toBe(REAUTH_REQUIRED_COOLDOWN_MS);
  });

  it("keeps the REAUTH discriminator readable alongside the pin", async () => {
    // `persistReauthRequired` writes both `testStatus` and `errorCode`, but the
    // generic 401 path overwrites `errorCode` with the numeric status. The pin
    // therefore keys on `testStatus`; `errorCode: "REAUTH"` alone is not enough
    // to identify a dead grant.
    dbMocks.getProviderConnections.mockResolvedValue(connectionsFor({ errorCode: "REAUTH" }));

    const result = await markAccountUnavailable("cbcn-a", 401, "Unauthorized", "codebuddy-cn", "deepseek-v4");

    expect(result.cooldownMs).toBe(COOLDOWN_MS.unauthorized);
  });

  it("keeps the ordinary transient 401 bench for a healthy connection", async () => {
    dbMocks.getProviderConnections.mockResolvedValue(connectionsFor({ testStatus: "active" }));

    const result = await markAccountUnavailable("cbcn-a", 401, "Unauthorized", "codebuddy-cn", "deepseek-v4");

    expect(result.shouldFallback).toBe(true);
    expect(result.cooldownMs).toBeLessThan(REAUTH_REQUIRED_COOLDOWN_MS);
    expect(result.cooldownMs).toBe(COOLDOWN_MS.unauthorized);
  });
});
