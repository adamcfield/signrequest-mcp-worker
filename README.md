> **Moved.** This code now lives in [adamcfield/mcp-workers](https://github.com/adamcfield/mcp-workers/tree/main/workers/signrequest). This repo is archived and read-only.

# signrequest-mcp-worker

The [SignRequest](https://signrequest.com) e-signature API exposed as a **remote [MCP](https://modelcontextprotocol.io) server**, running as a **Cloudflare Worker** (Streamable HTTP + SSE). Built on the [`agents`](https://github.com/cloudflare/agents) `McpAgent`.

It exposes **thirty-two tools** for the document-signing workflow — create & send signature requests, track, cancel/remind, delete, attach files, read documents, templates, events & teams — plus enterprise extras the raw API lacks: one-shot signer summaries, **roster-wide campaign rollups**, **bulk send**, flat field extraction, batch + auto-paginated reads, bounded polling, and a safe no-email signing-link generator. The tool definitions live in [`src/tools.ts`](src/tools.ts) and the SignRequest REST client in [`src/signrequest.ts`](src/signrequest.ts); both are transport-agnostic, so every build shares an identical tool surface.

This repo ships **two deployments from the same code**:

| Worker | Auth | Use it from | Entry |
|--------|------|-------------|-------|
| **`signrequest-mcp`** | static bearer token | Claude Code, Claude Desktop, programmatic | [`src/index.ts`](src/index.ts) · [`wrangler.jsonc`](wrangler.jsonc) |
| **`signrequest-mcp-oauth`** | OAuth 2.1 (SignRequest login, own API token, or managed org connection) | **Claude.ai web** custom connector | [`src/oauth.ts`](src/oauth.ts) · [`wrangler.oauth.jsonc`](wrangler.oauth.jsonc) |

> **Status:** both deployments typecheck, bundle, and deploy clean. Secrets are set via `wrangler secret put` and are **never** committed to this repo.

---

## Contents

- [Architecture](#architecture)
- [Endpoints](#endpoints)
- [Authentication](#authentication)
- [Tools](#tools)
- [SignRequest API coverage](#signrequest-api-coverage)
- [Configuration](#configuration)
- [Deploy](#deploy)
- [Verify](#verify)
- [Testing](#testing)
- [Connect a client](#connect-a-client) — [Claude Code](#claude-code) · [Claude Desktop](#claude-desktop) · [Claude Web](#claude-web) · [Programmatic](#programmatic)
- [OAuth worker (Claude.ai web)](#oauth-worker-claudeai-web)
- [Caveats](#caveats)
- [Project layout](#project-layout)

---

## Architecture

```
client                         bearer worker (src/index.ts)
Claude Code / Desktop / curl ── Authorization: Bearer <MCP_AUTH_TOKEN> ──┐
                                                                          │
Claude.ai web ── OAuth 2.1 (SR login) ── oauth worker (src/oauth.ts) ──┤
                                                                          ▼
                                              SignRequestMCP (McpAgent, Durable Object)
                                                • registerTools(server, client)  ← tools.ts
                                                • SignRequestClient               ← signrequest.ts
                                                                          │
                     bearer: Token <SIGNREQUEST_TOKEN> · oauth: Bearer <user's SignRequest token>
                                                                          ▼
                                                          SignRequest REST API v1
```

- **`McpAgent` + Durable Object.** MCP session state lives in a Cloudflare Durable Object (SQLite-backed, migration `v1`). Both workers bind it as `MCP_OBJECT` → class `SignRequestMCP`.
- **Shared tool layer.** `registerTools()` and `SignRequestClient` are plain TypeScript with no Worker-specific imports, so both workers share them.
- **`src/ai-stub.ts`** aliases the unused optional `ai` peer dependency of `agents` out of the bundle.

---

## Endpoints

Bearer worker (`signrequest-mcp`):

| Method | Path           | Auth   | Purpose                                  |
|--------|----------------|--------|------------------------------------------|
| `GET`  | `/`            | none   | Health check → `signrequest-mcp worker: ok` |
| `GET`  | `/health`      | none   | JSON `{ok, service, version, warnings}` — `warnings` names any missing secret |
| `POST` | `/mcp`         | Bearer | MCP Streamable HTTP (modern clients)     |
| `GET`  | `/sse`         | Bearer | MCP SSE (legacy clients)                 |

OAuth worker (`signrequest-mcp-oauth`) — see [OAuth worker](#oauth-worker-claudeai-web).

---

## Authentication

**Bearer worker** — two ways in:
- **Bring your own key.** Send your own SignRequest API token as `X-SignRequest-Token: <token>` (or `Authorization: Token <token>`), plus `X-SignRequest-Team: <subdomain>` for a team token. You act as yourself; no `MCP_AUTH_TOKEN` needed, because SignRequest authenticates you. Anyone with a SignRequest token can use the same deployment. `MCP_BYO_KEYS="false"` turns this off.
- **Shared fallback.** Without a token of your own, the worker uses its team token (`SIGNREQUEST_TOKEN`), gated by a **shared bearer token** (`MCP_AUTH_TOKEN`): fails closed, constant-time comparison, and the team token never leaves the Worker.

Right for programmatic use, `mcp-remote`, Claude Code/Desktop.

**OAuth worker** implements **OAuth 2.1** (PKCE + dynamic client registration) via [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider) — the only model Claude.ai web accepts. *Connect* opens a connect page with up to two ways in: **Sign in with SignRequest** (only when `SR_CLIENT_ID` + `SR_CLIENT_SECRET` are set; each user acts with their own SignRequest OAuth2 token, sent as `Bearer` and refreshed whenever Claude refreshes the connector's token) and **Connect with API token** (the user's own SignRequest API token + optional team subdomain, checked once with SignRequest, sent as `Token`). Either way the credential lives only inside the user's encrypted grant. **Managed authorization** (1.9.0) connects a whole Claude Team/Enterprise organisation with one team API token, see [Organisation connection](#organisation-connection-managed-authorization). (The shared-passphrase mode was removed in 1.6.0.)

---

## Tools

All tools call an external service (`openWorldHint: true`). "Sends email" means SignRequest dispatches real signing emails.

**Name contract:** every tool is `signrequest_<verb>_<noun>`, and `readOnlyHint` is `true` exactly when the verb is a read verb (`get`, `list`, `search`, `whoami`, …). A test enforces it, so a read-only client can filter on name and annotation together. Renamed tools keep their old name callable but unlisted until 2.0: `signrequest_webhook_health` → `signrequest_get_webhook_health`, `signrequest_campaign_status` → `signrequest_get_campaign_status`, `signrequest_wait_until_signed` → `signrequest_get_final_status`.

### Create & send

#### `signrequest_quick_create`
Create a document **and** send the signature request in one call — the most common entry point. *Write · sends email.*

| Field | Type | Notes |
|-------|------|-------|
| *document source* | — | exactly one of `file_from_url`, `file_from_content` (+ `file_from_content_name`), or `template` |
| `file_from_url` | string (url) | public URL SignRequest downloads — preferred for anything but tiny files |
| `file_from_content` | string | base64 file contents — small files only |
| `file_from_content_name` | string | filename **with** extension, e.g. `contract.pdf`; required if `file_from_content` is set |
| `template` | string (url) | template resource URL to base the document on |
| `signers` | Signer[] | **required**, min 1 — see [Signer](#signer-object) |
| `from_email` | string (email) | sender; must belong to the token's team; falls back to `SIGNREQUEST_FROM_EMAIL` |
| `from_email_name`, `subject`, `message` | string | `message` allows limited HTML (`a,b,i,em,strong,ul,ol,li,blockquote,code,abbr,acronym`) |
| `send_reminders` | boolean | auto-remind signers who haven't signed |
| `who` | `m` \| `o` \| `mo` | `m`=only me, `o`=only others, `mo`=both |
| `external_id`, `name`, `events_callback_url` | string | your ref id · display name · per-document webhook URL |
| `disable_emails` | boolean | suppress SignRequest status emails (with embedded signers = fully silent) |
| `dry_run` | boolean | preview who *would* be emailed; creates/sends nothing |

#### `signrequest_create_document`
Create a document **without** sending it. Returns a document with a `url`/`uuid` you can pass to `signrequest_send` later. *Write · emails no one.* Accepts the document-source fields above plus `external_id`, `name`, `events_callback_url`.

#### `signrequest_send`
Send a signature request for an **existing** document. *Write · sends email.* Fields: `document` (resource URL, **required**), `signers` (**required**), `from_email`, `from_email_name`, `subject`, `message`, `send_reminders`, `who`.

### Track & manage

| Tool | Purpose | Input | Class |
|------|---------|-------|-------|
| `signrequest_get` | Get one signature request — status, signers, who signed/declined/viewed | `uuid` | read-only |
| `signrequest_list` | List signature requests (most recent first) | `page?`, `external_id?` | read-only |
| `signrequest_cancel` | Cancel a request; unsigned signers lose access. Only if not already fully signed/declined | `uuid` | **destructive**, idempotent |
| `signrequest_resend` | Resend the signing email to signers who haven't signed (`dry_run?` previews) | `uuid`, `dry_run?` | write · sends email |

### Documents & templates

| Tool | Purpose | Input | Class |
|------|---------|-------|-------|
| `signrequest_get_document` | Get a document — compact summary by default (status, signers, signed-PDF + signing-log URLs, callback URL); `compact=false` for the full object | `uuid`, `compact?` | read-only |
| `signrequest_list_documents` | List documents (most recent first) | `page?`, `external_id?` | read-only |
| `signrequest_delete_document` | **Permanently delete** a document + its signature requests + stored file | `uuid`, `dry_run` | **destructive** |
| `signrequest_list_templates` | List templates; use a template's resource URL as `template` above | `page?` | read-only |
| `signrequest_get_template` | Get one template by UUID — its fields and resource URL | `uuid` | read-only |
| `signrequest_search_documents` | Fast search — filter by `signer_emails`, `q`, `name`, `status` (no blind paging) | filters | read-only |

### Events & teams

| Tool | Purpose | Input | Class |
|------|---------|-------|-------|
| `signrequest_list_events` | List the webhook delivery log (signed/declined/viewed…), for auditing | `page?` | read-only |
| `signrequest_get_event` | Get one event by UUID | `uuid` | read-only |
| `signrequest_list_teams` | List teams the token can access | `page?` | read-only |
| `signrequest_list_team_members` | List members of accessible team(s) | `page?` | read-only |
| `signrequest_get_team` | One team by subdomain (incl. team-level `events_callback_url`) | `subdomain` | read-only |
| `signrequest_get_team_member` | One team member by UUID | `uuid` | read-only |
| `signrequest_create_team` | Create a team | `name`, `subdomain`, branding?, `dry_run?` | write |
| `signrequest_update_team` | PATCH team settings (callback URL, name, branding) | `subdomain` + fields, `dry_run?` | write · destructive |
| `signrequest_delete_team` | Delete a team — needs `confirm_subdomain` | `subdomain`, `confirm_subdomain`, `dry_run?` | write · destructive |
| `signrequest_invite_team_member` | Invite by email (optionally admin/owner) | `subdomain`, `email`, `dry_run?` | write |
| `signrequest_list_audit_events` | Security audit log: logins, password resets | filters, `date_from?`, `date_to?` | read-only |
| `signrequest_list_api_tokens` | Who has API tokens — secrets redacted (`key_last4` only) | `page?` | read-only |

### Webhooks

| Tool | Purpose | Input | Class |
|------|---------|-------|-------|
| `signrequest_list_webhooks` | List webhook **subscriptions** (event_type → callback_url) | `page?`, `limit?`, `all?` | read-only |
| `signrequest_get_webhook` | One subscription by UUID | `uuid` | read-only |
| `signrequest_create_webhook` | Subscribe a callback URL to one event type | `event_type`, `callback_url`, `name?`, `integration?`, `dry_run?` | write |
| `signrequest_update_webhook` | PATCH a subscription; `replace=true` → PUT | `uuid` + fields, `replace?`, `dry_run?` | write · destructive |
| `signrequest_delete_webhook` | Delete a subscription | `uuid`, `dry_run?` | write · destructive |
| `signrequest_get_webhook_health` | Subscriptions + team callback URL + recent deliveries by HTTP status, failures listed and grouped by the receiving callback URL | `pages?` | read-only |

> SignRequest's event log doesn't record *which* URL a delivery went to. `get_webhook_health` looks up each failing document (up to 20) and groups failures under the document's own `events_callback_url`, or the team's when the document has none — a per-document URL pointing at a dead receiver shows up as one row.

### Attachments

| Tool | Purpose | Input | Class |
|------|---------|-------|-------|
| `signrequest_add_document_attachment` | Attach an extra file to a document (`file_from_url` or base64) — not a signature field | `document` + file source | write |
| `signrequest_list_document_attachments` | List document attachments | `page?` | read-only |
| `signrequest_get_document_attachment` | Get one attachment by UUID | `uuid` | read-only |

> Attachments *collected from signers* aren't a separate tool — they come back inline on the signer object via `signrequest_get` (alongside the signer's filled `inputs`).

### High-level helpers & safety

These compose the raw endpoints into a single call each — they encode the "find the *signed* document, read its filled fields" logic so callers never have to walk `signrequest.signers[].inputs[]` or guess which of a person's documents is the real one.

| Tool | Purpose | Input | Class |
|------|---------|-------|-------|
| `signrequest_whoami` | Token health check — confirms the API token works; returns teams & members | — | read-only |
| `signrequest_get_signer_summary` | **One-shot status for a person**: finds their *signed* document and returns status, signed-PDF URL, `embed_url`, and filled fields as a flat `{external_id: value}` map | `email`, `name_contains?` | read-only |
| `signrequest_get_document_fields` | A document's filled values as a flat `{external_id: value}` map + compact signers | `uuid`, `signer_email?` | read-only |
| `signrequest_get_signed_pdf` | Fresh (time-limited) signed-PDF + signing-log URLs | `uuid` | read-only |
| `signrequest_get_signing_link` | A signer's embedded signing link (`embed_url`) | `uuid`, `signer_email?` | read-only |
| `signrequest_get_documents` | Batch-fetch up to 50 documents as **compact** summaries (fewer round-trips, less context) | `uuids[]` | read-only |
| `signrequest_create_embedded_signing_links` | **Safe link generator** — forces `disable_emails` + embedded signing for every signer and returns each `embed_url`; **no one is emailed** | doc source *or* `document`, `signers[]` | write · no email |

**Safety flags:** `quick_create` / `send` / `resend` accept `dry_run` (preview who *would* be emailed, send nothing); `quick_create` accepts `disable_emails`; `get_document` is compact unless you pass `compact=false`.

### Campaign-scale & operations

Built on top of the API with bounded concurrency, auto-pagination, and polling — for roster-wide workflows and large accounts.

| Tool | Purpose | Input | Class |
|------|---------|-------|-------|
| `signrequest_get_campaign_status` | **Roster rollup** — runs the signer summary for many people (bounded concurrency) and returns aggregate counts + per-person status/fields. One call drives a tracking dashboard. | `emails[]`, `name_contains?`, `concurrency?` | read-only |
| `signrequest_bulk_send` | **Bulk campaign** — sends the same template/file to many recipients (one request each); per-recipient results, `dry_run`, and an `embedded` switch (no emails, returns embed_urls) | `template`/`file_from_url`, `recipients[]`, … | write |
| `signrequest_list_all_documents` | Auto-paginated, compact list of all documents (no manual paging) | `cap?`, `external_id?` | read-only |
| `signrequest_list_template_fields` | Discover a template's fillable `external_id`s / prefill tags | `uuid` | read-only |
| `signrequest_get_final_status` | Bounded poll until signed/declined/cancelled (≤25s); for long waits use webhooks/events | `uuid`, `timeout_seconds?`, `interval_seconds?` | read-only |

### Operational modes

- **Read-only deploys.** Set `MCP_READONLY=true` and the worker registers **only read tools** — no `quick_create`/`send`/`bulk_send`/`cancel`/`delete`, and they never appear in `tools/list`. Right for a reporting/dashboard connector.
- **Audit trail.** Every state-changing API call is logged (`[signrequest-mcp] POST /signrequests/` — method + path only, no PII), visible via `wrangler tail`.
- **Resilience.** Idempotent GETs retry on `429`/`5xx` with `Retry-After`-aware backoff; writes never auto-retry; batch tools use bounded concurrency so they don't trip the rate limiter.

### Signer object

Used by `signrequest_quick_create` and `signrequest_send`:

| Field | Type | Notes |
|-------|------|-------|
| `email` | string (email) | **required** |
| `first_name`, `last_name` | string | |
| `order` | int | signing order; lower signs first. The sender is always order `0` |
| `language` | string | `en, en-gb, nl, fr, de, da, fi, hu, it, no, pl, pt, es, sv`, plus `he` — accepted by the API (documents in production use it) although SignRequest's published list omits it. |
| `force_language` | boolean | |
| `message` | string | per-signer message |
| `redirect_url` | string (url) | redirect after signing |

---

## SignRequest API coverage

This MCP covers **every endpoint** in the SignRequest v1 API spec (36 operations). The base tools below map 1:1 to a method in [`src/signrequest.ts`](src/signrequest.ts); the seven [high-level helpers](#high-level-helpers--safety) compose these same endpoints (e.g. search → get → field-extract):

| Tool | SignRequest endpoint |
|------|----------------------|
| `signrequest_quick_create` | `POST /signrequest-quick-create/` |
| `signrequest_create_document` | `POST /documents/` |
| `signrequest_send` | `POST /signrequests/` |
| `signrequest_get` | `GET /signrequests/{uuid}/` |
| `signrequest_list` | `GET /signrequests/` |
| `signrequest_cancel` | `POST /signrequests/{uuid}/cancel_signrequest/` |
| `signrequest_resend` | `POST /signrequests/{uuid}/resend_signrequest_email/` |
| `signrequest_get_document` | `GET /documents/{uuid}/` |
| `signrequest_list_documents` | `GET /documents/` |
| `signrequest_delete_document` | `DELETE /documents/{uuid}/` |
| `signrequest_list_templates` | `GET /templates/` |
| `signrequest_get_template` | `GET /templates/{uuid}/` |
| `signrequest_list_events` | `GET /events/` |
| `signrequest_get_event` | `GET /events/{uuid}/` |
| `signrequest_list_teams` | `GET /teams/` |
| `signrequest_list_team_members` | `GET /team-members/` |
| `signrequest_add_document_attachment` | `POST /document-attachments/` |
| `signrequest_list_document_attachments` | `GET /document-attachments/` |
| `signrequest_get_document_attachment` | `GET /document-attachments/{uuid}/` |
| `signrequest_search_documents` | `GET /documents-search/` |
| `signrequest_forward_signer` | `POST /signrequests/{uuid}/forward_signer/` |
| `signrequest_get_team` | `GET /teams/{subdomain}/` |
| `signrequest_create_team` | `POST /teams/` |
| `signrequest_update_team` | `PATCH /teams/{subdomain}/` |
| `signrequest_delete_team` | `DELETE /teams/{subdomain}/` |
| `signrequest_invite_team_member` | `POST /teams/{subdomain}/invite_member/` |
| `signrequest_get_team_member` | `GET /team-members/{uuid}/` |
| `signrequest_list_webhooks` | `GET /webhooks/` |
| `signrequest_get_webhook` | `GET /webhooks/{uuid}/` |
| `signrequest_create_webhook` | `POST /webhooks/` |
| `signrequest_update_webhook` | `PATCH /webhooks/{uuid}/` · `PUT` with `replace=true` |
| `signrequest_delete_webhook` | `DELETE /webhooks/{uuid}/` |
| `signrequest_list_audit_events` | `GET /audit-events/` |
| `signrequest_list_api_tokens` | `GET /api-tokens/` (keys redacted) |

**Not in the API at all:** API-token create/revoke and e-sign disclosures (web UI only), and a standalone signer resource (signer data comes back inside sign-request objects via `signrequest_get`).

To add more, add a method to `SignRequestClient` and a tool in `registerTools()`. Full API: <https://signrequest.com/api/v1/docs/>.

The client (`Authorization: Token <token>`, or `Bearer` for SignRequest-login tokens) retries only idempotent `GET`s (on `429`/`5xx`, exponential backoff honoring `Retry-After`); state-changing `POST`/`PUT`/`PATCH`/`DELETE` calls are **never** auto-retried, to avoid double-creating/sending or other surprises.

---

## Configuration

Set via `npx wrangler secret put <NAME>` (secrets) or a `[vars]` block (non-secret). Add `-c wrangler.oauth.jsonc` to target the OAuth worker.

| Name | Worker | Required | Purpose |
|------|--------|----------|---------|
| `SIGNREQUEST_TOKEN` | bearer | optional | Fallback team-scoped SignRequest API token for callers who don't bring their own |
| `MCP_AUTH_TOKEN` | bearer | with the fallback | Shared bearer that gates the fallback token (`Authorization: Bearer <…>`) |
| `MCP_BYO_KEYS` | bearer | — | Exactly `"false"` ignores caller tokens (`X-SignRequest-Token`) |
| `SR_CLIENT_ID`, `SR_CLIENT_SECRET` | oauth | — | SignRequest OAuth2 application for "Sign in with SignRequest" (without it users connect with an API token) |
| `SIGNREQUEST_EMA_SECRET` | oauth | — | Optional. Seals the organisation's token on `/managed`; unset = the worker's own generated key (`EMA_KEYS` Durable Object). Never rotate it (every setup would need redoing) |
| `SIGNREQUEST_TEAM` | oauth | — | For SignRequest **login** tokens: team subdomain (var in `wrangler.oauth.jsonc`); calls go to `https://<team>.signrequest.com/api/v1`. Without it a login token sees no events, gets 403 on the audit log, and only sees documents tied to the user |
| `OAUTH_KV` (binding) | oauth | ✅ | KV namespace storing OAuth grants/registrations |
| `SIGNREQUEST_FROM_EMAIL` | both | optional | Default sender, so callers can omit `from_email` |
| `SIGNREQUEST_BASE_URL` | both | optional | Override API base (default `https://signrequest.com/api/v1`) |
| `SIGNREQUEST_MAX_RETRIES` | both | optional | Max retries for idempotent calls (default `3`) |
| `MCP_READONLY` | both | optional | `true` ⇒ register read tools only (no create/send/bulk/cancel/delete) |

---

## Deploy

```bash
npm install

# Bearer worker secrets — paste each value at the prompt (do NOT put it on the command line):
npx wrangler secret put SIGNREQUEST_TOKEN
npx wrangler secret put MCP_AUTH_TOKEN

npx wrangler deploy
```

Generate a strong `MCP_AUTH_TOKEN` without a trailing newline (a stray newline breaks the constant-time compare):

```bash
MCP_TOKEN=$(openssl rand -hex 32); printf '%s' "$MCP_TOKEN" | npx wrangler secret put MCP_AUTH_TOKEN; echo "MCP_AUTH_TOKEN=$MCP_TOKEN"
```

The first deploy creates the Durable Object (migration `v1`) and prints your `https://signrequest-mcp.<subdomain>.workers.dev` URL. For the OAuth worker, see [OAuth worker](#oauth-worker-claudeai-web).

---

## Verify

```bash
URL="https://signrequest-mcp.<subdomain>.workers.dev"

# 1) Health (no auth) → "signrequest-mcp worker: ok"
curl "$URL/"

# 2) Fail-closed — no token → 401
curl -i -X POST "$URL/mcp"

# 3) MCP initialize (with token) → JSON-RPC result, not 401
curl -X POST "$URL/mcp" \
  -H "Authorization: Bearer <MCP_AUTH_TOKEN>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

---

## Connect a client

### Claude Code

```bash
claude mcp add --transport http --scope user signrequest \
  https://signrequest-mcp.<subdomain>.workers.dev/mcp \
  --header "Authorization: Bearer <MCP_AUTH_TOKEN>"

claude mcp list   # → signrequest: … (HTTP) - ✓ Connected
```

### Claude Desktop

Claude Desktop speaks stdio, so bridge the remote server with [`mcp-remote`](https://www.npmjs.com/package/mcp-remote). Add to `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/`) and fully restart the app:

```jsonc
{
  "mcpServers": {
    "signrequest": {
      "command": "npx",
      "args": [
        "mcp-remote",
        "https://signrequest-mcp.<subdomain>.workers.dev/mcp",
        "--header", "Authorization: Bearer <MCP_AUTH_TOKEN>"
      ]
    }
  }
}
```

> If a bare `npx` doesn't resolve inside the Desktop app (common when Node is installed via a version manager), use the absolute path from `which npx`.

### Claude Web

The **bearer** worker can't be added to Claude.ai web (its connector UI requires OAuth, with no field for a static token). Use the **`signrequest-mcp-oauth`** deployment instead:

1. Deploy it and set its secrets — see [OAuth worker](#oauth-worker-claudeai-web).
2. In Claude.ai → **Settings → Connectors → Add custom connector**, enter the MCP URL:
   `https://signrequest-mcp-oauth.<subdomain>.workers.dev/mcp`
3. Claude.ai discovers OAuth automatically (dynamic client registration) and sends you to SignRequest's login. Sign in and approve access.

### Programmatic

Any HTTP MCP client works — send `Authorization: Bearer <MCP_AUTH_TOKEN>` and `Accept: application/json, text/event-stream` to `POST /mcp`.

---

## Organisation connection (managed authorization)

For Claude Team/Enterprise: an owner connects SignRequest once for the whole organisation, and members use it with no sign-in screen.

Nothing to set up on the server: the worker generates its own seal key and keeps it in the `EMA_KEYS` Durable Object. Members can still connect their own SignRequest login or API token alongside.

1. In Claude: *Organization settings → Connectors → add the connector URL (`…/mcp`) → Managed authorization*. Copy the **Issuer URL**.
2. Open `https://<worker>/managed`, paste the Issuer URL and a SignRequest **team API token** (Team settings → API) with its team subdomain, optionally limit the email domains, and Save. Copy the **Tenant ID** into Claude and click *Test connection*.

Members act with that team token (documents they send come from the team). Changing or removing the setup needs the Tenant ID and the same token (`/managed?manage=1`). `signrequest_whoami` shows `credential_source: "managed"`.

## OAuth worker (Claude.ai web)

`signrequest-mcp-oauth` is the same MCP server fronted by an OAuth 2.1 provider. It signs users in with SignRequest itself (`SR_CLIENT_ID`/`SR_CLIENT_SECRET`). The health check (`GET /`) reports the version and whether sign-in is configured. Routes:

| Route | Purpose |
|-------|---------|
| `GET /` | health check (no auth) |
| `GET /health` | JSON `{ok, service, version, warnings}` (no auth) |
| `GET /authorize` | hand-off to SignRequest login |
| `GET/POST /authorize` | Connect page: SignRequest login (when configured) or API token |
| `GET /callback` | SignRequest OAuth2 redirect target |
| `GET/POST /managed` | Managed-authorization setup for a Claude organisation owner (always on; seal key generated by the worker unless `SIGNREQUEST_EMA_SECRET` is set) |
| `/token`, `/register`, `/.well-known/oauth-*` | OAuth endpoints (handled by the provider) |
| `POST /mcp` | MCP Streamable HTTP, OAuth-protected (no SSE on this worker) |

Deploy alongside the bearer worker:

```bash
# One-time: create the KV namespace the provider needs, then put its id in wrangler.oauth.jsonc
npx wrangler kv namespace create signrequest-mcp-oauth   # → { "binding": ..., "id": "<paste into kv_namespaces>" }

npx wrangler deploy -c wrangler.oauth.jsonc
```

**SignRequest login:** create an OAuth2 application at <https://signrequest.com/api/v1/oauth2/applications/> — client type *Confidential*, grant type *Authorization code*, redirect URI `https://signrequest-mcp-oauth.<subdomain>.workers.dev/callback` — then:

```bash
npx wrangler secret put SR_CLIENT_ID     -c wrangler.oauth.jsonc
npx wrangler secret put SR_CLIENT_SECRET -c wrangler.oauth.jsonc
```

Set `SIGNREQUEST_TEAM` (a var in `wrangler.oauth.jsonc`) to your team subdomain. A connection made before 1.5.2 with the old passphrase has no SignRequest token and gets a "reconnect" error on every tool — disconnect and reconnect it. Then add the connector in Claude.ai per [Claude Web](#claude-web).

---

## Testing

```bash
npm run typecheck   # tsc --noEmit (strict)
npm test            # vitest — client (retry/backoff/pagination, no-retry-on-POST), helpers, signer summary
npm run smoke       # live smoke vs a deployed worker (set MCP_URL + MCP_TOKEN)
```

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs typecheck, tests and a `wrangler deploy --dry-run` of both workers on every push and PR (Node 22). The client is fully unit-testable with a mocked `fetch` (injectable `backoffBaseMs` keeps retry tests fast); the pure helpers and the signer-summary composition are tested against fixtures.

## Caveats

- **Existing-token-only.** SignRequest is owned by Box and is in maintenance mode; this assumes you already have a working team API token.
- **One team per OAuth deployment.** A SignRequest login spans every team the user is in; `SIGNREQUEST_TEAM` pins the connector to one.
- **Dependency versions.** `agents@^0.30.1` + `@modelcontextprotocol/sdk@1.32.1` (exact — `agents` pins it) + `zod@^4.6.7` + `@cloudflare/workers-oauth-provider@^1.2.4`; `undici` is pinned via `overrides`. `npm audit` is clean. All of `agents`' AI peers are optional and never bundled.

---

## Project layout

```
src/
  index.ts        Bearer worker entry — routing, bearer gate, McpAgent/Durable Object
  oauth.ts        OAuth worker entry — OAuthProvider + SignRequest login hand-off + McpAgent
  tools.ts        registerTools() — the 47 tool definitions + Zod schemas + helpers (shared)
  signrequest.ts  SignRequestClient — dependency-free REST client, fetch-only, mapLimit/pagination (shared)
  ai-stub.ts      stubs the unused `ai` peer dep out of the bundle
tests/            vitest unit tests (client retry/backoff/pagination, helpers, signer summary)
vitest.config.ts  test config (resolves NodeNext .js specifiers to .ts)
scripts/smoke.mjs smoke test against a deployed worker (npm run smoke)
.github/workflows/ci.yml  CI — typecheck + tests on push/PR
wrangler.jsonc        bearer worker config (signrequest-mcp)
wrangler.oauth.jsonc  OAuth worker config (signrequest-mcp-oauth) — adds OAUTH_KV
package.json          deps (SDK 1.32.1, agents ^0.30.1, zod ^4.6.7, workers-oauth-provider ^1.2.4, wrangler, vitest)
```