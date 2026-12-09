import { PROVIDERS, PROVIDER_OAUTH } from "../../config/providers.js";
import { OAUTH_ENDPOINTS, GITHUB_COPILOT } from "../../config/appConstants.js";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { buildKiroOidcEndpoint, KIRO_DEFAULT_REGION } from "../../config/kiroRegions.js";
import { dedupRefresh } from "./dedup.js";
import { buildExternalIdpRefreshParams } from "../../../src/lib/oauth/kiroExternalIdp.js";
import { sanitizeErrorMessage } from "../../utils/error.js";
import { isString, isNumber, isObject } from "../../../src/shared/utils/typeChecks.js";

function safeRefreshError(value) {
  if (isString(value)) return sanitizeErrorMessage(value);
  if (value?.message) return sanitizeErrorMessage(value.message);
  try {
    return sanitizeErrorMessage(JSON.stringify(value));
  } catch {
    return sanitizeErrorMessage(value);
  }
}

let _xaiServiceSingleton = null;
export async function refreshXaiToken(refreshToken, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("xai", refreshToken, async () => {
    try {
      if (!_xaiServiceSingleton) {
        const mod = await import("../../../src/lib/oauth/services/xai.js");
        _xaiServiceSingleton = new mod.XaiService();
      }
      const tokens = await _xaiServiceSingleton.refreshAccessToken(refreshToken, proxyOptions);
      return {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || refreshToken,
        expiresIn: tokens.expires_in,
        idToken: tokens.id_token
      };
    } catch (e) {
      log?.warn?.("TOKEN_REFRESH", `xai refresh failed: ${safeRefreshError(e?.message || e)}`);
      const msg = String(e?.message || "");
      if (msg.includes("invalid_grant") || msg.includes("invalid_request")) {
        return { error: "invalid_grant" };
      }
      return null;
    }
  }, log, proxyOptions);
}

export async function refreshAccessToken(provider, refreshToken, credentials, log, proxyOptions = null) {
  const config = PROVIDERS[provider];

  if (!config || !config.refreshUrl) {
    log?.warn?.("TOKEN_REFRESH", `No refresh URL configured for provider: ${safeRefreshError(provider)}`);
    return null;
  }

  if (!refreshToken) {
    log?.warn?.("TOKEN_REFRESH", `No refresh token available for provider: ${safeRefreshError(provider)}`);
    return null;
  }

  return dedupRefresh(provider, refreshToken, async () => {
    try {
      const response = await proxyAwareFetch(config.refreshUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: config.clientId,
          client_secret: config.clientSecret
        })
      }, proxyOptions);

      if (!response.ok) {
        const errorText = await response.text();
        log?.error?.("TOKEN_REFRESH", `Failed to refresh token for ${safeRefreshError(provider)}`, {
          status: response.status,
          error: safeRefreshError(errorText)
        });
        return null;
      }

      const tokens = await response.json();

      log?.info?.("TOKEN_REFRESH", `Successfully refreshed token for ${provider}`, {
        hasNewAccessToken: !!tokens.access_token,
        hasNewRefreshToken: !!tokens.refresh_token,
        expiresIn: tokens.expires_in
      });

      return {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || refreshToken,
        expiresIn: tokens.expires_in
      };
    } catch (error) {
      log?.error?.("TOKEN_REFRESH", `Error refreshing token for ${safeRefreshError(provider)}`, {
        error: safeRefreshError(error)
      });
      return null;
    }
  }, log, proxyOptions);
}

export async function refreshGitLabDuoToken(refreshToken, credentials = {}, log, proxyOptions = null) {
  if (!refreshToken) return null;
  const baseUrl = String(
    credentials?.providerSpecificData?.baseUrl ||
    process.env.GITLAB_DUO_BASE_URL ||
    process.env.GITLAB_BASE_URL ||
    "https://gitlab.com"
  ).replace(/\/$/, "");
  const clientId =
  credentials?.providerSpecificData?.clientId ||
  process.env.GITLAB_DUO_OAUTH_CLIENT_ID ||
  process.env.GITLAB_OAUTH_CLIENT_ID ||
  PROVIDER_OAUTH["gitlab-duo"]?.clientId ||
  "";
  const clientSecret =
  process.env.GITLAB_DUO_OAUTH_CLIENT_SECRET ||
  process.env.GITLAB_OAUTH_CLIENT_SECRET ||
  PROVIDER_OAUTH["gitlab-duo"]?.clientSecret ||
  "";

  return dedupRefresh(`gitlab-duo:${baseUrl}:${clientId}`, refreshToken, async () => {
    try {
      const params = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId
      });
      if (clientSecret) params.set("client_secret", clientSecret);
      const response = await proxyAwareFetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: params
      }, proxyOptions);
      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        log?.warn?.("TOKEN_REFRESH", `GitLab Duo refresh failed: ${response.status} ${safeRefreshError(errorText)}`);
        if (response.status === 400 || response.status === 401) return { error: "invalid_grant" };
        return null;
      }
      const tokens = await response.json();
      return {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || refreshToken,
        expiresIn: tokens.expires_in,
        providerSpecificData: {
          baseUrl,
          clientId,
          authKind: "oauth"
        }
      };
    } catch (error) {
      log?.warn?.("TOKEN_REFRESH", `GitLab Duo refresh error: ${safeRefreshError(error)}`);
      return null;
    }
  }, log, proxyOptions);
}

export async function refreshClaudeOAuthToken(refreshToken, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("claude", refreshToken, async () => {
    try {
      const response = await proxyAwareFetch(OAUTH_ENDPOINTS.anthropic.token, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json"
        },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: PROVIDERS.claude.clientId
        })
      }, proxyOptions);

      if (!response.ok) {
        const errorText = await response.text();
        log?.error?.("TOKEN_REFRESH", "Failed to refresh Claude OAuth token", {
          status: response.status,
          error: safeRefreshError(errorText)
        });
        return null;
      }

      const tokens = await response.json();
      log?.info?.("TOKEN_REFRESH", "Successfully refreshed Claude OAuth token", { hasNewAccessToken: !!tokens.access_token, expiresIn: tokens.expires_in });
      return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || refreshToken, expiresIn: tokens.expires_in };
    } catch (error) {
      log?.error?.("TOKEN_REFRESH", `Network error refreshing Claude token: ${safeRefreshError(error)}`);
      return null;
    }
  }, log, proxyOptions);
}

export async function refreshGoogleToken(refreshToken, clientId, clientSecret, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh(`google:${clientId}`, refreshToken, async () => {
    try {
      const response = await proxyAwareFetch(OAUTH_ENDPOINTS.google.token, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: clientId,
          client_secret: clientSecret
        })
      }, proxyOptions);

      if (!response.ok) {
        const errorText = await response.text();
        log?.error?.("TOKEN_REFRESH", "Failed to refresh Google token", {
          status: response.status,
          error: safeRefreshError(errorText)
        });
        return null;
      }

      const tokens = await response.json();
      log?.info?.("TOKEN_REFRESH", "Successfully refreshed Google token", { hasNewAccessToken: !!tokens.access_token, expiresIn: tokens.expires_in });
      return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || refreshToken, expiresIn: tokens.expires_in };
    } catch (error) {
      log?.error?.("TOKEN_REFRESH", `Network error refreshing Google token: ${safeRefreshError(error)}`);
      return null;
    }
  }, log, proxyOptions);
}

export async function refreshQwenToken(refreshToken, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("qwen", refreshToken, async () => {
    const endpoint = OAUTH_ENDPOINTS.qwen.token;

    try {
      const response = await proxyAwareFetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: PROVIDERS.qwen.clientId
        })
      }, proxyOptions);

      if (response.status === 200) {
        const tokens = await response.json();

        log?.info?.("TOKEN_REFRESH", "Successfully refreshed Qwen token", {
          hasNewAccessToken: !!tokens.access_token,
          hasNewRefreshToken: !!tokens.refresh_token,
          expiresIn: tokens.expires_in
        });

        return {
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token || refreshToken,
          expiresIn: tokens.expires_in,
          providerSpecificData: tokens.resource_url ?
          { resourceUrl: tokens.resource_url } :
          undefined
        };
      } else {
        const errorText = await response.text().catch(() => "");
        log?.warn?.("TOKEN_REFRESH", `Error with Qwen endpoint`, {
          status: response.status,
          error: safeRefreshError(errorText)
        });
      }
    } catch (error) {
      log?.warn?.("TOKEN_REFRESH", `Network error trying Qwen endpoint`, {
        error: safeRefreshError(error)
      });
    }

    log?.error?.("TOKEN_REFRESH", "Failed to refresh Qwen token");
    return null;
  }, log, proxyOptions);
}

export function classifyOAuthRefreshError(errorText = "", status = 0) {
  let parsed = null;
  try {
    parsed = errorText ? JSON.parse(errorText) : null;
  } catch {
    parsed = null;
  }

  const code = parsed?.error?.code || parsed?.error || parsed?.error_code || "";
  const description = parsed?.error_description || parsed?.message || errorText || "";
  const combined = `${code} ${description}`.toLowerCase();
  const permanent = [
  "refresh_token_expired",
  "refresh_token_reused",
  "refresh_token_invalidated",
  "invalid_grant"].
  some((marker) => combined.includes(marker));

  return { status, code, description, permanent };
}

export async function refreshCodexToken(refreshToken, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("codex", refreshToken, async () => {
    try {
      const response = await proxyAwareFetch(OAUTH_ENDPOINTS.openai.token, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json"
        },
        body: JSON.stringify({
          client_id: PROVIDERS.codex.clientId,
          grant_type: "refresh_token",
          refresh_token: refreshToken
        })
      }, proxyOptions);

      if (!response.ok) {
        const errorText = await response.text();
        const failure = classifyOAuthRefreshError(errorText, response.status);
        if (failure.permanent) {
          log?.error?.("TOKEN_REFRESH", "Codex refresh token already used or invalid. Re-auth required.", {
            status: response.status,
            code: safeRefreshError(failure.code)
          });
          return { error: "unrecoverable_refresh_error", code: failure.code };
        }

        log?.error?.("TOKEN_REFRESH", "Failed to refresh Codex token", {
          status: response.status,
          error: safeRefreshError(errorText),
          code: safeRefreshError(failure.code),
          permanent: failure.permanent
        });
        return null;
      }

      const tokens = await response.json();

      log?.info?.("TOKEN_REFRESH", "Successfully refreshed Codex token", {
        hasNewAccessToken: !!tokens.access_token,
        hasNewRefreshToken: !!tokens.refresh_token,
        hasIdToken: !!tokens.id_token,
        expiresIn: tokens.expires_in
      });

      return {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || refreshToken,
        idToken: tokens.id_token,
        expiresIn: tokens.expires_in
      };
    } catch (error) {
      log?.error?.("TOKEN_REFRESH", `Network error refreshing Codex token: ${safeRefreshError(error)}`);
      return null;
    }
  }, log, proxyOptions);
}

async function resolveKiroProfileArnPatch(providerSpecificData, accessToken, refreshedArn, proxyOptions) {
  if (providerSpecificData?.profileArn) return {};
  let profileArn = refreshedArn?.trim?.() || null;
  if (!profileArn) {
    const { fetchKiroProfileArn } = await import("../../../src/lib/oauth/providers.js");
    const region = providerSpecificData?.region || KIRO_DEFAULT_REGION;
    profileArn = await fetchKiroProfileArn(accessToken, region, proxyOptions);
  }
  return profileArn ? { providerSpecificData: { profileArn } } : {};
}

export async function refreshKiroToken(refreshToken, providerSpecificData, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("kiro", refreshToken, async () => {
    const authMethod = providerSpecificData?.authMethod;
    const clientId = providerSpecificData?.clientId;
    const clientSecret = providerSpecificData?.clientSecret;
    const region = providerSpecificData?.region;

    if (authMethod === "external_idp") {
      let refreshRequest;
      try {
        refreshRequest = buildExternalIdpRefreshParams(refreshToken, providerSpecificData);
      } catch (error) {
        log?.warn?.("TOKEN_REFRESH", `Invalid Kiro external_idp refresh config: ${safeRefreshError(error)}`);
        return null;
      }

      const response = await proxyAwareFetch(refreshRequest.tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        },
        body: refreshRequest.body
      }, proxyOptions);

      if (!response.ok) {
        const errorText = await response.text();
        log?.error?.("TOKEN_REFRESH", "Failed to refresh Kiro external_idp token", {
          status: response.status,
          error: safeRefreshError(errorText)
        });
        return null;
      }

      const tokens = await response.json();

      if (!tokens || !isString(tokens.access_token) || !tokens.access_token) {
        log?.error?.("TOKEN_REFRESH", "Kiro external_idp refresh response missing access_token");
        return null;
      }

      log?.info?.("TOKEN_REFRESH", "Successfully refreshed Kiro external_idp token", {
        hasNewAccessToken: !!tokens.access_token,
        hasNewRefreshToken: !!tokens.refresh_token,
        expiresIn: tokens.expires_in
      });

      return {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || refreshToken,
        expiresIn: tokens.expires_in,
        providerSpecificData: refreshRequest.providerSpecificData
      };
    }

    if (clientId && clientSecret) {
      const isIDC = authMethod === "idc";
      const endpoint = buildKiroOidcEndpoint(isIDC ? region : KIRO_DEFAULT_REGION);

      const response = await proxyAwareFetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json"
        },
        body: JSON.stringify({
          clientId: clientId,
          clientSecret: clientSecret,
          refreshToken: refreshToken,
          grantType: "refresh_token"
        })
      }, proxyOptions);

      if (!response.ok) {
        const errorText = await response.text();
        log?.error?.("TOKEN_REFRESH", "Failed to refresh Kiro AWS token", {
          status: response.status,
          error: safeRefreshError(errorText)
        });
        return null;
      }

      const tokens = await response.json();

      log?.info?.("TOKEN_REFRESH", "Successfully refreshed Kiro AWS token", {
        hasNewAccessToken: !!tokens.accessToken,
        expiresIn: tokens.expiresIn
      });

      return {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken || refreshToken,
        expiresIn: tokens.expiresIn,
        ...(await resolveKiroProfileArnPatch(providerSpecificData, tokens.accessToken, tokens.profileArn, proxyOptions))
      };
    }

    const response = await proxyAwareFetch(PROVIDERS.kiro.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "kiro-cli/1.0.0"
      },
      body: JSON.stringify({
        refreshToken: refreshToken
      })
    }, proxyOptions);

    if (!response.ok) {
      const errorText = await response.text();
      log?.error?.("TOKEN_REFRESH", "Failed to refresh Kiro social token", {
        status: response.status,
        error: safeRefreshError(errorText)
      });
      return null;
    }

    const tokens = await response.json();

    log?.info?.("TOKEN_REFRESH", "Successfully refreshed Kiro social token", {
      hasNewAccessToken: !!tokens.accessToken,
      expiresIn: tokens.expiresIn
    });

    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken || refreshToken,
      expiresIn: tokens.expiresIn,
      ...(await resolveKiroProfileArnPatch(providerSpecificData, tokens.accessToken, tokens.profileArn, proxyOptions))
    };
  }, log, proxyOptions);
}

export async function refreshIflowToken(refreshToken, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("iflow", refreshToken, async () => {
    const basicAuth = btoa(`${PROVIDERS.iflow.clientId}:${PROVIDERS.iflow.clientSecret}`);

    const response = await proxyAwareFetch(OAUTH_ENDPOINTS.iflow.token, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        Authorization: `Basic ${basicAuth}`
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: PROVIDERS.iflow.clientId,
        client_secret: PROVIDERS.iflow.clientSecret
      })
    }, proxyOptions);

    if (!response.ok) {
      const errorText = await response.text();
      log?.error?.("TOKEN_REFRESH", "Failed to refresh iFlow token", {
        status: response.status,
        error: safeRefreshError(errorText)
      });
      return null;
    }

    const tokens = await response.json();

    log?.info?.("TOKEN_REFRESH", "Successfully refreshed iFlow token", {
      hasNewAccessToken: !!tokens.access_token,
      hasNewRefreshToken: !!tokens.refresh_token,
      expiresIn: tokens.expires_in
    });

    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || refreshToken,
      expiresIn: tokens.expires_in
    };
  }, log, proxyOptions);
}

export async function refreshGitHubToken(refreshToken, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("github", refreshToken, async () => {
    const params = {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: PROVIDERS.github.clientId
    };
    if (PROVIDERS.github.clientSecret) {
      params.client_secret = PROVIDERS.github.clientSecret;
    }

    const response = await proxyAwareFetch(OAUTH_ENDPOINTS.github.token, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      },
      body: new URLSearchParams(params)
    }, proxyOptions);

    if (!response.ok) {
      const errorText = await response.text();
      log?.error?.("TOKEN_REFRESH", "Failed to refresh GitHub token", {
        status: response.status,
        error: safeRefreshError(errorText)
      });
      return null;
    }

    const tokens = await response.json();

    log?.info?.("TOKEN_REFRESH", "Successfully refreshed GitHub token", {
      hasNewAccessToken: !!tokens.access_token,
      hasNewRefreshToken: !!tokens.refresh_token,
      expiresIn: tokens.expires_in
    });

    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || refreshToken,
      expiresIn: tokens.expires_in
    };
  }, log, proxyOptions);
}

export async function refreshCopilotToken(githubAccessToken, log, proxyOptions = null) {
  if (!githubAccessToken) return null;
  return dedupRefresh("copilot", githubAccessToken, async () => {
    try {
      const response = await proxyAwareFetch(PROVIDER_OAUTH["github"]?.copilotTokenUrl, {
        headers: {
          "Authorization": `token ${githubAccessToken}`,
          "User-Agent": GITHUB_COPILOT.USER_AGENT,
          "Editor-Version": `vscode/${GITHUB_COPILOT.VSCODE_VERSION}`,
          "Editor-Plugin-Version": `copilot-chat/${GITHUB_COPILOT.COPILOT_CHAT_VERSION}`,
          "Accept": "application/json",
          "x-github-api-version": GITHUB_COPILOT.API_VERSION
        }
      }, proxyOptions);

      if (!response.ok) {
        const errorText = await response.text();
        log?.error?.("TOKEN_REFRESH", "Failed to refresh Copilot token", {
          status: response.status,
          error: safeRefreshError(errorText)
        });
        return null;
      }

      const data = await response.json();

      log?.info?.("TOKEN_REFRESH", "Successfully refreshed Copilot token", {
        hasToken: !!data.token,
        expiresAt: data.expires_at
      });

      return {
        token: data.token,
        expiresAt: data.expires_at
      };
    } catch (error) {
      log?.error?.("TOKEN_REFRESH", "Error refreshing Copilot token", {
        error: safeRefreshError(error)
      });
      return null;
    }
  }, log, proxyOptions);
}
// CodeBuddy (Tencent) CN refresh — POST /v2/plugin/auth/token/refresh with the
// refresh token carried in the X-Refresh-Token header (not a form body), plus
// X-Auth-Refresh-Source: plugin and X-Domain: <endpoint host>. This mirrors
// `refreshSession` in the official @tencent-ai/codebuddy-code CLI: no
// Authorization header, an empty `{}` body, only `data.data` presence checked.
// Success envelope: { code: 0, data: <token> }.
//
// Where this deliberately departs from the official client: it treats a bare
// 401/403 as a dead grant, which is right for a CLI that then tells the user to
// log in again, and wrong for a gateway holding two dozen accounts. A bare 401
// here pins the row to reauth_required, and an account pinned that way is never
// retried. Only a body-level proof classifies as dead (invalid_grant / expired /
// reused / invalidated, or 200 + code 0 + no token); every other answer returns
// `transient_refresh_failure` and holds the account for a bounded backoff
// without touching the row. See open-sse/services/refreshFailureBuffer.js.
const CODEBUDDY_FALLBACK_DOMAIN = "copilot.tencent.com";

// The official client derives X-Domain from the configured endpoint authority
// (`URI.parse(this.endpoint).authority`); do the same from the registry so a
// deployment that retargets baseUrl is not pinned to a stale host.
function codebuddyRefreshDomain(oauth) {
  const baseUrl = oauth?.baseUrl || PROVIDERS["codebuddy-cn"]?.baseUrl;
  if (!baseUrl) return CODEBUDDY_FALLBACK_DOMAIN;
  try {
    const hostname = new URL(baseUrl).hostname;
    return hostname || CODEBUDDY_FALLBACK_DOMAIN;
  } catch {
    return CODEBUDDY_FALLBACK_DOMAIN;
  }
}

// src/shared/services/providerCredentials.js rejects a non-positive,
// fractional, or non-numeric lifetime as a malformed refresh result, so only a
// usable `expiresIn` is forwarded and `expiresAt` is kept as the fallback —
// matching the official `calculateExpiresAt`, which ignores a falsy expiresIn.
function codebuddyExpiresIn(value) {
  if (isNumber(value) && Number.isInteger(value) && value > 0) return value;
  if (isString(value) && /^[1-9]\d{0,9}$/.test(value)) return Number(value);
  return null;
}

function codebuddyExpiresAt(value) {
  if (isNumber(value)) return Number.isFinite(value) && value > 0 ? value : null;
  if (isString(value) && value) {
    const parsed = new Date(value).getTime();
    if (Number.isFinite(parsed) && parsed > 0) return value;
  }
  return null;
}

/**
 * Whether a CodeBuddy answer names the refresh token itself as the thing it
 * refused, as opposed to answering without a token for some other reason.
 *
 * The vendor refuses with HTTP 200, `code: 12153` and
 * `refresh token failed:400 Bad Request: invalid_grant: ...`. Reading that as
 * a bare "200 without a token" is what let a plain refusal get the same
 * treatment as a gateway answering an empty envelope.
 */
function codebuddyRefreshRejected(payload) {
  const code = String(payload?.code ?? "");
  if (code === "12153") return true;
  const words = [payload?.msg, payload?.message, payload?.error, payload?.error_description].
  filter((value) => isString(value)).
  join(" ").
  toLowerCase();
  return words.includes("invalid_grant") || words.includes("refresh token failed");
}

/** CodeBuddy's token lifetime in ms, from whatever the answer carried, else null. */
function codebuddyTokenLifeMs(token) {
  const expiresIn = codebuddyExpiresIn(token?.expiresIn);
  if (expiresIn !== null) return expiresIn * 1000;
  const expiresAt = codebuddyExpiresAt(token?.expiresAt);
  if (!expiresAt) return null;
  const stamp = isString(expiresAt) ? new Date(expiresAt).getTime() : expiresAt;
  return Number.isFinite(stamp) && stamp > Date.now() ? stamp - Date.now() : null;
}

export async function refreshCodebuddyToken(refreshToken, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("codebuddy-cn", refreshToken, async () => {
    try {
      const oauth = PROVIDER_OAUTH["codebuddy-cn"] || {};
      const response = await proxyAwareFetch(oauth.refreshUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": oauth.userAgent,
          "X-Requested-With": "XMLHttpRequest",
          "X-Domain": codebuddyRefreshDomain(oauth),
          "X-Refresh-Token": refreshToken,
          "X-Auth-Refresh-Source": "plugin",
          "X-Product": "SaaS"
        },
        body: "{}"
      }, proxyOptions);

      if (!response.ok) {
        const errorText = await response.text();
        const failure = classifyOAuthRefreshError(errorText, response.status);
        // `failure.permanent` is the ONLY proof a refresh token is dead: the
        // body says invalid_grant / refresh_token_expired / _reused / _invalidated.
        //
        // A bare 401/403 is not proof, even though the official CLI treats it as
        // one — a CLI is a single session on the user's own machine and could
        // ask them to log in again; a gateway holds two dozen accounts, and a
        // connection pinned to reauth_required is never retried. A 401 there can
        // be a gateway still holding the request, a revoked *access* token, or a
        // per-request rejection. Those go to `transient_refresh_failure`, which
        // holds the account for a bounded backoff and leaves the row untouched
        // (open-sse/services/refreshFailureBuffer.js).
        // The vendor puts its own refusal in the body (code 12153 /
        // invalid_grant), so a body that says nothing of the kind is NOT the
        // refresh token's verdict — see `refreshRefused` in
        // magpie-plugins workbuddy (index.mjs:3391). A body that says it, or a
        // non-401 status, keeps the old classification.
        // The 12153 refusal (expired / revoked / already spent) arrives as HTTP
        // 200 in the official envelope, so a non-200 only proves the grant dead
        // when its body names the refresh token. The front door also answers a
        // bare 401 to a perfectly good sign-in on some paths, and
        // `WWW-Authenticate: invalid_token` there names the ACCESS token, not
        // this one (`invalidToken` / `refreshRefused`, magpie-plugins
        // workbuddy, index.mjs:3391).
        if (failure.permanent) {
          const named = codebuddyRefreshRejected({ msg: errorText });
          if (named) {
            log?.error?.("TOKEN_REFRESH", "CodeBuddy refresh token rejected. Re-auth required.", {
              status: response.status,
              code: safeRefreshError(failure.code)
            });
            return { error: "unrecoverable_refresh_error", code: failure.code };
          }
          log?.error?.("TOKEN_REFRESH", "CodeBuddy refresh refused without naming the refresh token; holding the account", {
            status: response.status,
            code: safeRefreshError(failure.code),
            accessTokenRefused: /invalid_token/i.test(response.headers?.get?.("www-authenticate") ?? "")
          });
        }

        log?.error?.("TOKEN_REFRESH", "Failed to refresh CodeBuddy token", {
          status: response.status,
          error: safeRefreshError(errorText),
          code: safeRefreshError(failure.code)
        });
        return { error: "transient_refresh_failure", code: failure.code, status: response.status };
      }

      const payload = await response.json();
      // The official envelope is { code: 0, data: <token> }, but some gateways
      // answer with the token object at top level and/or without `code`. Only a
      // non-empty accessToken is required (official `hasUsableAuthToken`).
      const envelope = payload?.data;
      const token = envelope !== null && isObject(envelope) && !Array.isArray(envelope) ? envelope : payload;
      const accessToken = isString(token?.accessToken) ? token.accessToken.trim() : "";
      if (!accessToken) {
        // An answer without a token is proof only when it SAYS the refresh
        // token is gone (code 12153 / "refresh token failed" / invalid_grant).
        // A gateway or a proxy in front of the vendor can also answer 200 with
        // an empty envelope ({} / {code: 0}), and condemning the grant on that
        // costs the account its reauth bench for 30 minutes plus operator
        // attention, for a refusal that named nothing at all.
        if (!codebuddyRefreshRejected(payload)) {
          log?.error?.("TOKEN_REFRESH", "CodeBuddy token refresh returned no access token; holding the account", {
            code: payload?.code,
            msg: safeRefreshError(payload?.msg)
          });
          return { error: "transient_refresh_failure", code: payload?.code ?? "", status: 200 };
        }
        log?.error?.("TOKEN_REFRESH", "CodeBuddy refresh token refused by the provider. Re-auth required.", {
          code: payload?.code,
          msg: safeRefreshError(payload?.msg)
        });
        return { error: "unrecoverable_refresh_error", code: payload?.code ?? "" };
      }

      const replacementRefreshToken = isString(token?.refreshToken) ? token.refreshToken.trim() : "";
      const result = {
        accessToken,
        refreshToken: replacementRefreshToken || refreshToken
      };
      // Stamp the refresh time so age-based renewal (oauth.maxRefreshAgeMs) can
      // tell when this grant was last rotated. The main chat path
      // (refreshAndUpdateCredentials) persists only the fields the result
      // carries and never recomputes lastRefreshAt, so without this every
      // request would re-refresh a still-valid ~28-day token.
      result.lastRefreshAt = new Date().toISOString();
      const expiresIn = codebuddyExpiresIn(token?.expiresIn);
      const expiresAt = expiresIn === null ? codebuddyExpiresAt(token?.expiresAt) : null;
      if (expiresIn !== null) result.expiresIn = expiresIn;
      else if (expiresAt !== null) result.expiresAt = expiresAt;
      // `tokenLifeMs` and `refreshExpiresIn` are what the daily renewal policy
      // needs to answer "is this token long enough that renewing it now buys
      // another day?" (magpie's `lifeOf(a) >= 2 * AHEAD_MS`). They are dropped
      // by the commit path when the provider does not declare them, so they
      // never reach the stored row.
      const tokenLifeMs = codebuddyTokenLifeMs(token);
      if (tokenLifeMs !== null) result.tokenLifeMs = tokenLifeMs;
      const refreshExpiresIn = codebuddyExpiresIn(token?.refreshExpiresIn);
      if (refreshExpiresIn !== null) result.refreshExpiresIn = refreshExpiresIn;

      log?.info?.("TOKEN_REFRESH", "Successfully refreshed CodeBuddy token", {
        hasNewAccessToken: true,
        hasNewRefreshToken: !!replacementRefreshToken,
        expiresIn: result.expiresIn,
        expiresAt: result.expiresAt
      });

      return result;
    } catch (error) {
      log?.error?.("TOKEN_REFRESH", `Network error refreshing CodeBuddy token: ${safeRefreshError(error)}`);
      return null;
    }
  }, log, proxyOptions);
}
