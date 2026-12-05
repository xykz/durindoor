/**
 * Anti-sign-out renewal for CodeBuddy CN.
 *
 * CodeBuddy's access token lives ~28 days but its refresh token only ~30, so an
 * idle account can lose the grant before the ~5-minute expiry lead ever fires.
 * The registry declares `oauth.maxRefreshAgeMs` (a day) + `oauth.trackRefreshAt`
 * so `shouldRefreshCredentials()` rotates the grant once `lastRefreshAt` is a
 * day old — mirroring WorkBuddy's own client, which renews each time it starts,
 * and in doing so mints a fresh 30-day refresh-token window (opencode-workbuddy
 * plugins#1598).
 *
 * These assertions run the real `shouldRefreshCredentials` against the real
 * registry entry (no mocks), so they fail if the two registry fields are ever
 * dropped or mis-typed.
 */

import { describe, it, expect } from "vitest";
import { shouldRefreshCredentials } from "../../open-sse/services/oauthCredentialManager.js";
import { PROVIDER_OAUTH } from "../../open-sse/config/providers.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

// A mid-life CodeBuddy grant: ~26 of its 28 access-token days remain. Expiry is
// deliberately far away so the ~5-minute lead can never be what triggers a
// refresh — only the age check can.
function grant(overrides = {}) {
  return {
    accessToken: "cbcn-access",
    refreshToken: "cbcn-refresh",
    expiresAt: new Date(NOW + 26 * DAY).toISOString(),
    ...overrides
  };
}

describe("codebuddy-cn anti-sign-out renewal (oauth.maxRefreshAgeMs)", () => {
  it("declares the age-based renewal policy in the registry", () => {
    const oauth = PROVIDER_OAUTH["codebuddy-cn"] || {};
    expect(oauth.maxRefreshAgeMs).toBe(DAY);
    expect(oauth.trackRefreshAt).toBe(true);
    // No refreshLeadMs: that would drive the 5-minute background scheduler, not
    // the on-request age check, and would be a different (wrong) behaviour.
    expect(oauth.refreshLeadMs).toBeUndefined();
  });

  it("renews once the grant is a day old, even with 26 days of access left", () => {
    expect(
      shouldRefreshCredentials("codebuddy-cn", grant({ lastRefreshAt: new Date(NOW - 25 * 3600 * 1000).toISOString() }))
    ).toBe(true);
  });

  it("does not renew a grant refreshed an hour ago that still has weeks left", () => {
    expect(
      shouldRefreshCredentials("codebuddy-cn", grant({ lastRefreshAt: new Date(NOW - 3600 * 1000).toISOString() }))
    ).toBe(false);
  });

  it("treats a legacy row with no lastRefreshAt as stale (renews and back-fills on first use)", () => {
    expect(shouldRefreshCredentials("codebuddy-cn", grant())).toBe(true);
  });

  it("still renews on the plain expiry lead (no regression)", () => {
    expect(
      shouldRefreshCredentials(
        "codebuddy-cn",
        grant({
          lastRefreshAt: new Date(NOW - 1000).toISOString(),
          expiresAt: new Date(NOW + 60 * 1000).toISOString()
        })
      )
    ).toBe(true);
  });

  it("leaves an opted-out provider (no maxRefreshAgeMs) unaffected by age", () => {
    // A provider without the field only refreshes near expiry; the codebuddy
    // policy must not leak into others.
    const other = "iflow";
    if (PROVIDER_OAUTH[other]?.maxRefreshAgeMs) return; // skip if it ever opts in
    expect(
      shouldRefreshCredentials(other, {
        accessToken: "x",
        refreshToken: "y",
        expiresAt: new Date(NOW + 26 * DAY).toISOString(),
        lastRefreshAt: new Date(NOW - 25 * 3600 * 1000).toISOString()
      })
    ).toBe(false);
  });
});
