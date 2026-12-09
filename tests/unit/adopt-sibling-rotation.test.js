// Refresh tokens from WorkBuddy/CodeBuddy CN are single-use: spending one a
// second time makes the issuer revoke the whole grant family (12153
// invalid_grant) and the account is signed out. Two callers can race off one
// stored row — a request, a background tick, six multimodal handlers — so every
// spend path must first ask the store whether a sibling already rotated.
//
// This pins the single shared guard both entry A (refreshAndUpdateCredentials)
// and entry B (checkAndRefreshToken → refreshProviderCredentials) delegate to.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  // The network spend. Resolves to what the issuer answered.
  network: vi.fn(),
}));

vi.mock("../../open-sse/services/tokenRefresh.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, refreshTokenByProvider: mocks.network };
});

const { adoptSiblingRotation, refreshProviderCredentials } = await import(
  "../../open-sse/services/oauthCredentialManager.js"
);

const PROVIDER = "codebuddy-cn";

function stored(overrides = {}) {
  return {
    id: "conn-1",
    provider: PROVIDER,
    accessToken: "access-stored",
    refreshToken: "refresh-stored",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("adoptSiblingRotation", () => {
  it("adopts the stored row when its refresh token moved past the caller's", async () => {
    const row = stored();
    const loadConnection = vi.fn().mockResolvedValue(row);

    await expect(
      adoptSiblingRotation(PROVIDER, { refreshToken: "refresh-stale", connectionId: "conn-1" }, loadConnection)
    ).resolves.toBe(row);
  });

  it("declines when the store still holds the very token this call carries", async () => {
    const loadConnection = vi.fn().mockResolvedValue(stored({ refreshToken: "refresh-stale" }));

    await expect(
      adoptSiblingRotation(PROVIDER, { refreshToken: "refresh-stale", connectionId: "conn-1" }, loadConnection)
    ).resolves.toBeNull();
  });

  it("fails open when the store read throws", async () => {
    const loadConnection = vi.fn().mockRejectedValue(new Error("db unavailable"));

    await expect(
      adoptSiblingRotation(PROVIDER, { refreshToken: "refresh-stale", connectionId: "conn-1" }, loadConnection)
    ).resolves.toBeNull();
  });

  it("ignores a row that belongs to another provider", async () => {
    const loadConnection = vi.fn().mockResolvedValue(stored({ provider: "claude" }));

    await expect(
      adoptSiblingRotation(PROVIDER, { refreshToken: "refresh-stale", connectionId: "conn-1" }, loadConnection)
    ).resolves.toBeNull();
  });

  it("does nothing without a connection id or a loader", async () => {
    await expect(
      adoptSiblingRotation(PROVIDER, { refreshToken: "refresh-stale", connectionId: null }, vi.fn())
    ).resolves.toBeNull();
    await expect(
      adoptSiblingRotation(PROVIDER, { refreshToken: "refresh-stale", connectionId: "conn-1" }, undefined)
    ).resolves.toBeNull();
  });
});

describe("entry B: refreshProviderCredentials never spends an already-rotated token", () => {
  it("returns the sibling's rotation instead of POSTing to the issuer", async () => {
    const row = stored();
    const loadConnection = vi.fn().mockResolvedValue(row);

    const result = await refreshProviderCredentials(
      PROVIDER,
      { refreshToken: "refresh-stale", connectionId: "conn-1" },
      null,
      null,
      { loadConnection }
    );

    expect(result).toBe(row);
    expect(mocks.network).not.toHaveBeenCalled();
  });

  it("spends exactly once when the store still holds the caller's token", async () => {
    const loadConnection = vi.fn().mockResolvedValue(stored({ refreshToken: "refresh-stale" }));
    mocks.network.mockResolvedValue({ accessToken: "access-new", refreshToken: "refresh-new", expiresIn: 3600 });

    const result = await refreshProviderCredentials(
      PROVIDER,
      { refreshToken: "refresh-stale", connectionId: "conn-1" },
      null,
      null,
      { loadConnection }
    );

    expect(mocks.network).toHaveBeenCalledTimes(1);
    expect(result.accessToken).toBe("access-new");
    expect(result.refreshToken).toBe("refresh-new");
  });
});
