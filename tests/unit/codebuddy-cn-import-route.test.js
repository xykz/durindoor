/**
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const createProviderConnection = vi.hoisted(() => vi.fn());
const getProviderConnections = vi.hoisted(() => vi.fn());
const fetchMock = vi.hoisted(() => vi.fn());

vi.mock("@/models", () => ({ createProviderConnection, getProviderConnections }));

// The import must never reach the vendor, so any fetch is a failure signal.
vi.stubGlobal("fetch", fetchMock);

import { POST } from "../../src/app/api/oauth/codebuddy-cn/bulk-import/route.js";

const ACCESS = `h.${Buffer.from(JSON.stringify({ sub: "uid-1", exp: 1_900_000_000 })).toString("base64url")}.s`;
const REFRESH = `h.${Buffer.from(JSON.stringify({ sub: "uid-1", typ: "Offline" })).toString("base64url")}.s`;
const PHONE = "13900000000";

function request(body) {
  return new Request("http://localhost/api/oauth/codebuddy-cn/bulk-import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function credentialFile() {
  return {
    account: { uid: "uid-1", nickname: "nick", phoneNumber: PHONE, type: "personal", sso: { domain: "" } },
    auth: {
      accessToken: ACCESS,
      refreshToken: REFRESH,
      tokenType: "Bearer",
      domain: "www.workbuddy.cn",
      expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
      lastRefreshTime: Date.now(),
    },
  };
}

describe("CodeBuddy CN credential file import", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getProviderConnections.mockResolvedValue([]);
    createProviderConnection.mockResolvedValue({ id: "cbcn-1" });
  });

  it("persists the file as an active OAuth connection", async () => {
    const response = await POST(request(credentialFile()));
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data).toMatchObject({ success: 1, failed: 0 });
    expect(data.results[0]).toMatchObject({ index: 0, ok: true, id: "cbcn-1", updated: false });
    expect(createProviderConnection).toHaveBeenCalledWith(expect.objectContaining({
      provider: "codebuddy-cn",
      authType: "oauth",
      accessToken: ACCESS,
      refreshToken: REFRESH,
      email: PHONE,
      testStatus: "active",
      isActive: true,
    }));
    expect(createProviderConnection.mock.calls[0][0].providerSpecificData).toMatchObject({
      authMethod: "desktop_file",
      domain: "www.workbuddy.cn",
      uid: "uid-1",
    });
  });

  it("makes no upstream call", async () => {
    await POST(request(credentialFile()));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports which row an import updated", async () => {
    getProviderConnections.mockResolvedValue([{ id: "cbcn-1" }]);
    const data = await (await POST(request(credentialFile()))).json();
    expect(data.results[0].updated).toBe(true);
  });

  it("redacts tokens and phone numbers from a persistence error", async () => {
    createProviderConnection.mockRejectedValue(new Error(`collision ${ACCESS} / ${PHONE}`));
    const data = await (await POST(request(credentialFile()))).json();

    expect(data).toMatchObject({ success: 0, failed: 1 });
    expect(data.results[0].error).toBe("collision [REDACTED] / [REDACTED]");
  });

  it("keeps going after one bad item", async () => {
    const data = await (await POST(request([{ auth: { accessToken: ACCESS } }, credentialFile()]))).json();
    expect(data).toMatchObject({ success: 1, failed: 1 });
    expect(data.results[0].error).toBe("Missing refreshToken");
  });

  it("rejects a body with no accounts", async () => {
    const response = await POST(request({ accounts: [] }));
    expect(response.status).toBe(400);
  });
});
