<div align="center">

# telegram-mcp-worker

**Ultimate MCP server for Telegram Bot API — 186 methods, full v10.2 coverage plus setMySettings from v10.5, rich messages, meta-mode, rate limiting, circuit breaker — running on Cloudflare Workers.**

[![Stars](https://img.shields.io/github/stars/EngDawood/telegram-mcp-worker?style=flat-square)](https://github.com/EngDawood/telegram-mcp-worker/stargazers)
[![License](https://img.shields.io/github/license/EngDawood/telegram-mcp-worker?style=flat-square)](LICENSE)
[![Bot API](https://img.shields.io/badge/Telegram%20Bot%20API-10.2-26A5E4?style=flat-square&logo=telegram)](https://core.telegram.org/bots/api)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?style=flat-square&logo=cloudflare)](https://workers.cloudflare.com)

</div>

186 Bot API methods (all of v10.2, plus setMySettings from v10.5; the remaining v10.3–v10.5 methods are not yet covered) with Zod validation, token masking, tool annotations, and zero bloat (3 dependencies) — served over stateless Streamable HTTP. The same Worker also receives bot updates through a built-in webhook endpoint, so one deployment covers both sending and receiving. The live deployment runs in [meta-mode](#meta-mode): the 196 tools collapse to 12, saving ~99% of the context tokens the tool definitions used to take.

**Live deployment:** `https://telegram-mcp-worker.engdawood.workers.dev`

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/` or `/health` | GET | Plain-text status check |
| `/mcp` | POST | MCP endpoint (Streamable HTTP, stateless) |
| `/webhook` | POST | Telegram webhook receiver for bot updates |
| `/webhook` | GET | Webhook endpoint status check |

## What this fork adds

- **Worker entry point** (`src/worker.ts`) — the original MCP server served
  over Streamable HTTP on Cloudflare Workers, a fresh server per request.
- **Webhook receiver** (`POST /webhook`) — acknowledges updates and writes
  them to the Worker log (Cloudflare observability / `wrangler tail`),
  optionally verified with Telegram's secret-token header.
- **Token auth for `/mcp`** — when `MCP_AUTH_TOKEN` is set, clients must
  send the token in any form their connector supports:
  `Authorization: Bearer <MCP_AUTH_TOKEN>`, `x-api-key: <MCP_AUTH_TOKEN>`,
  `api-key: <MCP_AUTH_TOKEN>` or `?token=<MCP_AUTH_TOKEN>` in the URL
  (same token, four options; headers preferred — URLs get logged).
- **GitHub-connected deployment** — pushes to `main` deploy automatically
  from the Cloudflare dashboard.
- **Local-file uploads** — `POST /upload` accepts a curl multipart file
  (`-F document=@/path/to/file.zip`, up to 50 MB), and `telegram_call` file
  fields accept a `{base64, filename, content_type}` object (up to 20 MB).
  A bare local path string is rejected with instructions instead of
  Telegram's opaque "invalid file HTTP URL specified" error.

Everything else — the tool registry with Zod validation, rate limiting,
circuit breaker, retry with backoff, token masking, meta-mode and the
`telegram_format` helper — is inherited from the original project (see the
fork notice at the end).

## Connect an MCP client

Point any MCP client at the hosted endpoint:

```json
{
  "mcpServers": {
    "telegram": {
      "url": "https://telegram-mcp-worker.engdawood.workers.dev/mcp",
      "headers": {
        "Authorization": "Bearer <your MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

## Meta-mode

The live deployment runs in meta-mode (`TELEGRAM_META_MODE=true` in
`wrangler.toml` under `[vars]`). Instead of one MCP tool per Bot API method
(196 tools, each carrying its full input schema), the server exposes only 12
tools — `telegram_find`, `telegram_call`, `telegram_format`,
`download_file`, `get_message_file`, `get_upload_link`, `list_chats`,
`telegraph_read`, `telegraph_write` and the TRAIL tools (`get_trail`,
`mark_trail`, `get_trail_stats`) — which saves ~99% of the context tokens
the tool definitions used to take. The full Bot API is still available
through the two meta-tools:

1. `telegram_find` — search methods by keyword, e.g.
   `{"query": "webhook"}` finds `setWebhook`, `deleteWebhook` and
   `getWebhookInfo` with their parameters.
2. `telegram_call` — call a method by its camelCase Bot API name with a
   `params` object, e.g. `{"method": "getMe"}` or
   `{"method": "sendMessage", "params": {"chat_id": "...", "text": "..."}}`.

To enable it on your own deployment, set `TELEGRAM_META_MODE` to `"true"`
as a plain Variable (not a Secret) — in `wrangler.toml` under `[vars]` or in
the dashboard under Settings → Variables — and redeploy. Remove it (or set
it to `"false"`) to go back to the standard 196-tool mode.

## Claude plugin

This repo is also a Claude plugin (and its own plugin marketplace). In
Claude Code:

```text
/plugin marketplace add EngDawood/telegram-mcp-worker
/plugin install telegram-mcp-worker@telegram-mcp-worker
```

The plugin registers the hosted MCP server from `.mcp.json`. Export your
token first so Claude can expand it:

```bash
export MCP_AUTH_TOKEN=<your MCP_AUTH_TOKEN>
```

To deploy and use your own Worker instead, change the `url` in `.mcp.json`
to your deployment.

The plugin also ships a skill at
[`skills/telegram-mcp-worker/SKILL.md`](skills/telegram-mcp-worker/SKILL.md)
(linked from `.claude/skills/`), which teaches the agent the working rules
above: verify with `telegram_call` (`getMe`), ask `telegram_format` before complex payloads,
and work within the Worker limits.

## Deploy your own

### Option A — Cloudflare dashboard (GitHub-connected)

1. Fork or clone this repo to your GitHub account.
2. In the Cloudflare dashboard: **Workers & Pages → Create → Import a
   repository** and pick the repo. Pushes to `main` now deploy
   automatically.
3. Add the secrets below under **Settings → Variables and Secrets**.

### Option B — Wrangler

```bash
npm install
npx wrangler secret put TELEGRAM_BOT_TOKEN   # from @BotFather
npx wrangler secret put MCP_AUTH_TOKEN       # bearer token for /mcp
npx wrangler secret put WEBHOOK_SECRET       # webhook verification token
npm run worker:deploy
```

### Secrets

| Secret | Required | Purpose |
|--------|:---:|---------|
| `TELEGRAM_BOT_TOKEN` | Yes | Bot token from [@BotFather](https://t.me/BotFather) |
| `MCP_AUTH_TOKEN` | Recommended | Token clients must send to `POST /mcp` as `Authorization: Bearer`, `x-api-key`, `api-key` or `?token=`. Without it the endpoint is open. |
| `WEBHOOK_SECRET` | Optional | When set, `POST /webhook` only accepts updates whose `X-Telegram-Bot-Api-Secret-Token` header matches it. Register the same value as the `setWebhook` `secret_token`. |

Optional plain variables (`TELEGRAM_DEFAULT_CHAT_ID`,
`TELEGRAM_DEFAULT_THREAD_ID`, `TELEGRAM_META_MODE` and the tuning knobs) are
documented in `src/config.ts`; `TELEGRAM_META_MODE` is covered in
[Meta-mode](#meta-mode) above.

## Uploading local files

A local path string (`"/tmp/report.zip"`, `"file:///tmp/report.zip"`) can
never work through `telegram_call` on the Worker: the Worker cannot read
your disk, and Telegram treats a string file field as a `file_id` or URL.
The bytes have to travel in the request.

**`get_upload_link` — for agents with a shell (up to 50 MB).** The tool takes
`chat_id`, `type` and `caption` and returns a curl command with a signed URL,
so the agent never needs `MCP_AUTH_TOKEN`. The link works for that chat only
and expires after 15 minutes. It requires `MCP_AUTH_TOKEN` to be set on the
Worker. The agent's sandbox must be allowed to reach the Worker's host.

Two other routes:

**curl — upload by local path (up to 50 MB):**

```bash
curl -X POST https://telegram-mcp-worker.engdawood.workers.dev/upload \
  -H "Authorization: Bearer <MCP_AUTH_TOKEN>" \
  -F chat_id=-1004491533337 \
  -F caption="CNE 322 - Solar Tracker Lab Project" \
  -F document=@/tmp/cne322/zipout/CNE322_SolarTracker.zip
```

The file field name picks the method (`document`→`sendDocument`,
`photo`→`sendPhoto`, `video`→`sendVideo`, `audio`→`sendAudio`,
`voice`→`sendVoice`, `animation`→`sendAnimation`, `sticker`→`sendSticker`,
`video_note`→`sendVideoNote`); an explicit `method` field may override it
within that allowlist. Other fields (`caption`, `parse_mode`, …) pass
through to Telegram, and extra file parts (`thumbnail=@thumb.jpg`) ride
along. Auth is the same `MCP_AUTH_TOKEN` as `/mcp` (Bearer or `x-api-key`
header) and is required — without the secret set, `/upload` stays closed.
The reply is Telegram's JSON (`{"ok":true,"result":{...}}`).

**telegram_call — base64 object (up to 20 MB of file), for MCP-only agents:**

```json
{
  "method": "sendDocument",
  "params": {
    "chat_id": "-1004491533337",
    "caption": "CNE 322 - Solar Tracker Lab Project",
    "document": {
      "base64": "<output of: base64 -w0 CNE322_SolarTracker.zip>",
      "filename": "CNE322_SolarTracker.zip",
      "content_type": "application/zip"
    }
  }
}
```

The same object works for every file field and inside InputMedia
(`media[].media`, `thumbnail`, `cover`); a `data:<mime>;base64,...` string
is accepted too. The 20 MB cap exists because base64 inflates the JSON
request by a third — bigger files go through curl or an https URL.
`file_id` and https URL strings keep working as before, and absolute local
paths still work in the stdio build, where the server shares your disk.
Agents can ask `telegram_format` for the `upload` topic to get these
instructions in-band.

## Webhook

Register the webhook through the MCP server itself by calling `setWebhook`
through `telegram_call` (in standard mode the same call is the `set_webhook`
tool):

```json
{
  "method": "setWebhook",
  "params": {
    "url": "https://<your-worker>.workers.dev/webhook",
    "secret_token": "<same value as the WEBHOOK_SECRET secret>",
    "allowed_updates": ["my_chat_member", "message", "edited_message", "channel_post", "edited_channel_post", "callback_query", "inline_query"]
  }
}
```

Notes:

- While a webhook is registered, Telegram rejects `get_updates` calls.
  Call `telegram_call` with `deleteWebhook` to go back to polling.
- `telegram_call` with `getWebhookInfo` shows the registered URL, pending update count and
  the last delivery error, if any.
- The receiver currently logs updates; it does not reply to messages.

## Local development

```bash
npm install
npm run worker:dev    # wrangler dev — Worker build on localhost
npm run build         # tsc — also builds the original stdio server
npm test              # vitest
npm run typecheck
```

Create a `.dev.vars` file (git-ignored) with the same secret names for
local runs.

The original stdio build is unchanged and still available:

```bash
npm run build && npm start
```

## From source

The original stdio build still runs locally from source:

```bash
git clone https://github.com/EngDawood/telegram-mcp-worker.git
cd telegram-mcp-worker
npm install
npm run build
TELEGRAM_BOT_TOKEN=<your bot token> npm start
```

To run the Worker build locally from the same checkout instead:

```bash
npm run worker:dev
```

Put the secrets in a `.dev.vars` file first (see Local development above).

## Limitations on Workers

Features of the original Node build that rely on a local filesystem return
errors on Workers:

- Uploading by bare local path string — the Worker has no access to your
  filesystem. Use `POST /upload` with curl or a `{base64, filename}` object
  instead (see [Uploading local files](#uploading-local-files)); sending by
  `file_id` or URL works as before
- Mirroring URL media to disk

The TRAIL log (`mark_trail`, `get_trail`, `get_trail_stats`) is kept in the
same `FILES` R2 bucket, one JSONL object per month under `trail/`. Without the
bucket these tools return an error. To log a post as it is sent, add
`"_trail": {"content_id": "...", "requester": "..."}` to the `telegram_call`
params.

## Telegraph pages

`telegraph_read` returns any public telegra.ph page as Markdown;
`telegraph_write` creates a page from Markdown or replaces one it created. This
is [Telegraph's own API](https://telegra.ph/api), not the Bot API.

No setup is needed when the `FILES` bucket is bound: the first write creates a
Telegraph account and keeps its token there as `telegraph/token`. Keep that
object, because without it those pages can no longer be edited. To use an
account you already have, set its token instead:
`wrangler secret put TELEGRAPH_ACCESS_TOKEN`.

Pages are public and cannot be deleted, only overwritten. A page holds 64 KB,
and images must be https URLs.

## Temporary file storage

`download_file` and `get_message_file` need somewhere to put the file. On
Workers that is an R2 bucket bound as `FILES` (already declared in
`wrangler.toml`):

```bash
wrangler r2 bucket create telegram-mcp-files
```

```bash
wrangler r2 bucket lifecycle add telegram-mcp-files expire-tmp tmp/ --expire-days 1
```

Both tools then return a download URL served by the Worker at
`GET /files/<uuid>/<name>`. The URL needs no auth header — the random
UUID is the secret — and stops working after `FILES_TTL_SECONDS`
(default 3600). The lifecycle rule removes files nobody fetched. Without
the binding the tools return the `file_id` and a clear error instead of a
URL.

`get_message_file` exists because the Bot API cannot read a message by
ID. Given a message `link` (`https://t.me/c/1234567890/150`), or a
`from_chat_id` and `message_id`, it forwards the
message silently to a scratch chat (default: `TELEGRAM_DEFAULT_CHAT_ID`),
reads the `file_id`, deletes the forwarded copy and downloads the file.

## Listing the bot's chats

The Bot API has no method that lists a bot's chats, so `list_chats` returns
the ones the Worker has seen, stored under `chats/` in the `FILES` bucket:

- any chat a call succeeded on (sending to it, or `getChat`)
- any chat in a webhook update, when `WEBHOOK_SECRET` is set. Include
  `my_chat_member` in `allowed_updates` to catch the bot being added.

Channels the bot joined earlier are missing until one of these happens. To
add one now, call `getChat` with its `@username` or ID. Each listed channel
or group is checked live for the bot's status and, in channels, `can_post`.

## Architecture

```text
MCP client ──POST /mcp (Bearer)──▶ Worker ──fetch──▶ api.telegram.org
Telegram   ──POST /webhook───────▶ Worker ──▶ update written to Worker log
```

- **Stateless per request.** Each `POST /mcp` builds a fresh MCP server on
  a web-standard Streamable HTTP transport with JSON responses. No session
  state is kept between requests, which is what makes the design fit
  Workers.
- **One server builder, two transports.** `buildServer(config)` in
  `src/mcp/server.ts` assembles the MCP server and the Telegram client from the
  configuration; the Worker entry (`src/worker.ts`) and the original stdio
  entry (`src/index.ts`) both use it unchanged.
- **Declarative tool registry.** All 186 Bot API methods are defined as
  data — name, Bot API endpoint, Zod input schema — and served by one
  generic handler, alongside the `telegram_format` helper, `download_file`,
  `get_message_file`, `get_upload_link`, `list_chats`, the Telegraph tools and the TRAIL tools. With `TELEGRAM_META_MODE=true` the registry
  collapses into two meta-tools (`telegram_find` / `telegram_call`), plus
  `telegram_format`, `download_file`, `get_message_file`, `get_upload_link`,
  `list_chats`, `telegraph_read`, `telegraph_write` and the TRAIL tools — 12 tools in total on the live deployment.
- **Telegram client.** A plain `fetch`-based Bot API client
  (`src/telegram/telegram-client.ts`) with global and per-chat rate limiting, a
  circuit breaker and retry with backoff. It also masks the bot token in
  every response and error.
- **Configuration.** `loadConfig` in `src/core/config.ts` maps the Worker's
  secrets/vars (or environment variables in the stdio build) into one
  validated config object.
- **Webhook path.** `POST /webhook` verifies the secret-token header when
  `WEBHOOK_SECRET` is set, writes the update JSON to the Worker log and
  acknowledges immediately with `{"ok": true}`.

| Path | What it is |
|------|------------|
| `src/worker.ts` | Cloudflare Worker entry: `/mcp`, `/webhook`, `/health` |
| `src/mcp/` | MCP server: `server.ts`, `method-registry.ts`, `formats.ts`, `methods/` |
| `src/telegram/` | `telegram-client.ts`, the Bot API client |
| `src/core/` | `config.ts`, `rate-limiter.ts`, `circuit-breaker.ts` |
| `src/telegraph/` | Telegraph (telegra.ph) client and Markdown conversion |
| `src/trail/` | TRAIL protocol: `trail.ts`, `trail-storage.ts` (file or R2), `post-log.ts` |
| `src/index.ts` | Original stdio entry point |
| `src/config.ts` | Environment/secrets loading and tuning knobs |
| `docs/` | Documentation: `project/` (this codebase), `bot-api/` (official docs mirror), `history/` |

## License

MIT — see [LICENSE](LICENSE).

---

## Acknowledgments

This project is a fork of
[timoncool/telegram-api-mcp](https://github.com/timoncool/telegram-api-mcp)
(based on commit `34af6ba`), and it would not exist without the original
author's work. All credit for the original MCP server — the tool registry
covering the full Telegram Bot API and the stdio build — goes to
[@timoncool](https://github.com/timoncool). Thank you for building it and
for releasing it under the MIT license, which is preserved in
[LICENSE](LICENSE). This fork only adds the Cloudflare Worker conversion
(`src/worker.ts`), the `/webhook` receiver, and the deployment setup used
to run it at `telegram-mcp-worker.engdawood.workers.dev`.

> **This fork (`telegram-mcp-worker`)** converts the server below to a
> **Cloudflare Worker**: the full Bot API served over stateless
> Streamable HTTP at `POST /mcp` (`src/worker.ts`). Based on
> [timoncool/telegram-api-mcp](https://github.com/timoncool/telegram-api-mcp)
> @ `34af6ba` (MIT — see LICENSE).
