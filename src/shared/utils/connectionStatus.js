import { REAUTH_REQUIRED_COOLDOWN_MS } from "open-sse/config/errorConfig.js";

/**
 * Whether a row is parked in the durable `reauth_required` state — the only
 * state in which ONLY a fresh OAuth login revives it
 * (`persistReauthRequired` in `src/shared/services/providerCredentials.js`).
 *
 * The pin is a pair of columns, so a half-written row counts too: the generic
 * 401 path rewrites `errorCode` with the numeric status, which is why the
 * cooldown logic in `markAccountUnavailable` keys on `testStatus` alone.
 *
 * @param {object|null} connection
 * @returns {boolean}
 */
export function isReauthPinned(connection) {
  return connection?.testStatus === "reauth_required" || connection?.errorCode === "REAUTH";
}

/**
 * Whether a pinned row may still be routed to.
 *
 * Selection already drops every account with `isActive === false`, so the only
 * way a dead grant kept being chosen was that the row stayed active, kept its
 * old (still valid) access token, and therefore answered requests normally
 * until that token ran out — at which point the account "signed itself out"
 * with no warning. The pin can never lift on its own, so the grant is gone
 * either way; what this decides is whether the gateway keeps handing traffic to
 * an account that will only fail later, or stops at the moment the issuer said
 * the refresh token was dead.
 *
 * The one exception is the row's own 30-minute cry for help: for that window
 * after the pin was written it still answers requests, which is how a live
 * traffic path discovers the failure and benches the account through
 * `markAccountUnavailable` instead of the account vanishing from the pool
 * mid-flight.
 *
 * @param {object|null} connection
 * @param {number} [nowMs]
 * @returns {boolean} true when requests may still be routed to a pinned row.
 */
export function reauthPinnedRowStillRoutable(connection, nowMs = Date.now()) {
  if (!isReauthPinned(connection)) return true;
  if (connection?.isActive === false) return false;
  const pinnedAtMs = Date.parse(connection?.lastErrorAt || connection?.updatedAt || "");
  if (!Number.isFinite(pinnedAtMs)) return false;
  return nowMs - pinnedAtMs < REAUTH_REQUIRED_COOLDOWN_MS;
}

export function getStatusVariant(isActive, effectiveStatus) {
  if (isActive === false) return "default";
  if (effectiveStatus === "active" || effectiveStatus === "success") return "success";
  if (effectiveStatus === "error" || effectiveStatus === "expired" || effectiveStatus === "unavailable" || effectiveStatus === "reauth_required") return "error";
  return "default";
}

/**
 * Return renderer-ready error metadata without confusing stale error history
 * with the dedicated automatic-disable event.
 */
export function getConnectionErrorDisplay(connection) {
  if (connection?.isActive !== false) {
    return connection?.lastError ? { reason: connection.lastError, time: null } : null;
  }

  if (!connection?.autoDisabledReason || !connection?.autoDisabledAt) return null;
  const disabledAt = new Date(connection.autoDisabledAt);
  if (Number.isNaN(disabledAt.getTime())) return null;
  return { reason: connection.autoDisabledReason, time: disabledAt.toLocaleString() };
}

/** Replace local connection rows with authoritative API response rows. */
export function replaceUpdatedConnections(connections, updatedConnections) {
  const updatedById = new Map(updatedConnections.map((connection) => [connection.id, connection]));
  return connections.map((connection) => updatedById.get(connection.id) || connection);
}

/**
 * Keep only connections eligible for pickers (combo targets, etc.).
 * A connection is hidden only when explicitly disabled (`isActive === false`);
 * legacy rows without the flag and no-auth connections stay visible.
 */
export function filterActiveConnections(connections) {
  if (!Array.isArray(connections)) return [];
  return connections.filter((connection) => connection?.isActive !== false);
}
