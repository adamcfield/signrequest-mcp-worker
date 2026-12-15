# Changelog

## 1.10.5 — 2026-12-15

- **Session binding.** An MCP session now stays bound to the credential that opened it. A request with another credential gets 404 "Session not found", and the client opens a new session. Internal calls without a credential no longer change the session's credential.
- **Tighter validation of ids in API paths.** Document, request, template, event, webhook, team and attachment ids are encoded as one path segment. Ids that are only `.` or `..` are refused.
- **Tighter OAuth checks.** The connect page completes a grant only for redirect URIs on claude.ai, claude.com or loopback. The SignRequest login can finish only in the browser that started it (a short-lived cookie). The token exchange with SignRequest has a 10 s timeout and does not follow redirects.
- **Client hardening.** API calls do not follow redirects. A `Retry-After` wait is capped at 20 s. An invalid `SIGNREQUEST_MAX_RETRIES` value falls back to 3 retries (at most 10).
- **New `dry_run`** on `signrequest_delete_document` and `signrequest_cancel`: a preview that changes nothing.
- `signrequest_get_signed_pdf` returns the signing-log PDF URL in `signing_log_url` (it returned the whole object).
- `@cloudflare/workers-oauth-provider` is pinned to an exact version.

## 1.10.4 — 2026-11-29

- **Clearer "Invalid page" error.** A model asked `signrequest_list_templates` for a page past the end and got a bare 404 (doctor group 36227491e0, error id 146). The tool text now says to use `page` only while `next` exists. A 404 "Invalid page" error now adds a hint to restart at page 1.

## 1.10.3 — 2026-11-29

- **Clearer `signrequest_get_template` call.** A model called it with no `uuid` (doctor group 2180c0c36f, error id 145). The tool and argument descriptions now say `uuid` is required and comes from `signrequest_list_templates`.

## 1.10.2 — 2026-11-23

- **Connector icon in claude.ai.** claude.ai showed the generic placeholder for this connector: it only uses a `serverInfo.icons` entry that is an inline PNG/JPEG `data:` URI, 64–128 px and under 10 KB (it never fetches an icon URL, drops SVGs, and its favicon fallback looks up `workers.dev`). `initialize` now lists the service logo that way, first (`src/server-icon.ts`, fleet copy). `test/server-icon.test.ts` pins the format and size. A connected connector may need Disconnect → Connect to show it.

## 1.10.1 — 2026-11-17 — Advertise OAuth scopes for managed authorization

### Fixed
- The OAuth worker's `/.well-known/oauth-authorization-server` now lists `scopes_supported: ["mcp"]`. claude.ai's managed-authorization test passed but warned that a server advertising no scopes "blocks managed authorization for some users".
- The list comes from one constant (`SCOPES`, `src/connect.ts`) that the managed (jwt-bearer) grant also issues, so what is advertised is exactly what is granted. A token request asking for another scope is narrowed to `mcp`.
- Advertise only: no handler checks the scope, so existing personal and managed grants keep working.

## 1.10.0 — 2026-11-12 — Organisation connection with no secret to set

### Changed
- `/managed` (claude.ai managed authorization) is on out of the box on the OAuth worker: it generates its own seal key once and keeps it in a new Durable Object (`EMA_KEYS` → `EmaKeyStore`, migration `v2` in `wrangler.oauth.jsonc`). The org owner only pastes the Issuer URL and the team API token; nobody runs a terminal command.
- `SIGNREQUEST_EMA_SECRET` is optional and still wins when set, so an existing setup keeps working.
- Personal connections (SignRequest login, own API token, bearer worker) are unchanged and work alongside.
- Shared `src/managed-auth.ts` updated to the fleet copy with the generated key.

## 1.9.0 — 2026-11-12 — Organisation connection (managed authorization) and API-token connect

### Added
- **claude.ai managed authorization** on the OAuth worker (shared MCP worker standard §3C): a Claude Team/Enterprise owner opens `/managed`, pastes Claude's Issuer URL and one SignRequest **team API token** (+ team subdomain), and gets a Tenant ID with a copy button to paste into Claude. Members then use SignRequest with no sign-in screen and act with that team token. The token is checked with SignRequest before anything is saved, sealed in KV (`signrequest:` prefix) and needed again to change or remove the setup. Off until `SIGNREQUEST_EMA_SECRET` is set (never rotate it). Shared modules `src/managed-auth.ts` and `src/ui.ts` are fleet copies.
- **Connect with an API token**: the connect page now also takes the user's own SignRequest API token (+ optional team subdomain), checked once with the same call `signrequest_whoami` makes. "Sign in with SignRequest" still appears when `SR_CLIENT_ID`/`SR_CLIENT_SECRET` are set, so the connector no longer needs a SignRequest OAuth app to work.
- `signrequest_whoami` returns `credential_source` (`managed`, `api_token`, `signrequest_login`; `own_token`/`server_token` on the bearer worker), the token masked as first4…last4, and `team_subdomain`.
- Pages in the fleet look (light/dark, logo + PNG favicon); errors keep what was typed, never the token.

### Changed
- `/health` on the OAuth worker: `ok` is true without the SignRequest OAuth app (API tokens always work); `signIn` lists the available ways in. `wrangler.oauth.jsonc` adds the `global_fetch_strictly_public` compatibility flag (needed for Claude's Client ID Metadata Documents).
- Existing grants (SignRequest login) are unchanged; the resource URL is unchanged.
- Bearer worker `/health`: a bring-your-own-key-only deployment (no `MCP_AUTH_TOKEN`/`SIGNREQUEST_TOKEN`, like the Volta copy) is healthy (`ok: true`, no warnings), so the Volta deploy's health check passes. `ok` is false only when `MCP_BYO_KEYS="false"` and the pair is missing.

### Fixed
- `src/oauth.ts` no longer exports the `MCP_RESOURCE` string or `resourceFor`: workerd treats every named export of the entry module as an entrypoint, and `wrangler dev` refused to start ("Incorrect type for map entry 'MCP_RESOURCE'").

## 1.8.1 — 2026-11-12 — Volta account copy

### Added
- `deploy/volta.jsonc` + `scripts/deploy-volta.mjs` + `Deploy (Volta copy)` workflow: every push to main also deploys a parallel copy of both workers to the Volta Cloudflare account (`*.volta-solar.workers.dev`). The personal deployments are untouched.
- The OAuth worker reads its resource URL from the `MCP_RESOURCE` var when set (the Volta copy sets its own `/mcp` URL); unset, it stays the canonical personal URL, so existing grants are unchanged.

## 1.8.0 — 2026-11-02 — Bring-your-own-key on the bearer worker

### Added
- Bearer worker: a caller can send their **own** SignRequest API token (`X-SignRequest-Token`, or `Authorization: Token <token>`; optional `X-SignRequest-Team: <subdomain>`) and act with it, with no `MCP_AUTH_TOKEN`. Shared MCP worker standard §3A: one deployment, many SignRequest accounts. `MCP_BYO_KEYS="false"` turns it off.
- The token rides in the session's props and is re-read on every request; a session's props are replaced whenever the presented credential changes, so a session id never lends one caller's token to another.

### Changed
- `SIGNREQUEST_TOKEN` and `MCP_AUTH_TOKEN` are now an optional fallback pair. Existing clients (`Authorization: Bearer <MCP_AUTH_TOKEN>`) work unchanged. With no team token configured, a caller without their own token gets a clear 401.
- A caller's own token never uses `SIGNREQUEST_BASE_URL`: the API base is their team subdomain (validated) or the public host.
- `GET /` reports the credential modes (`header`, `fallback`).

## 1.7.0 — 2026-11-02 — Aligned with the shared MCP worker standard

### Changed
- **Tool renames** so every read tool starts with a read verb: `signrequest_webhook_health` → `signrequest_get_webhook_health`, `signrequest_campaign_status` → `signrequest_get_campaign_status`, `signrequest_wait_until_signed` → `signrequest_get_final_status`. Old names stay callable (hidden from `tools/list`) until 2.0.
- Every read tool now sets `destructiveHint: false`; `tests/contract.test.ts` asserts all four annotations and `readOnlyHint` ⇔ read verb for every tool, over a real MCP client/server pair.
- `GET /health` (JSON `{ok, service, version, warnings}`) on both workers.
- `agents` pinned to exactly 0.30.1; `compatibility_date` 2025-05-01 → 2026-10-01.
- CI: every push and PR, Node 22, `wrangler deploy --dry-run` for both configs, concurrency + docs `paths-ignore`.
- Tests: bearer gate (401 + `WWW-Authenticate`, fail-closed, `/health`), version mirror (VERSION = package.json = CHANGELOG). Added `.dev.vars.example`.

## 1.6.0 — 2026-11-02 — Webhook failure attribution, compact documents, passphrase code removed

### Added
- `webhook_health` now returns `failures_by_callback_url`: it looks up each failing document (up to 20, 5 at a time) and groups failures under the document's own `events_callback_url`, falling back to the team URL. SignRequest's event log never says which URL an event went to, so a per-document callback pointing at a dead receiver used to be indistinguishable from a team-wide outage.

### Changed
- `get_document` returns the compact summary by default; pass `compact=false` for the full object. The full object carries every prefill tag and signer input (ID numbers, phones, addresses), which a model rarely needs.
- `compactDoc` adds `events_callback_url`.
- Signer `language` docs: `he` is accepted by the API. The tool description told the model Hebrew was unsupported, which production documents contradict.
- OAuth worker: the passphrase / shared `SIGNREQUEST_TOKEN` sign-in code is gone (it was retired operationally in 1.5.2). Without `SR_CLIENT_ID`/`SR_CLIENT_SECRET`, `/authorize` fails closed with a 503. A pre-1.5.2 passphrase grant gets a clear "reconnect" error instead of a SignRequest 401.
- README, SECURITY.md and code comments updated to match (no passphrase, no stdio server). Added `CLAUDE.md`.

### Fixed
- `compactDoc().signing_log_url` returned the whole `signing_log` object (`{pdf, security_hash}`) instead of its PDF URL.

## 1.5.2 — Team context for SignRequest login

### Changed
- OAuth worker pins `SIGNREQUEST_TEAM=voltasolar` (`wrangler.oauth.jsonc` vars). A SignRequest login spans every team the user belongs to, and without a team host it sees **no** events, a 403 audit log and only user-owned documents; via `https://voltasolar.signrequest.com/api/v1` it sees all 83k events, the audit log and API-created documents.
- `webhook_health` scans 100 events per page (was 10), reports `oldest_event_scanned`, and returns a `warnings` entry instead of an all-clear when no events are visible.
- OAuth worker: passphrase sign-in and the shared `SIGNREQUEST_TOKEN` retired — SignRequest login only.

## 1.5.1 — Dependency security upgrade

### Changed
- `agents` 0.14 → **0.30.1**, `@modelcontextprotocol/sdk` 1.29 → **1.32.1**, `zod` → **4.6.7**, `@cloudflare/workers-oauth-provider` 0.7 → **1.2.4**, `wrangler` → 4.152, `@cloudflare/workers-types` → 5.x. `undici` pinned to 7.30.1 via `overrides` (wrangler's miniflare ships a vulnerable one). `npm audit`: **0 vulnerabilities** (was 29).
- OAuth worker: canonical resource set to `…/mcp` (what existing grants carry, so sessions survive); legacy SSE dropped from the OAuth worker (1.x requires every API route under the resource) — the bearer worker still serves `/sse`.
- CI on Node 24 (Node 20 is end-of-life, and npm 10 can't resolve `agents` 0.30's peer set).

### Fixed
- SignRequest-login grants used a `:` in the user ID, which the OAuth provider can't parse in tokens — would have broken every login-mode session (login mode wasn't enabled yet).

## 1.5.0 — Webhooks, full API coverage, SignRequest login

### Added
- **Webhook subscriptions** (`/webhooks/`): `list_webhooks`, `get_webhook`, `create_webhook`, `update_webhook` (PATCH, or PUT with `replace`), `delete_webhook`, plus `webhook_health` — subscriptions, team callback URL and recent deliveries by HTTP status with failures listed.
- **Rest of the API spec**: `forward_signer`, `get_team`, `create_team`, `update_team`, `delete_team` (needs `confirm_subdomain`), `invite_team_member`, `get_team_member`, `list_audit_events`, `list_api_tokens` (keys redacted). Every operation in the v1 spec now has a tool — 47 tools.
- **SignRequest login for the OAuth worker**: with `SR_CLIENT_ID`/`SR_CLIENT_SECRET` set, Connect goes through SignRequest's own OAuth2 login; each user acts with their own token (`Bearer`), refreshed upstream on every Claude token refresh and picked up by running sessions. Passphrase mode remains the fallback. Optional `SIGNREQUEST_TEAM` for team context.
- `dry_run` on every new write tool; version shown in both health checks.

### Fixed
- OAuth consent screen: UTF-8-safe encoding of the auth request (non-Latin `state` broke `/authorize`).
- CI: `package-lock.json` resynced — `npm ci` had failed on every run since 1.4.0.

## 1.4.0 — Dependency upgrade (security)

### Changed
- Upgraded `agents` 0.2 → **0.14.5**, `@modelcontextprotocol/sdk` 1.23 → **1.29.0**, `zod` 3 → **4**.
  Clears 3 MCP SDK advisories (ReDoS, cross-client instance reuse, DNS-rebinding default) —
  `npm audit` now reports **0 vulnerabilities**.
- No API or behavior change: same 32 tools; typecheck + 24 tests green; both workers redeployed
  and smoke-verified live (tool execution + zod-4 input validation). `ai`/`react` are required
  peers of `agents` but are never bundled into the Worker.

## 1.3.0 — Enterprise pass

### Added
- **Campaign-scale capabilities** (logic the SignRequest API lacks):
  - `signrequest_campaign_status` — roster-wide rollup with bounded concurrency; aggregate counts + per-person status/fields in one call.
  - `signrequest_bulk_send` — send the same template/file to many recipients (one request each); per-recipient results, `dry_run`, and an `embedded` (no-email) mode.
  - `signrequest_list_all_documents` — auto-paginated, compact list.
  - `signrequest_list_template_fields` — discover a template's `external_id`s / prefill tags.
  - `signrequest_wait_until_signed` — bounded poll to a terminal state (≤25s).
- **Enterprise controls:** `MCP_READONLY=true` registers read tools only (writes are never registered); non-PII audit logging of every state-changing API call (visible via `wrangler tail`).
- **Stability & performance:** `mapLimit` bounded-concurrency batch helper; client auto-pagination (`listAllDocuments` / `searchAllDocuments`); injectable `backoffBaseMs`.
- **Quality:** vitest unit suite (client retry/backoff/pagination/no-retry-on-POST, pure helpers, signer-summary composition) + GitHub Actions CI; `npm run smoke` extended to 32 tools.

### Fixed
- `pickSigner` no longer returns the sender/owner just because they're auto-"signed"; it now prefers the actual recipient signer (whose field values matter). Caught by the new test suite.

## 1.2.0 — High-level helpers & safety

### Added
- Helpers: `get_signer_summary`, `get_document_fields`, `get_signed_pdf`, `get_signing_link`, `get_documents` (batch/compact), `create_embedded_signing_links` (safe, no-email), `whoami`.
- Safety/efficiency flags: `dry_run` on `quick_create`/`send`/`resend`; `disable_emails` on `quick_create`; `compact` on `get_document`.

## 1.1.0

- Search, document attachments, events, teams, delete; OAuth worker for Claude.ai web. (20 tools)
