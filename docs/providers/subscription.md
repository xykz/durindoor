# Provider Connections

Provider connections are the credentials DurinDoor uses to call upstream AI services. A provider can have one connection or many connections. Multiple connections allow account fallback, quota rotation, and separation between personal, team, and project credentials.

## Provider Types

| Type | Examples | Credential shape | Typical use |
| --- | --- | --- | --- |
| OAuth provider | Claude, Codex, Gemini CLI, GitHub, Qwen, iFlow, Kiro, Cursor, Antigravity | Access token plus refresh metadata | Subscription or account-backed providers that require browser login. |
| API key provider | OpenAI, Anthropic, OpenRouter, Mistral, Groq, Together, DeepSeek, GLM, MiniMax, Cohere | Secret key, token, or provider-specific fields | Standard paid or free API services. |
| Web cookie provider | Browser-session services | Session cookie or browser token | Providers that do not expose a normal API key flow. |
| No-auth provider | Local endpoints and selected local tools | No shared secret | Local services that are already protected by host access. |
| Media provider | TTS, STT, embeddings, image, search, fetch providers | Provider-specific | Non-chat API families. |

The dashboard groups providers by category, but all successful connections become usable by the routing layer when the selected endpoint and model support the request type.

Some registry providers are marked hidden because the generic connection form does not collect enough provider-specific data for them yet. Hidden providers do not appear in the legacy `Dashboard -> Providers -> Add New Provider` selector and the legacy `/api/providers` creation route rejects direct connection attempts for them. Existing visible providers and custom compatible provider nodes continue to use the same connection flow.

Dedicated local and router provider IDs such as `lm-studio`, `vllm`, `llama-cpp`, `docker-model-runner`, and `9router` are documented in [Local, Self-Hosted, and Router Providers](./local-router-providers.md). These providers use OpenAI-compatible local defaults and can override the base URL per saved connection.
## Add an OAuth Connection

1. Open `Dashboard -> Providers`.
2. Select a provider that supports OAuth.
3. Click `Connect` or the provider-specific action.
4. Complete the browser, device-code, or callback flow.
5. Return to the dashboard and run a connection test if available.

DurinDoor stores refresh metadata so it can renew tokens when the upstream provider supports refresh. Some providers limit refresh token lifetime or revoke sessions when account security changes. Reconnect the provider if refresh fails.

### Import CodeBuddy CN from a WorkBuddy credential file

The WorkBuddy desktop client keeps its signed-in CodeBuddy CN account in a local
`workbuddy-desktop.info` file. `Dashboard -> Providers -> CodeBuddy CN ->
Import file` accepts that file directly, either uploaded or pasted.

The file holds exactly one token pair (`auth`), so one file yields one
connection. `accounts` / `allAccounts` only repeat the same profile and are not
read as extra logins.

The import is deliberately **offline**: the grant is stored as-is and is never
validated against the provider. A validation probe would spend the single-use
refresh token of a credential that may never be used, and the vendor revokes the
whole grant family when it sees unexpected refresh traffic. The first real chat
request is the only thing that exercises an imported token, and a token that
expired while the file sat on disk renews at that moment instead of being
refused at import time.

Stored fields: both tokens (encrypted at rest), `expiresAt`, `lastRefreshAt`,
`tokenType`, `scope`, the phone number as the connection identity, and the
profile in `providerSpecificData` (`authMethod: "desktop_file"`, `domain`,
`uid`, `accountType`, `accountInfo`, `jwtClaims`). Tokens, phone numbers, and
session ids are redacted from every import error. Re-importing the same account
updates the existing connection rather than creating a duplicate.

## Add an API Key Connection

1. Open `Dashboard -> Providers`.
2. Select the provider.
3. Choose `Add API Key` or `Add Connection`.
4. Paste the provider credential.
5. Add optional labels, proxy settings, or model restrictions.
6. Save and test.

Use provider labels when you keep multiple accounts for the same provider. Labels make usage logs and fallback behavior easier to audit.

Provider validation and connection tests have bounded deadlines. Validation
probes stop after 10 seconds, while API-key and OAuth connection tests stop
after 15 seconds, rather than leaving the dashboard waiting indefinitely when
an upstream accepts a connection but never responds. Custom provider URLs
remain subject to the outbound SSRF guard.

## Connection Health

A connection can be active, unavailable, locked for a model, expired, or missing required fields. DurinDoor may mark a connection unavailable after upstream errors such as authentication failure, quota exhaustion, rate limits, or provider-specific refusal.

| Field | Meaning |
| --- | --- |
| Last error | Most recent upstream error associated with the connection. |
| Lock until | Temporary cooldown timestamp for a provider or model. |
| Refresh status | Whether token refresh succeeded, failed, or needs reconnect. |
| Model lock | A model-specific cooldown when only one model fails. |
| Usage | Tokens, requests, cost estimates, and reset information where supported. |

## Account Fallback

When a provider has multiple active connections, DurinDoor can choose another account if the current one fails. This is separate from combo fallback. Account fallback stays inside the same provider and model; combo fallback moves to another model in the configured chain.

```text
Client asks for openai/gpt-4.1
Connection A returns rate limited
DurinDoor tries Connection B for the same provider and model
If all OpenAI connections fail, combo fallback may try the next model
```

## Token Refresh Policy

Most OAuth providers refresh on a short lead before the access token expires (the default is 5 minutes, raised to 30 minutes by the background scheduler). Two `oauth` registry fields change that per provider:

- `refreshLeadMs` — how far ahead of access-token expiry the background scheduler refreshes.
- `maxRefreshAgeMs` — force a refresh once `lastRefreshAt` is older than this, regardless of how much access-token life remains. This is the "renew on use" knob: a provider that mints a new refresh token on every renewal can reset a bounded refresh-token lifetime by rotating at least once per window. `trackRefreshAt: true` keeps `lastRefreshAt` written after each refresh so the check is meaningful. The knob also only fires for a credential whose access token lives at least **twice** `maxRefreshAgeMs` (`ageRenewalApplies`, read from the JWT `exp - iat`); a shorter-lived token gets nothing back from a daily rotation and pays a single-use refresh token for it. A token the gateway cannot read (opaque, no claims) keeps the unconditional behaviour so opaque-issuer providers are not silently switched off.
- `refreshFailureBackoff` — see [Unproven refresh failures](#unproven-refresh-failures).

### CodeBuddy CN anti-sign-out renewal

`codebuddy-cn` declares `maxRefreshAgeMs: 24h` and `trackRefreshAt: true` (no `refreshLeadMs`). CodeBuddy's access token lives ~28 days but its refresh token only ~30, so an idle account can lose the grant before the ~5-minute expiry lead ever fires. WorkBuddy's own client renews each time it starts, and each renewal mints a fresh 30-day refresh-token window; the age-based policy mirrors that by rotating the grant once it is a day old on its next use. A legacy connection with no `lastRefreshAt` counts as stale, so its first use renews it and back-fills the stamp.

The stamp is written by whoever commits the renewal, not by a single refresher: `refreshAndUpdateCredentials` fills `lastRefreshAt` in when the result carries a new token and the refresher left it out (`providerKeepsSignInOnDailyRenewal` marks the providers where the clock matters). Letting one refresher stamp it was not enough — the background scheduler persisted through a path that never stamped it, so a row renewed only by the tick read as "never renewed" and the next tick spent a second single-use refresh token before the first day was out. See `open-sse/services/tokenRefresh/providers.js` (`refreshCodebuddyToken`), `open-sse/services/oauthCredentialManager.js` (`shouldRefreshCredentials`), and the registry entry `open-sse/providers/registry/codebuddy-cn.js`, plus [Unproven refresh failures](#unproven-refresh-failures) for what happens when a renewal fails.

The daily renewal is evaluated in **two places**, not one:

- On the request path, by `refreshAndUpdateCredentials` (`src/shared/services/providerCredentials.js`).
- In the background scheduler, because `selectConnectionsNeedingRefresh` (`src/sse/services/backgroundTokenRefresh.js`) also keeps any row `shouldRefreshCredentials` calls due. Expiry-only selection left an account that was never used silently unprotected, which is precisely when a ~30-day refresh token lapses.

### When a renewal fails but keeps the token

A renewal can fail without proving the grant is dead: a timeout, a proxy that
resets the connection, a gateway answering 200 with an empty body. Dropping the
old access token in that case costs the request, so it is kept and the renewal
is retried after a bounded wait (1 minute, doubling, capped at 30 minutes).
For a sign-in that exists only because a timer renews it — CodeBuddy CN renews
on use, once a day, because its refresh token expires after about 30 days — the
failure is logged with the words "its current access token is kept, and renewal
is tried again after the wait", together with when the refresh token itself
expires. Without that line a grant that cannot be renewed for days is first
noticed when the vendor ends it.

A renewal that spends the refresh token but cannot save the new one is treated
as a failure too, not as a success: the store still holds the spent token, so
the spent token stops answering from the short reuse window and the connection
enters the same bounded backoff. Otherwise the next caller would read the spent
token from the store, be answered with the result of the spend that just
happened, and the lost renewal would stay invisible until the window closed.

### When a refresh token counts as dead

Only a body that names the refresh token is proof: `invalid_grant`, an expired
or reused refresh token, or CodeBuddy CN's `12153` with "refresh token failed".
A bare 401/403, a 5xx, an unreadable body, or a 200 envelope carrying no token
says nothing about the grant and is held instead. CodeBuddy CN states its own
refusal as HTTP 200 with `12153`, so a front-door 401 is not the refresh token's
verdict — `WWW-Authenticate: invalid_token` there names the access token.

### Refresh rotation groups

Providers whose renewal mints a **single-use** refresh token must be listed in `ROTATION_LOCK_GROUP` (`open-sse/services/refreshSerializer.js`). A provider without a group entry lets the background scheduler, the dashboard usage poller, the quota sweeps and the chat path POST sibling refresh tokens at the same instant; the vendor treats the second presentation as replay and revokes the family. `codebuddy-cn` has its own lane for this reason. Group membership also turns off the proactive quota sweeps in `quotaAutoPing` and `providerQuotaTracker`, which skip grouped providers and read quota with the current access token instead.

The dashboard `Refresh All` fan-out is bounded as well: `refreshProviderQuotas` (`src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js`) runs at most `QUOTA_FETCH_CONCURRENCY` requests at a time with a `QUOTA_FETCH_STAGGER_MS` start gap, and isolates a failed connection instead of rejecting the batch.

### Re-authentication state

A refresh the upstream proves dead is pinned to `testStatus: "reauth_required"` / `errorCode: "REAUTH"` with the token fields intact (see `persistReauthRequired`). Only a fresh login clears it. Two behaviours follow from that pin:

- `markAccountUnavailable` benches the connection for `REAUTH_REQUIRED_COOLDOWN_MS` (30 minutes) instead of the generic 2-minute 401 window, so it stops being re-selected and re-attempted between operator actions.
- The usage API answers `401 { errorCode: "REAUTH" }` with "OAuth session expired. Reconnect this account." rather than echoing the refresh error, so the dashboard card reads as "needs a reconnect" instead of a generic failure.
- `getProviderCredentials` drops the row from selection once the pin is older than the cooldown window (`reauthPinnedRowStillRoutable` in `src/shared/utils/connectionStatus.js`), and the background scheduler never spends a tick on it (`selectConnectionsNeedingRefresh`). Neither deactivates the row: the pin is what the dashboard shows, and a re-login clears it (`clearAccountError`).

The 30-minute window is the exception, and it is deliberate. For that window the pinned row still answers requests, which is how a live traffic path finds the failure and benches it through `markAccountUnavailable` instead of the account disappearing mid-flight. After the window the row is out of rotation until someone reconnects it, which is the point: a dead grant would otherwise keep answering with its still-valid access token and then "sign itself out" when that token expired, with nothing in the log naming the cause.

### Unproven refresh failures

A refresh can fail without telling us anything about the grant — `502`/`503`, a timeout, a dropped connection. The pull is to treat that as "dead grant" (pins the account and it is never retried) or as "pretend nothing happened" (the very next scheduler tick spends the same single-use refresh token again). Both are wrong: the first signs out a healthy account, the second turns a blip into a sign-out by replay.

`open-sse/services/refreshFailureBuffer.js` is the middle state. It keeps a process-local, never-persisted per-connection counter; each unproven failure holds that connection for `REFRESH_FAILURE_RETRY_MS` (60 s), doubling per consecutive failure up to `REFRESH_FAILURE_RETRY_MAX_MS` (30 min), and any successful refresh clears it. Providers opt in with `refreshFailureBackoff: true` (currently `codebuddy-cn`; `codex` is deliberately not opted in because its 8-day lead already absorbs failures).

What each answer from `refreshCodebuddyToken` means now:

| Upstream answer | Result | Row |
| --- | --- | --- |
| `200 { code: 0, data: { accessToken } }` | success | renewed, backoff cleared |
| body names `invalid_grant` / `refresh_token_expired` / `_reused` / `_invalidated` (any status) | `unrecoverable_refresh_error` | pinned `reauth_required` |
| `200 { code: 0 }` with no token | `unrecoverable_refresh_error` | pinned `reauth_required` |
| 200 that is not JSON, empty 200 | `transient_refresh_failure` | untouched, backoff starts |
| bare `401`/`403`, `5xx`, timeout, network error | `transient_refresh_failure` | untouched, backoff starts |

A bare `401` is the one place this departs from the official `@tencent-ai/codebuddy-code` client, which raises `UnauthorizedError` and tells the user to log in again. That is right for one session on one machine and wrong for a gateway holding a pool: pinning is terminal until a human reconnects. Only a body-level lifetime marker counts as proof.

The background scheduler holds the line too, and it does so by sharing the request path's commit logic rather than reimplementing it: `refreshOne` calls `refreshAndUpdateCredentials` (forced, because selection already decided the row is due). That single change fixed two divergences at once — the tick now stamps `lastRefreshAt` like a request-path renewal, and it applies the same "this failed without proving the grant dead" rules. A throw from that path is logged and turned into the same bounded hold instead of aborting the tick. The hold gates the age-based renewal only — a connection inside the expiry lead still renews, because its access token is about to stop working.

## Credential Safety

- Do not expose the dashboard to the public internet without changing the initial password.
- Set `JWT_SECRET` and `API_KEY_SECRET` for production deployments.
- Treat request logs as sensitive when prompt logging is enabled.
- Use separate provider accounts or keys for different teams when auditability matters.
- Rotate credentials in the provider dashboard first, then update DurinDoor.

## Provider Identifiers

DurinDoor uses provider identifiers internally and in model strings. Examples include `openai`, `anthropic`, `gemini`, `cc`, `kiro`, and custom compatible prefixes. The exact list comes from the provider registry in the running version.

### Live Provider Catalogs

Some providers load account-specific catalogs at runtime. Qoder uses its authenticated COSY model list and keeps a static fallback containing current `lite`, `qmodel_38max` (Qwen3.8-Max), and `gmodel` (GLM-5.3) identifiers; vision-capable Qoder models accept OpenAI URL/data-URI images and Claude base64 image blocks. OpenAI-compatible providers such as `hcnsec` load available models from the upstream `/v1/models` endpoint. Use the dashboard or DurinDoor's `GET /v1/models` response as the source of truth.

When the add-key dialog creates default connection names, it chooses the first unused name in the `main`, `main-2`, `main-3`, ... sequence. Reopening the dialog after a successful add clears prior secrets and provider-specific fields; background refreshes while the dialog is open preserve in-progress input.

### Current 1M model catalog corrections

- Claude Code exposes `claude-opus-5`; the dashboard's default Opus mapping points to `cc/claude-opus-5`.
- Anthropic Opus 5, Sonnet 5, Fable 5, Opus 4.8, Opus 4.7, Opus 4.6, and Sonnet 4.6 use a native 1M context window and do not require a beta header.
- Direct OpenAI GPT-5.6 (`gpt-5.6`, Sol, Terra, Luna) and GPT-5.5 resolve with a 1.05M context window and 128k max output.
- Kiro GPT-5.6 Sol/Terra/Luna use the same approved 1.05M catalog context in DurinDoor while keeping Kiro's existing 32k output capability.
- OpenCode Go and CommandCode expose `deepseek-v4-flash-vision-exp` as a 1M-context vision model. CommandCode also accepts `deepseek/deepseek-v4-flash-vision-exp`; its OpenAI request translator preserves remote image URLs and data URIs as native image blocks.
- The running `/v1/models` response remains the source of truth for configured connections.

## OmniRoute OAuth Provider Slice

DurinDoor ports OAuth/session providers only when the runtime transport, credential serialization, and token refresh behavior are covered by local tests.

Implemented in this slice:

| Provider | Identifier | Credential path | Refresh behavior |
| --- | --- | --- | --- |
| Antigravity CLI | `agy` | Same Google OAuth shape as Antigravity, stored under a separate provider id so CLI credentials do not collide with IDE credentials. | Reuses the Antigravity Google refresh flow. |
| Grok Build CLI | `grok-cli` | Complete the existing device-code flow, import one `~/.grok/auth.json` object, or use **Bulk Add** for an array/`accounts` object. Bulk import accepts snake_case or camelCase token keys, derives identity/expiry, and reports each item without returning tokens. | Uses the xAI OAuth token endpoint and stores rotated refresh tokens when returned. Imports stay serial so connection priorities retain input order. |
| GitLab Duo | `gitlab-duo` | Browser OAuth with PKCE against `GITLAB_DUO_BASE_URL`/`GITLAB_BASE_URL`, or per-connection `baseUrl` metadata. Chat messages are adapted to GitLab Code Suggestions completions. | Refreshes through the instance `/oauth/token` endpoint and keeps base URL/client metadata with the connection. |
| Trae | `trae` | Import a Trae SOLO `Cloud-IDE-JWT` token. Optional identity metadata (`webId`, `bizUserId`, `userUniqueId`, tenant/scope/region) is carried in provider-specific data. | Pasted Cloud-IDE-JWT tokens do not expose a public refresh flow; reconnect by importing a new token when Trae expires it. |
| Devin CLI | `devin-cli` | Import a Devin/Windsurf token or rely on `devin auth login` credentials. Runtime calls spawn `devin acp --agent-type summarizer` over ACP stdio; set `CLI_DEVIN_BIN` to override binary discovery. | No public token refresh is available for imported tokens; reconnect or re-authenticate the official CLI when the upstream session expires. |
| Windsurf | `windsurf` | Import the Windsurf/Codeium token shown by the IDE command-palette auth-token flow. Runtime calls use Windsurf's `LanguageServerService/GetChatMessage` gRPC-web endpoint with a direct protobuf request encoder and OpenAI-compatible SSE chunk output. | No public refresh flow is available for imported tokens; reconnect by importing a fresh token if Windsurf rejects the session. |

Windsurf runtime details:

1. The executor maps DurinDoor/OmniRoute model aliases to Windsurf wire identifiers before encoding the request.
2. The request body is a dependency-free protobuf encoder wrapped in a gRPC-web data frame; the API token is sent both as a bearer header and in protobuf metadata.
3. The response parser accepts gRPC-web data frames and trailer frames, decodes content, done/usage, and error chunks, and emits OpenAI-compatible SSE chunks.
4. Wire-level unit tests cover malformed/truncated frames and upstream error chunks so the runtime is no longer guarded as `501`.

Use the dashboard model selector or `/v1/models` response as the source of truth for available identifiers in your instance.
