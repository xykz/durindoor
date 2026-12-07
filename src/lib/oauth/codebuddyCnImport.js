/**
 * CodeBuddy CN account import from a WorkBuddy desktop credential blob.
 *
 * WorkBuddy (the desktop client CodeBuddy CN ships with) keeps its signed-in
 * accounts in a local `workbuddy-desktop.info` file:
 *
 *   {
 *     "account":  { uid, nickname, uin, type, phoneNumber, sso: { domain }, ... },
 *     "auth":     { accessToken, refreshToken, tokenType, expiresIn, lastRefreshTime,
 *                   expiresAt, refreshExpiresAt, domain, sessionState, scope },
 *     "accounts":    [ <account>, ... ],
 *     "allAccounts": [ <account>, ... ]
 *   }
 *
 * The file carries ONE live token pair (`auth`) plus the account metadata of
 * whoever the desktop client last signed in as. Multiple distinct accounts in
 * one file cannot be told apart by tokens — `accounts` / `allAccounts` only
 * repeat the same profile — so importing the file always yields one candidate.
 *
 * Everything here is pure: no DB, no network. In particular NOTHING in this
 * module calls the vendor. An imported grant is saved as-is and is only ever
 * exercised later by a real chat request, which is the behaviour that keeps an
 * import from burning a single-use refresh token on a validation probe.
 *
 * Token and phone values never leave this module except as the fields the
 * database stores, and they are never put into an error message.
 */

import { isNumber, isObject, isString } from "../../../src/shared/utils/typeChecks.js";

/** Fields of a WorkBuddy account object worth keeping. Everything else is client state. */
const ACCOUNT_FIELDS = ["uid", "nickname", "uin", "type", "sso"];

const PII_KEYS = ["phoneNumber", "wechatOpenId", "sessionState"];

/** JWT claim values that identify the grant, not the profile. */
const CLAIM_FIELDS = ["iss", "aud", "sub"];

function trimString(value) {
  return isString(value) ? value.trim() : "";
}

/** Decode a JWT payload without verifying anything. Returns null for opaque tokens. */
export function decodeJwtClaims(token) {
  if (!isString(token)) return null;
  const segments = token.split(".");
  if (segments.length < 2) return null;
  try {
    const payload = Buffer.from(segments[1], "base64url").toString("utf8");
    const claims = JSON.parse(payload);
    return isObject(claims) && !Array.isArray(claims) ? claims : null;
  } catch {
    return null;
  }
}

/**
 * Epoch milliseconds from a value that may be seconds (JWT claims) or
 * milliseconds (WorkBuddy's own stamps). Anything below 1e12 is seconds.
 */
function epochMs(value) {
  if (!isNumber(value) || value <= 0) return null;
  return value < 1e12 ? value * 1000 : value;
}

function isoOf(ms) {
  return ms ? new Date(ms).toISOString() : null;
}

/**
 * Resolve the access-token expiry.
 *
 * Order of preference: the file's own epoch millisecond stamp, then `expiresIn`
 * counted from the file's last refresh, then the JWT `exp`. `expiresIn` is
 * measured from `lastRefreshTime` rather than from "now" — the file may be days
 * old on disk, and treating a stale `expiresIn` as fresh would hand the
 * scheduler a token that expired long ago.
 */
function resolveExpiry(auth, claims) {
  const fromStamp = epochMs(auth?.expiresAt);
  if (fromStamp) return isoOf(fromStamp);

  // `expiresIn` is in SECONDS here, unlike every other numeric field on the
  // object (which are epoch milliseconds). It is measured from lastRefreshTime,
  // not from "now": the file may sit on disk for days, and a stale file whose
  // remaining time is read as fresh would hand the scheduler a dead token.
  const lastRefresh = epochMs(auth?.lastRefreshTime);
  const seconds = isNumber(auth?.expiresIn) && auth.expiresIn > 0 ? auth.expiresIn : null;
  if (seconds && lastRefresh) return isoOf(lastRefresh + seconds * 1000);

  const jwtExp = epochMs(claims?.exp);
  if (jwtExp) return isoOf(jwtExp);
  return null;
}

/** The moment the grant was last rotated, used by the daily age renewal. */
function resolveLastRefreshAt(auth, claims) {
  const stamp = epochMs(auth?.lastRefreshTime);
  if (stamp) return isoOf(stamp);
  const issued = epochMs(claims?.iat);
  return issued ? isoOf(issued) : null;
}

function pickAccountFile(body) {
  if (!isObject(body) || Array.isArray(body)) return null;
  return body;
}

/**
 * Turn one WorkBuddy file (or one plain `{ accessToken, refreshToken }` object)
 * into a normalised import candidate.
 *
 * @returns {{ ok: true, candidate: object } | { ok: false, error: string }}
 */
export function normalizeCandidate(raw) {
  if (!isObject(raw) || Array.isArray(raw)) {
    return { ok: false, error: "Item is not an object" };
  }

  const auth = isObject(raw.auth) ? raw.auth : raw;
  const account = pickAccountFile(raw.account);
  const accessToken = trimString(auth.accessToken ?? auth.access_token);
  const refreshToken = trimString(auth.refreshToken ?? auth.refresh_token);

  if (!accessToken) return { ok: false, error: "Missing accessToken" };
  if (!refreshToken) return { ok: false, error: "Missing refreshToken" };

  const claims = decodeJwtClaims(accessToken);
  const nowMs = Date.now();
  const expiresAt = resolveExpiry(auth, claims);
  const lastRefreshAt = resolveLastRefreshAt(auth, claims);

  // A timestamp in the past is not an error: it is exactly what an account that
  // idled on disk looks like, and importing it lets the first request renew the
  // grant instead of refusing the file.
  const expiredAtImport = expiresAt ? Date.parse(expiresAt) <= nowMs : false;

  const domain = trimString(auth.domain) || trimString(account?.sso?.domain);
  const uid = trimString(account?.uid) || trimString(claims?.sub);
  const nickname = trimString(account?.nickname) || trimString(claims?.nickname);
  // The phone is stored as the connection identity, not as a display name.
  const phone = trimString(account?.phoneNumber) || trimString(claims?.preferred_username);

  const accountInfo = {};
  for (const key of ACCOUNT_FIELDS) {
    const value = account?.[key];
    if (key === "sso") {
      const ssoDomain = trimString(value?.domain);
      if (ssoDomain) accountInfo.sso = { domain: ssoDomain };
      continue;
    }
    const text = trimString(value);
    if (text) accountInfo[key] = text;
  }

  const jwtClaims = {};
  for (const key of CLAIM_FIELDS) {
    const value = claims?.[key];
    if (isString(value) && value) jwtClaims[key] = value;
  }

  const accountType = trimString(account?.type) || (account?.isCurrentOneIdEnterprise ? "enterprise" : "");
  const expirySource = isNumber(auth?.expiresAt) ? "expiresAt" : isNumber(auth?.expiresIn) ? "expiresIn" : "jwt";

  const providerSpecificData = {
    authMethod: "desktop_file",
    ...(domain ? { domain } : null),
    ...(uid ? { uid } : null),
    ...(accountType ? { accountType } : null),
    ...(Object.keys(accountInfo).length ? { accountInfo } : null),
    ...(Object.keys(jwtClaims).length ? { jwtClaims } : null)
  };

  return {
    ok: true,
    candidate: {
      accessToken,
      refreshToken,
      tokenType: trimString(auth.tokenType) || "Bearer",
      scope: trimString(auth.scope) || null,
      expiresAt,
      lastRefreshAt,
      displayName: nickname || null,
      email: phone || uid || null,
      providerSpecificData,
      expiredAtImport,
      expirySource
    }
  };
}

/** Accept a bare file, `{ accounts: [...] }`, or an array of files. */
export function normalizeAccounts(body) {
  if (Array.isArray(body)) return body;
  if (!isObject(body)) return null;
  if (Array.isArray(body.accounts) && !isObject(body.auth)) return body.accounts;
  return [body];
}

/**
 * Collect every string that must never appear in an error message: both tokens,
 * plus the phone / session id the file carries. Redaction is by substring, so a
 * short or empty value is skipped rather than blanking the message.
 */
export function collectSecrets(raw) {
  const auth = isObject(raw?.auth) ? raw.auth : raw;
  const account = isObject(raw?.account) ? raw.account : null;
  const secrets = [
    auth?.accessToken ?? auth?.access_token,
    auth?.refreshToken ?? auth?.refresh_token,
    auth?.sessionState,
    account?.phoneNumber,
    account?.wechatOpenId,
    account?.uid,
    ...PII_KEYS.map((key) => auth?.[key])
  ];
  return secrets.filter((value) => isString(value) && value.length >= 6);
}

/** Strip every secret out of a message before it is returned or logged. */
export function redactMessage(message, secrets) {
  let text = isString(message) ? message : "Unknown error";
  for (const secret of secrets) {
    if (isString(secret) && secret) text = text.replaceAll(secret, "[REDACTED]");
  }
  return text;
}
