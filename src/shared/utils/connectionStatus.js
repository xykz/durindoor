import { REAUTH_REQUIRED_COOLDOWN_MS } from "open-sse/config/errorConfig.js";

export function getStatusVariant(isActive, effectiveStatus) {
  if (isActive === false) return "default";
  if (effectiveStatus === "active" || effectiveStatus === "success") return "success";
  if (effectiveStatus === "error" || effectiveStatus === "expired" || effectiveStatus === "unavailable" || effectiveStatus === "reauth_required") return "error";
  return "default";
}

/**
 * A connection pinned to `reauth_required` spent its refresh token and got a
 * dead grant back. `persistReauthRequired` deliberately keeps the row active
 * (and keeps the last access token) so an in-flight request is not yanked, and
 * so a human can see it and reconnect. The pin is the durable signal that the
 * refresh token is dead — do not spend it again.
 *
 * @param {object} connection
 * @returns {boolean}
 */
export function isReauthPinned(connection) {
  return connection?.testStatus === "reauth_required" || connection?.errorCode === "REAUTH";
}

/**
 * Whether a `reauth_required` row may still be routed to at request time.
 * Inactive rows are never routable. A pinned row keeps serving its last live
 * access token for `REAUTH_REQUIRED_COOLDOWN_MS` after it was pinned, then stops
 * being selected — the token is almost certainly expired by then, and repeatedly
 * probing a dead grant only wastes requests. This gate affects selection only;
 * the background refresher skips pinned rows unconditionally.
 *
 * @param {object} connection
 * @param {number} [nowMs]
 * @returns {boolean} true when the row is not pinned, or is pinned but still
 *   inside its grace window; false when a pinned row has aged out.
 */
export function reauthPinnedRowStillRoutable(connection, nowMs = Date.now()) {
  if (!connection) return false;
  if (connection.isActive === false) return false;
  if (!isReauthPinned(connection)) return true;
  const pinnedAt = Date.parse(connection.lastErrorAt || connection.updatedAt || "");
  if (!Number.isFinite(pinnedAt)) return false;
  return nowMs - pinnedAt < REAUTH_REQUIRED_COOLDOWN_MS;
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
