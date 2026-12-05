/**
 * CodeBuddy CN account export — build the plaintext credential payload that a
 * third-party CodeBuddy-compatible client can take over with.
 *
 * This is a pure data transform: it takes connection rows that have ALREADY been
 * decrypted by the DB layer (`src/lib/db/repos/connectionsRepo.js` `rowToConn`
 * decrypts `accessToken`/`refreshToken` before returning) and shapes them into
 * the wire format:
 *
 *   { "version": 1, "accounts": [ { id, label, endpoint, domain, uid,
 *                                   enterpriseId, accessToken, refreshToken,
 *                                   expiresAt, lastRefreshAt } ] }
 *
 * Field provenance matters, because CodeBuddy CN sign-in does not collect an
 * identity: `src/lib/oauth/providers.js` `"codebuddy-cn".mapTokens` returns only
 * `{ accessToken, refreshToken, expiresIn, providerSpecificData: {} }`. So
 * `domain` / `uid` / `enterpriseId` are whatever the operator (or a future
 * accounts-endpoint backfill) put in `providerSpecificData`; absent means `null`.
 * `label` falls back to the connection name the operator gave it (the phone
 * number in the reference payload is exactly such a name).
 *
 * Kept dependency-free on purpose (no DB, no network) so it is unit-testable
 * without any environment setup. The registry import is a static constant read,
 * not a runtime call.
 */

import { createHash } from "node:crypto";
import { PROVIDER_OAUTH } from "open-sse/config/providers.js";

export const CODEBUDDY_CN_PROVIDER_ID = "codebuddy-cn";
export const CODEBUDDY_CN_EXPORT_VERSION = 1;

/** Fallback endpoint — the registry `oauth.baseUrl` is the single source of truth. */
const DEFAULT_ENDPOINT = PROVIDER_OAUTH[CODEBUDDY_CN_PROVIDER_ID]?.baseUrl || "https://copilot.tencent.com";

/**
 * Derive the 16-hex account id the export format uses.
 *
 * The stored connection id is a uuidv4; publishing it would leak the internal
 * row identifier (and the lookup key for every other dashboard route). Hashing
 * keeps the digest stable per connection — the same account exports the same id
 * on every call — while staying opaque. Mirrors the 16-hex convention already
 * used by `src/shared/utils/machineId.js:54` and
 * `open-sse/services/quota/scoring.js:20`.
 *
 * @param {string} connectionId - Stored connection id (uuidv4).
 * @returns {string} 16 lowercase hex characters.
 */
export function deriveAccountId(connectionId) {
  return createHash("sha256").update(String(connectionId)).digest("hex").slice(0, 16);
}

/**
 * Normalize a timestamp to an ISO-8601 string, or `null` when it is absent or
 * unparseable. An unparseable value must not throw the whole export.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
function toIsoOrNull(value) {
  if (!value) return null;
  const ms = new Date(value).getTime();
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

/** Trim a string, returning "" for anything that is not a usable string. */
function cleanString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function nullIfEmpty(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * A connection is exportable when it is a CodeBuddy CN OAuth grant that is not
 * explicitly disabled. `isActive !== false` (rather than a truthy test) matters:
 * rows written before the flag existed carry `undefined` and must still export.
 */
function isExportable(connection) {
  return Boolean(connection) &&
    connection.provider === CODEBUDDY_CN_PROVIDER_ID &&
    connection.authType === "oauth" &&
    connection.isActive !== false;
}

/**
 * Map one connection row to the export account shape.
 *
 * @param {object} connection - Decrypted connection (see `rowToConn`).
 * @returns {object}
 */
function toExportAccount(connection) {
  const specific = connection.providerSpecificData || {};
  return {
    id: deriveAccountId(connection.id),
    label: cleanString(connection.name) || cleanString(connection.email),
    endpoint: cleanString(specific.baseUrl) || DEFAULT_ENDPOINT,
    domain: nullIfEmpty(specific.domain),
    uid: nullIfEmpty(specific.uid),
    enterpriseId: nullIfEmpty(specific.enterpriseId),
    // Already plaintext: rowToConn decrypted the column before this ran. Empty
    // string (not null) keeps the format's declared type stable.
    accessToken: cleanString(connection.accessToken),
    refreshToken: cleanString(connection.refreshToken),
    expiresAt: toIsoOrNull(connection.expiresAt),
    lastRefreshAt: toIsoOrNull(connection.lastRefreshAt),
  };
}

/**
 * Build the export payload.
 *
 * Ordering and dedup are the caller's business: `getProviderConnections` already
 * returns priority order, and the caller filters by provider. Connections with a
 * missing id are skipped (no stable id to publish). An access-token-less account
 * is NOT skipped — a refresh-token-only grant is still usable by the consumer.
 *
 * @param {object[]} connections - Decrypted connection rows.
 * @returns {{ version: number, accounts: object[] }}
 */
export function buildCodebuddyCnAccountExport(connections) {
  const list = Array.isArray(connections) ? connections : [];
  return {
    version: CODEBUDDY_CN_EXPORT_VERSION,
    accounts: list.filter(isExportable).filter((c) => Boolean(c.id)).map(toExportAccount),
  };
}