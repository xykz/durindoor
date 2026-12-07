/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import {
  collectSecrets,
  decodeJwtClaims,
  normalizeAccounts,
  normalizeCandidate,
  redactMessage,
} from "../../src/lib/oauth/codebuddyCnImport.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Build an unsigned JWT-shaped token so decoding can be exercised without fixtures. */
function fakeJwt(claims) {
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  return `header.${payload}.signature`;
}

const ACCESS = fakeJwt({
  sub: "uid-123",
  nickname: "nick",
  preferred_username: "13800000000",
  typ: "Bearer",
  app_type: "codebuddy",
  iat: 1_760_000_000,
  exp: 1_762_419_200,
});
const REFRESH = fakeJwt({ sub: "uid-123", typ: "Offline", exp: 1_762_591_199 });

function workbuddyFile(overrides = {}) {
  return {
    account: {
      uid: "uid-123",
      nickname: "nick",
      uin: "10001",
      type: "personal",
      phoneNumber: "13800000000",
      sso: { domain: "corp.example" },
    },
    auth: {
      accessToken: ACCESS,
      refreshToken: REFRESH,
      tokenType: "Bearer",
      scope: "openid",
      domain: "www.workbuddy.cn",
      lastRefreshTime: 1_760_000_031_000,
      expiresIn: 2_419_200,
      expiresAt: 1_762_419_200_000,
      refreshExpiresAt: 1_762_591_199_000,
    },
    accounts: [{ uid: "uid-123" }],
    allAccounts: [{ uid: "uid-123" }],
    ...overrides,
  };
}

describe("decodeJwtClaims", () => {
  it("decodes the payload of a JWT-shaped token", () => {
    expect(decodeJwtClaims(ACCESS)?.sub).toBe("uid-123");
  });

  it("returns null for opaque tokens and junk instead of throwing", () => {
    expect(decodeJwtClaims("sk-opaque-token")).toBeNull();
    expect(decodeJwtClaims("!!!.!!!.!!!")).toBeNull();
    expect(decodeJwtClaims(null)).toBeNull();
  });
});

describe("normalizeCandidate", () => {
  it("maps a WorkBuddy desktop file to an importable candidate", () => {
    const { ok, candidate } = normalizeCandidate(workbuddyFile());
    expect(ok).toBe(true);
    expect(candidate.accessToken).toBe(ACCESS);
    expect(candidate.refreshToken).toBe(REFRESH);
    expect(candidate.tokenType).toBe("Bearer");
    expect(candidate.scope).toBe("openid");
    expect(candidate.expiresAt).toBe(new Date(1_762_419_200_000).toISOString());
    expect(candidate.lastRefreshAt).toBe(new Date(1_760_000_031_000).toISOString());
    expect(candidate.expirySource).toBe("expiresAt");
    expect(candidate.displayName).toBe("nick");
    // The connection identity is the phone number, matching the device-code flow.
    expect(candidate.email).toBe("13800000000");
  });

  it("keeps the grant metadata the executor needs and nothing sensitive", () => {
    const { candidate } = normalizeCandidate(workbuddyFile());
    const psd = candidate.providerSpecificData;
    expect(psd.authMethod).toBe("desktop_file");
    expect(psd.domain).toBe("www.workbuddy.cn");
    expect(psd.uid).toBe("uid-123");
    expect(psd.accountType).toBe("personal");
    expect(psd.accountInfo).toMatchObject({ nickname: "nick", type: "personal", sso: { domain: "corp.example" } });
    expect(psd.jwtClaims).toMatchObject({ sub: "uid-123" });
    // Phone and session state are for redaction only; they must not be persisted.
    expect(JSON.stringify(psd)).not.toContain("13800000000");
  });

  it("falls back to expiresIn measured from the file's last refresh", () => {
    const file = workbuddyFile();
    delete file.auth.expiresAt;
    const { candidate } = normalizeCandidate(file);
    expect(candidate.expirySource).toBe("expiresIn");
    expect(candidate.expiresAt).toBe(new Date(1_760_000_031_000 + 2_419_200 * 1000).toISOString());
  });

  it("falls back to the JWT exp when the file carries no stamp", () => {
    const file = workbuddyFile();
    delete file.auth.expiresAt;
    delete file.auth.expiresIn;
    const { candidate } = normalizeCandidate(file);
    expect(candidate.expirySource).toBe("jwt");
    expect(candidate.expiresAt).toBe(new Date(1_762_419_200 * 1000).toISOString());
  });

  it("carries an elapsed expiry instead of refusing it", () => {
    const file = workbuddyFile();
    file.auth.expiresAt = Date.now() - DAY_MS;
    const { ok, candidate } = normalizeCandidate(file);
    expect(ok).toBe(true);
    expect(candidate.expiredAtImport).toBe(true);
  });

  it("accepts a plain token object without account metadata", () => {
    const { ok, candidate } = normalizeCandidate({ access_token: ACCESS, refresh_token: REFRESH });
    expect(ok).toBe(true);
    expect(candidate.expirySource).toBe("jwt");
    // Claims still name the profile; only the file-level account block is absent.
    expect(candidate.displayName).toBe("nick");
    expect(candidate.email).toBe("13800000000");
  });

  it("refuses a file without a refresh token", () => {
    const file = workbuddyFile();
    delete file.auth.refreshToken;
    expect(normalizeCandidate(file)).toEqual({ ok: false, error: "Missing refreshToken" });
  });

  it("refuses a file without an access token", () => {
    expect(normalizeCandidate({ auth: { refreshToken: REFRESH } })).toEqual({
      ok: false,
      error: "Missing accessToken",
    });
  });

  it("never echoes token input in its error", () => {
    const failure = normalizeCandidate({ auth: { accessToken: "", refreshToken: "x".repeat(40) } });
    expect(failure.ok).toBe(false);
    expect(JSON.stringify(failure)).not.toContain("x".repeat(40));
  });
});

describe("normalizeAccounts", () => {
  it("wraps a single file", () => {
    expect(normalizeAccounts(workbuddyFile())).toHaveLength(1);
  });

  it("unwraps an accounts array that is not a credential file", () => {
    expect(normalizeAccounts({ accounts: [{ accessToken: ACCESS, refreshToken: REFRESH }] })).toHaveLength(1);
  });

  it("passes an array through and rejects primitives", () => {
    expect(normalizeAccounts([{ accessToken: ACCESS }])).toHaveLength(1);
    expect(normalizeAccounts("nope")).toBeNull();
  });
});

describe("collectSecrets / redactMessage", () => {
  it("collects both tokens plus the phone so an error cannot leak them", () => {
    const secrets = collectSecrets(workbuddyFile());
    expect(secrets).toContain(ACCESS);
    expect(secrets).toContain(REFRESH);
    expect(secrets).toContain("13800000000");
  });

  it("strips every secret from a message", () => {
    const secrets = collectSecrets(workbuddyFile());
    const message = redactMessage(`bad token ${ACCESS} for 13800000000`, secrets);
    expect(message).toBe("bad token [REDACTED] for [REDACTED]");
  });

  it("ignores values too short to be a secret", () => {
    expect(collectSecrets({ auth: { accessToken: "a", refreshToken: REFRESH } })).toEqual([REFRESH]);
  });
});
