// Bounded, per-connection exponential backoff for refresh failures that are
// NOT proof of death.
//
// Why this exists
// ---------------
// Before this module a refresh call had exactly two outcomes:
//
//   unrecoverable_refresh_error  -> pin the row `reauth_required` (durable)
//   anything else (null/5xx/net) -> pretend nothing happened, retry on the
//                                   very next tick or request
//
// The first branch condemns an account on a transient upstream blip (a 502, a
// timeout, a proxy hiccup) — a false sign-out the user has to "fix" by clicking
// Reconnect on an account that was never dead. The second branch hides a
// genuinely dead grant, because a dead grant almost always reports as a plain
// 401 (see the "A dead token is not a transient one" note in tokenRefresh.js):
// a generic 401 proves the response envelope, not the credential. With no
// state in between, "dead but unproven" and "alive but throttled" got the same
// treatment, and which one it got depended on which path happened to look.
//
// This is the missing middle state, in the shape magpie-plugins' workbuddy
// package uses (`aheadHeld` in packages/workbuddy/index.mjs): the account stays
// exactly as it was, the failure is counted, and the next attempt is delayed
// by an exponentially growing window — 1 minute, doubling, capped at 30
// minutes. A success clears the counter. Nothing here ever writes to the DB:
// the buffer is process-local and the durable state is untouched.
//
// Providers that opt in with `oauth.refreshFailureBackoff: true` consult this
// buffer before spending a single-use refresh token. Others are unaffected.

/**
 * First wait after a refresh failure.
 * @type {number}
 */
export const REFRESH_FAILURE_RETRY_MS = 60 * 1000;
/**
 * Upper bound for the doubled wait (30 minutes).
 * @type {number}
 */
export const REFRESH_FAILURE_RETRY_MAX_MS = 30 * 60 * 1000;
const MAX_TRACKED_CONNECTIONS = 256;

// connectionId -> { n, until, nextAt }
const held = new Map();

function prune(nowMs) {
  for (const [id, entry] of held) {
    // An entry nobody consulted for a whole max window is stale bookkeeping, not
    // a live backoff; drop it so a long-lived process cannot grow the map.
    if (entry?.nextAt && nowMs - entry.nextAt > REFRESH_FAILURE_RETRY_MAX_MS) held.delete(id);
  }
  while (held.size >= MAX_TRACKED_CONNECTIONS) {
    const oldestKey = held.keys().next().value;
    if (oldestKey === undefined) break;
    held.delete(oldestKey);
  }
}

/**
 * Record a refresh failure that is not proof of death and return the wait that
 * applies from now. The wait doubles for each consecutive failure, capped at
 * {@link REFRESH_FAILURE_RETRY_MAX_MS}.
 *
 * @param {string} connectionId
 * @param {number} [nowMs]
 * @returns {{ failures: number, retryInMs: number }}
 */
export function noteRefreshFailure(connectionId, nowMs = Date.now()) {
  if (!connectionId) return { failures: 0, retryInMs: 0 };
  prune(nowMs);
  const previous = held.get(connectionId);
  const n = Number(previous?.n || 0) + 1;
  const retryInMs = Math.min(REFRESH_FAILURE_RETRY_MS * 2 ** (n - 1), REFRESH_FAILURE_RETRY_MAX_MS);
  held.set(connectionId, { n, until: nowMs + retryInMs, nextAt: nowMs });
  return { failures: n, retryInMs };
}

/**
 * Whether a previous failure still holds this connection back.
 *
 * @param {string} connectionId
 * @param {number} [nowMs]
 * @returns {boolean}
 */
export function isRefreshFailureHeld(connectionId, nowMs = Date.now()) {
  if (!connectionId) return false;
  const entry = held.get(connectionId);
  return !!entry && entry.until > nowMs;
}

/**
 * Consecutive-failure count currently recorded, 0 when there is none.
 *
 * @param {string} connectionId
 * @returns {number}
 */
export function getRefreshFailureCount(connectionId) {
  return Number(held.get(connectionId)?.n || 0);
}

/**
 * Clear the backoff for a connection (a refresh succeeded, or the account was
 * re-authenticated by hand).
 *
 * @param {string} connectionId
 * @returns {boolean} true when an entry was removed
 */
export function clearRefreshFailure(connectionId) {
  if (!connectionId) return false;
  return held.delete(connectionId);
}

/** @returns {Array<[string, object]>} snapshot for tests / diagnostics */
export function __getRefreshFailureBufferSnapshotForTesting() {
  return [...held.entries()].map(([id, entry]) => [id, { ...entry }]);
}

export function __clearRefreshFailureBufferForTesting() {
  held.clear();
}
