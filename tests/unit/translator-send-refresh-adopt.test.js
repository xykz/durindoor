// The translator console's /send route is a second, independent 401/403 retry
// path. It used to refresh bare — no sibling-rotation adoption, no dedup, no
// group lane — so a translator request could spend a single-use refresh token
// that a background tick or dashboard poll had already spent, and the issuer
// revoked the whole grant family (CodeBuddy CN answers a second spend with
// 12153 invalid_grant and signs the account out).
//
// This pins the fix: on 401 the route re-reads the stored row INSIDE the
// rotation lane and adopts a rotation a sibling already committed instead of
// spending again.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connections: [],
  connectionCalls: 0,
  updateProviderConnection: vi.fn(async () => {}),
  execute: vi.fn(),
  refreshCredentials: vi.fn(),
}));

vi.mock("@/lib/localDb.js", () => ({
  getProviderConnections: vi.fn(async () => {
    // First call = connection selection; subsequent calls = the re-read inside
    // the 401 handler. Both return whatever the shared queue currently holds so
    // a test can simulate "a sibling rotated between selection and retry".
    const idx = Math.min(mocks.connectionCalls, mocks.connections.length - 1);
    mocks.connectionCalls += 1;
    return [mocks.connections[idx]];
  }),
  updateProviderConnection: mocks.updateProviderConnection,
}));

vi.mock("@/lib/network/connectionProxy.js", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));

vi.mock("open-sse/index.js", () => ({
  getExecutor: () => ({
    execute: mocks.execute,
    refreshCredentials: mocks.refreshCredentials,
  }),
}));

const { POST } = await import("../../src/app/api/translator/send/route.js");

const PROVIDER = "codebuddy-cn";

function row(overrides = {}) {
  return {
    id: "conn-1",
    provider: PROVIDER,
    isActive: true,
    apiKey: "sk-test",
    accessToken: "access-stale",
    refreshToken: "refresh-stale",
    ...overrides,
  };
}

function request() {
  return new Request("http://localhost/api/translator/send", {
    method: "POST",
    body: JSON.stringify({ provider: PROVIDER, model: "codebuddy-cn/default", body: { messages: [] } }),
  });
}

const unauthorized = () => ({ status: 401, ok: false, text: async () => "unauthorized" });
const ok = () => ({ status: 200, ok: true, body: "stream-body" });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.connectionCalls = 0;
  mocks.connections = [row()];
});

describe("translator /send 401 refresh path", () => {
  it("adopts a sibling rotation instead of spending the single-use token again", async () => {
    // Selection sees the stale row; by the time the 401 handler re-reads, a
    // sibling has committed a rotation.
    mocks.connections = [row(), row({ accessToken: "access-new", refreshToken: "refresh-new" })];
    mocks.execute.mockResolvedValueOnce({ response: unauthorized() }).mockResolvedValueOnce({ response: ok() });

    const res = await POST(request());

    expect(res.status).toBe(200);
    // The sibling's token was adopted: no second network spend.
    expect(mocks.refreshCredentials).not.toHaveBeenCalled();
    // The adopted rotation is persisted so the DB converges on the winner.
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith(
      "conn-1",
      expect.objectContaining({ accessToken: "access-new", refreshToken: "refresh-new" })
    );
  });

  it("spends through the executor when no sibling has rotated", async () => {
    mocks.connections = [row()];
    mocks.execute.mockResolvedValueOnce({ response: unauthorized() }).mockResolvedValueOnce({ response: ok() });
    mocks.refreshCredentials.mockResolvedValue({
      accessToken: "access-fresh",
      refreshToken: "refresh-fresh",
      expiresIn: 3600,
    });

    const res = await POST(request());

    expect(res.status).toBe(200);
    expect(mocks.refreshCredentials).toHaveBeenCalledTimes(1);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith(
      "conn-1",
      expect.objectContaining({ accessToken: "access-fresh", refreshToken: "refresh-fresh" })
    );
  });
});
