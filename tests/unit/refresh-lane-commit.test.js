// The rotation lane must own BOTH halves of a refresh: the network spend and
// the commit of the rotated credential.
//
// Rotating issuers (CodeBuddy CN answers a second spend of one refresh token
// with 12153 `invalid_grant` and revokes the family) make the ordering load
// bearing. If the winner commits after releasing the lane, a caller queued
// behind it enters the lane while the store still holds the pre-rotation row:
// adoptSiblingRotation sees nothing to adopt, the queued caller spends the
// token the winner just burned, and the account is signed out.
//
// Two entry points run this lane:
//   A. refreshAndUpdateCredentials (src/shared/services/providerCredentials.js)
//      — request path and quota-forced refresh.
//   B. checkAndRefreshToken -> refreshProviderCredentials
//      (src/sse/services/tokenRefresh.js, open-sse/services/oauthCredentialManager.js)
//      — background tick and the six multimodal handlers.
//
// The store below is only ever written by the refresh flow's own commit, and
// the fake spend checks the store at the instant it runs — so a spend that
// starts before the previous commit fails loudly instead of corrupting quietly.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  // Who is in the store right now, mutated only by a commit.
  rows: new Map(),
  // Rotation counters so each account rotates its own token family.
  generations: new Map(),
  // The spend: resolves to what the issuer answered, or an invalid_grant marker.
  network: vi.fn(),
  updateProviderConnection: vi.fn(),
  getProviderConnectionById: vi.fn()
}));

// tokenRefreshByProvider is what both entry points call to reach the issuer.
// Partial mock: the real provider dispatch and error classification stay real,
// only the per-provider network refresh is replaced.
vi.mock("../../open-sse/services/tokenRefresh.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, refreshTokenByProvider: mocks.network };
});

vi.mock("../../src/lib/localDb.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getProviderConnectionById: mocks.getProviderConnectionById,
    updateProviderConnection: mocks.updateProviderConnection
  };
});

const { refreshAndUpdateCredentials } = await import("../../src/shared/services/providerCredentials.js");
const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");

const PROVIDER = "codebuddy-cn";
const CONNECTION_ID = "conn-1";

function stored(overrides = {}) {
  return {
    id: CONNECTION_ID,
    provider: PROVIDER,
    authType: "oauth",
    accessToken: "access-old",
    refreshToken: "refresh-old",
    isActive: true,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides
  };
}

function seed(row = stored()) {
  mocks.rows.set(CONNECTION_ID, row);
  mocks.generations.set(CONNECTION_ID, 0);
}

// The credential a caller read just before it started refreshing.
function snapshot() {
  return { ...mocks.rows.get(CONNECTION_ID) };
}

function flushMicrotasks(rounds = 6) {
  let chain = Promise.resolve();
  for (let i = 0; i < rounds; i += 1) chain = chain.then(() => Promise.resolve());
  return chain;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rows.clear();
  mocks.generations.clear();
  process.env.CODEX_REFRESH_SPACING_MS = "0";

  mocks.getProviderConnectionById.mockImplementation(async (id) => {
    const row = mocks.rows.get(id);
    return row ? { ...row } : null;
  });

  // Compare-and-swap like connectionsRepo.updateProviderConnection: the write
  // is rejected when the stored credential no longer matches what the caller
  // last saw, so a late commit can never overwrite a newer rotation.
  mocks.updateProviderConnection.mockImplementation(async (id, patch, options = {}) => {
    const current = mocks.rows.get(id);
    if (!current) return null;
    const expected = options.expectedRefreshContext;
    const matches = !expected ||
      JSON.stringify([expected.accessToken, expected.refreshToken]) ===
      JSON.stringify([current.accessToken, current.refreshToken]);
    if (!matches) {
      return options.returnCommitResult ? { applied: false, connection: { ...current } } : { ...current };
    }
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    mocks.rows.set(id, next);
    return options.returnCommitResult ? { applied: true, connection: { ...next } } : { ...next };
  });

  mocks.network.mockImplementation(async (provider, credentials) => {
    const id = credentials.connectionId;
    const current = mocks.rows.get(id);
    if (!current) throw new Error("nothing stored");
    if (credentials.refreshToken !== current.refreshToken) {
      // The lane released before the previous winner committed: the caller
      // is about to burn a token the issuer already rotated away.
      return { error: "invalid_grant", detail: "refresh token already spent" };
    }
    const generation = (mocks.generations.get(id) || 0) + 1;
    mocks.generations.set(id, generation);
    // The issuer rotates ONLY in its answer; it does not roll anything back.
    return {
      accessToken: `access-${generation}`,
      refreshToken: `refresh-${generation}`,
      expiresIn: 3600
    };
  });
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.CODEX_REFRESH_SPACING_MS;
});

// Entry A dependencies: the executor table is not needed for codebuddy-cn (it
// goes through the DefaultExecutor's refresher), so a minimal one suffices.
function entryADeps() {
  return {
    getExecutorImpl: vi.fn(() => ({
      needsRefresh: vi.fn(() => true),
      refreshCredentials: vi.fn(async (credentials) => {
        const answer = await mocks.network(PROVIDER, credentials);
        if (answer?.error) return answer;
        return answer;
      })
    })),
    getProviderConnectionByIdImpl: mocks.getProviderConnectionById,
    updateProviderConnectionImpl: mocks.updateProviderConnection,
    now: () => Date.parse("2026-01-01T00:00:00.000Z"),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    reconcileDelays: [0],
    callerTimeoutMs: 2000
  };
}

describe("the rotation lane commits the rotation before releasing", () => {
  it("entry A: a queued caller adopts the winner's commit instead of re-spending", async () => {
    seed();
    const first = snapshot();
    const second = snapshot();

    const [a, b] = await Promise.all([
      refreshAndUpdateCredentials(first, true, null, entryADeps()),
      refreshAndUpdateCredentials(second, true, null, entryADeps())
    ]);

    // One spend, two callers on the same rotated grant.
    expect(mocks.network).toHaveBeenCalledTimes(1);
    expect(mocks.rows.get(CONNECTION_ID).refreshToken).toBe("refresh-1");
    expect(a).toMatchObject({ refreshed: true, connection: { accessToken: "access-1" } });
    expect(b).toMatchObject({ connection: { accessToken: "access-1" } });
  });

  it("entry B: the background/multimodal path commits inside the lane too", async () => {
    seed();
    const first = snapshot();
    const second = snapshot();

    const [a, b] = await Promise.all([
      checkAndRefreshToken(PROVIDER, first, null, { force: true }),
      checkAndRefreshToken(PROVIDER, second, null, { force: true })
    ]);

    expect(mocks.network).toHaveBeenCalledTimes(1);
    expect(mocks.rows.get(CONNECTION_ID).refreshToken).toBe("refresh-1");
    expect(a.accessToken).toBe("access-1");
    expect(b.accessToken).toBe("access-1");
  });

  it("a caller racing entry A against entry B still spends once", async () => {
    seed();
    const requestPath = snapshot();
    const background = snapshot();

    const [a, b] = await Promise.all([
      refreshAndUpdateCredentials(requestPath, true, null, entryADeps()),
      checkAndRefreshToken(PROVIDER, background, null, { force: true })
    ]);

    expect(mocks.network).toHaveBeenCalledTimes(1);
    expect(mocks.rows.get(CONNECTION_ID).refreshToken).toBe("refresh-1");
    expect(a.connection.accessToken).toBe("access-1");
    expect(b.accessToken).toBe("access-1");
  });

  it("entry B does not write the dead credential back over a pinned row", async () => {
    const pinned = {
      ...stored(),
      testStatus: "reauth_required",
      errorCode: "REAUTH",
      lastErrorAt: "2026-01-01T00:00:01.000Z"
    };
    seed(pinned);
    mocks.network.mockResolvedValue({ error: "invalid_grant", detail: "grant revoked" });

    const result = await checkAndRefreshToken(PROVIDER, snapshot(), null, { force: true });

    // The issuer proved the grant dead: nothing is written back, so the pin and
    // the stored credentials stay exactly as they were.
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
    expect(mocks.rows.get(CONNECTION_ID)).toMatchObject({
      accessToken: "access-old",
      refreshToken: "refresh-old",
      testStatus: "reauth_required",
      errorCode: "REAUTH"
    });
    expect(result).toMatchObject({ testStatus: "reauth_required" });
  });

  it("entry A adopts the committed row when compare-and-swap rejects a stale rotation", async () => {
    seed();
    const stale = snapshot();
    // Another writer commits first (e.g. a human reconnect fixed the tokens).
    mocks.rows.set(CONNECTION_ID, { ...stored(), accessToken: "access-new", refreshToken: "refresh-new" });

    const result = await refreshAndUpdateCredentials(stale, true, null, {
      ...entryADeps(),
      getExecutorImpl: vi.fn(() => ({
        needsRefresh: vi.fn(() => true),
        refreshCredentials: vi.fn(async () => ({ accessToken: "access-stale", refreshToken: "refresh-stale" }))
      }))
    });

    expect(mocks.rows.get(CONNECTION_ID)).toMatchObject({
      accessToken: "access-new",
      refreshToken: "refresh-new"
    });
    expect(result).toMatchObject({ refreshed: false, connection: { accessToken: "access-new" } });
  });
});
