/**
 * GET /api/v1/codebuddy-cn/accounts (also reachable as /v1/codebuddy-cn/accounts
 * via the `/v1/:path*` → `/api/v1/:path*` rewrite in `next.config.mjs`).
 *
 * Exports the CodeBuddy CN sign-ins stored in this gateway, credentials in
 * plaintext, in the versioned shape a CodeBuddy-compatible third-party client
 * imports:
 *
 *   { "version": 1, "accounts": [ { id, label, endpoint, domain, uid,
 *                                   enterpriseId, accessToken, refreshToken,
 *                                   expiresAt, lastRefreshAt } ] }
 *
 * AUTH — this route must authenticate itself. Every path under `/api/v1` is in
 * `PUBLIC_PREFIXES` in `src/dashboardGuard.js:51`, so the middleware hands it
 * straight to the handler without a check. The gate here is deliberately the
 * same credential class the rest of `/api/v1/*` accepts: the machine-bound CLI
 * token, or any active gateway API key (Bearer / x-api-key / x-goog-api-key /
 * `?key=`). Authorization failures are indistinguishable from authentication
 * failures so the route cannot be used to probe for account presence.
 *
 * SECURITY — the response body is equivalent to full account takeover. Hence:
 * `Cache-Control: no-store` (no proxy/disk caching), no wildcard CORS (a browser
 * on another origin cannot read the body; server-side callers are unaffected),
 * and error logs that never include a credential. See
 * `docs/reference/api.md` § "CodeBuddy CN Account Export".
 */

import { getProviderConnections, validateApiKey } from "@/lib/localDb";
// Both auth helpers come from the same module, and this `hasValidCliToken` is
// the timing-safe comparison (`timingSafeEqual`, src/sse/services/auth.js:110)
// rather than the string equality used by the middleware copy in
// src/dashboardGuard.js:22.
import { extractApiKeyCandidates, hasValidCliToken } from "@/sse/services/auth.js";
import {
  CODEBUDDY_CN_PROVIDER_ID,
  buildCodebuddyCnAccountExport,
} from "@/shared/services/codebuddyAccountExport";

// Credentials change under us (refresh rotation); never serve a cached body.
export const dynamic = "force-dynamic";

const RESPONSE_HEADERS = {
  "Content-Type": "application/json",
  // Plaintext credentials must not land in any cache layer.
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
  Pragma: "no-cache",
};

/** Preflight only — no wildcard CORS is advertised for the credentialed body. */
export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: { Allow: "GET, OPTIONS" },
  });
}

/**
 * Machine CLI token, then any configured API key. Order mirrors
 * `canAccessPublicLlmApi` in `src/dashboardGuard.js:201` so an operator CLI
 * call does not have to mint an API key just to export accounts.
 *
 * @param {Request} request
 * @returns {Promise<boolean>}
 */
async function isAuthorized(request) {
  if (await hasValidCliToken(request)) return true;
  for (const candidate of extractApiKeyCandidates(request)) {
    if (await validateApiKey(candidate)) return true;
  }
  return false;
}

export async function GET(request) {
  try {
    if (!(await isAuthorized(request))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: RESPONSE_HEADERS,
      });
    }

    const connections = await getProviderConnections({
      provider: CODEBUDDY_CN_PROVIDER_ID,
      isActive: true,
    });

    return new Response(JSON.stringify(buildCodebuddyCnAccountExport(connections)), {
      status: 200,
      headers: RESPONSE_HEADERS,
    });
  } catch (error) {
    // Log the failure, never the payload: a connection object carries live tokens.
    console.log("Error exporting codebuddy-cn accounts:", error);
    return new Response(JSON.stringify({ error: "Failed to export accounts" }), {
      status: 500,
      headers: RESPONSE_HEADERS,
    });
  }
}