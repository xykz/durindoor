/**
 * Unit tests for GET /api/v1/codebuddy-cn/accounts and the pure export builder.
 *
 * The route hands out PLAINTEXT access/refresh tokens, so the assertions cover
 * both the shaping contract and the security envelope (auth gate runs before any
 * DB read, no-store, no wildcard CORS, no token in error responses).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHash } from "node:crypto";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  validateApiKey: vi.fn(),
  hasValidCliToken: vi.fn(),
  extractApiKeyCandidates: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  validateApiKey: mocks.validateApiKey,
}));

vi.mock("@/sse/services/auth.js", () => ({
  extractApiKeyCandidates: mocks.extractApiKeyCandidates,
  hasValidCliToken: mocks.hasValidCliToken,
}));

const { GET, OPTIONS } = await import("../../src/app/api/v1/codebuddy-cn/accounts/route");
const { buildCodebuddyCnAccountExport, deriveAccountId } = await import(
  "../../src/shared/services/codebuddyAccountExport"
);

const UUID_A = "11111111-2222-3333-4444-555555555555";
const UUID_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

function connection(overrides = {}) {
  return {
    id: UUID_A,
    provider: "codebuddy-cn",
    authType: "oauth",
    isActive: true,
    name: "13360580715",
    email: null,
    accessToken: "cbcn-access-1",
    refreshToken: "cbcn-refresh-1",
    expiresAt: "2026-12-29T16:53:23.033Z",
    lastRefreshAt: null,
    providerSpecificData: {},
    ...overrides,
  };
}

function request(headers = {}) {
  return { headers: new Headers(headers), url: "http://localhost/v1/codebuddy-cn/accounts" };
}

async function readJson(response) {
  return JSON.parse(await response.text());
}

describe("GET /api/v1/codebuddy-cn/accounts — authorization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.extractApiKeyCandidates.mockReturnValue([]);
    mocks.hasValidCliToken.mockResolvedValue(false);
    mocks.validateApiKey.mockResolvedValue(false);
    mocks.getProviderConnections.mockResolvedValue([]);
  });

  it("401s with no credential and never touches the database", async () => {
    const response = await GET(request());

    expect(response.status).toBe(401);
    expect(await readJson(response)).toEqual({ error: "Unauthorized" });
    // The gate must run first: reading rows before authorizing would still
    // decrypt credentials into memory for an anonymous caller.
    expect(mocks.getProviderConnections).not.toHaveBeenCalled();
  });

  it("401s for an invalid API key", async () => {
    mocks.extractApiKeyCandidates.mockReturnValue(["sk-bogus"]);

    const response = await GET(request({ "x-api-key": "sk-bogus" }));

    expect(response.status).toBe(401);
    expect(mocks.getProviderConnections).not.toHaveBeenCalled();
  });

  it("accepts any one valid candidate from the four supported carriers", async () => {
    mocks.extractApiKeyCandidates.mockReturnValue(["sk-dead", "sk-live"]);
    mocks.validateApiKey.mockImplementation(async (k) => k === "sk-live");

    const response = await GET(request({ authorization: "Bearer sk-live" }));

    expect(response.status).toBe(200);
    expect(mocks.validateApiKey).toHaveBeenCalledWith("sk-dead");
    expect(mocks.validateApiKey).toHaveBeenCalledWith("sk-live");
  });

  it("accepts the machine CLI token without requiring an API key", async () => {
    mocks.hasValidCliToken.mockResolvedValue(true);

    const response = await GET(request({ "x-9r-cli-token": "cli-token" }));

    expect(response.status).toBe(200);
    expect(mocks.validateApiKey).not.toHaveBeenCalled();
  });

  it("does not distinguish missing from invalid credentials in the body", async () => {
    const missing = await GET(request());
    mocks.extractApiKeyCandidates.mockReturnValue(["sk-bogus"]);
    const invalid = await GET(request({ "x-api-key": "sk-bogus" }));

    expect(await readJson(missing)).toEqual(await readJson(invalid));
  });
});

describe("GET /api/v1/codebuddy-cn/accounts — payload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hasValidCliToken.mockResolvedValue(true);
    mocks.extractApiKeyCandidates.mockReturnValue([]);
  });

  it("returns version 1 and the mapped accounts", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      connection(),
      connection({ id: UUID_B, name: "second", accessToken: "a2", refreshToken: "r2" }),
    ]);

    const response = await GET(request());
    const body = await readJson(response);

    expect(response.status).toBe(200);
    expect(body.version).toBe(1);
    expect(body.accounts).toHaveLength(2);
    // Only the two declared top-level keys — no timestamps or debug extras.
    expect(Object.keys(body).sort()).toEqual(["accounts", "version"]);
  });

  it("matches the reference field-for-field", async () => {
    mocks.getProviderConnections.mockResolvedValue([connection()]);

    const body = await readJson(await GET(request()));
    const account = body.accounts[0];

    expect(account).toEqual({
      id: createHash("sha256").update(UUID_A).digest("hex").slice(0, 16),
      label: "13360580715",
      endpoint: "https://copilot.tencent.com",
      domain: null,
      uid: null,
      enterpriseId: null,
      accessToken: "cbcn-access-1",
      refreshToken: "cbcn-refresh-1",
      expiresAt: "2026-12-29T16:53:23.033Z",
      lastRefreshAt: null,
    });
    expect(account.id).toMatch(/^[0-9a-f]{16}$/);
  });

  it("queries only the active codebuddy-cn connections", async () => {
    mocks.getProviderConnections.mockResolvedValue([]);

    await GET(request());

    expect(mocks.getProviderConnections).toHaveBeenCalledWith({
      provider: "codebuddy-cn",
      isActive: true,
    });
  });

  it("sets no-store and advertises no wildcard CORS", async () => {
    mocks.getProviderConnections.mockResolvedValue([connection()]);

    const response = await GET(request());

    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("returns 500 without leaking credentials when the read fails", async () => {
    const boom = new Error("db exploded");
    mocks.getProviderConnections.mockRejectedValue(boom);

    const response = await GET(request());
    const text = await response.text();

    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toEqual({ error: "Failed to export accounts" });
    expect(text).not.toContain("cbcn-access-1");
    expect(text).not.toContain("db exploded");
  });

  it("answers OPTIONS with 204 and no allow-origin", async () => {
    const response = await OPTIONS();

    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

describe("buildCodebuddyCnAccountExport", () => {
  it("returns an empty account list for a non-array input", () => {
    expect(buildCodebuddyCnAccountExport(undefined)).toEqual({ version: 1, accounts: [] });
    expect(buildCodebuddyCnAccountExport([])).toEqual({ version: 1, accounts: [] });
  });

  it("keeps a refresh-token-only grant (still usable by the consumer)", () => {
    const [account] = buildCodebuddyCnAccountExport([connection({ accessToken: "" })]).accounts;

    expect(account.accessToken).toBe("");
    expect(account.refreshToken).toBe("cbcn-refresh-1");
  });

  it("drops non-oauth, explicitly disabled, foreign, and id-less connections", () => {
    const result = buildCodebuddyCnAccountExport([
      connection(),
      connection({ authType: "apikey" }),
      connection({ isActive: false }),
      connection({ provider: "cursor" }),
      connection({ id: "" }),
    ]);

    expect(result.accounts).toHaveLength(1);
  });

  it("keeps a legacy row whose isActive flag was never written", () => {
    const result = buildCodebuddyCnAccountExport([connection({ isActive: undefined })]);

    expect(result.accounts).toHaveLength(1);
  });

  it("falls back label to email, then to an empty string", () => {
    const [byEmail] = buildCodebuddyCnAccountExport([
      connection({ name: "", email: "a@b.c" }),
    ]).accounts;
    const [byNothing] = buildCodebuddyCnAccountExport([connection({ name: "", email: "" })]).accounts;

    expect(byEmail.label).toBe("a@b.c");
    expect(byNothing.label).toBe("");
  });

  it("prefers a per-connection baseUrl over the registry default", () => {
    const [overridden] = buildCodebuddyCnAccountExport([
      connection({ providerSpecificData: { baseUrl: "https://cb.example.com" } }),
    ]).accounts;

    expect(overridden.endpoint).toBe("https://cb.example.com");
  });

  it("passes through domain / uid / enterpriseId when present", () => {
    const [account] = buildCodebuddyCnAccountExport([
      connection({ providerSpecificData: { domain: "corp", uid: "u-1", enterpriseId: "ent-9" } }),
    ]).accounts;

    expect(account).toMatchObject({ domain: "corp", uid: "u-1", enterpriseId: "ent-9" });
  });

  it("normalizes timestamps to ISO and nulls unparseable ones", () => {
    const [account] = buildCodebuddyCnAccountExport([
      connection({
        expiresAt: "2026-12-29T16:53:23.033Z",
        lastRefreshAt: "not-a-date",
      }),
    ]).accounts;

    expect(account.expiresAt).toBe("2026-12-29T16:53:23.033Z");
    expect(account.lastRefreshAt).toBeNull();
  });

  it("derives a stable id that changes with the connection id", () => {
    expect(deriveAccountId(UUID_A)).toBe(deriveAccountId(UUID_A));
    expect(deriveAccountId(UUID_A)).not.toBe(deriveAccountId(UUID_B));
    expect(deriveAccountId(UUID_A)).toHaveLength(16);
  });

  it("preserves the caller's order (getProviderConnections returns priority order)", () => {
    const result = buildCodebuddyCnAccountExport([
      connection({ id: UUID_B, name: "b" }),
      connection({ id: UUID_A, name: "a" }),
    ]);

    expect(result.accounts.map((a) => a.label)).toEqual(["b", "a"]);
  });
});