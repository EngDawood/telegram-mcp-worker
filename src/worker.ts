/**
 * Cloudflare Worker entry point.
 *
 * Exposes the same MCP server as the stdio build (src/index.ts) over
 * stateless Streamable HTTP at POST /mcp, plus a curl-friendly multipart
 * POST /upload for local files, using the SDK's web-standard
 * transport. A fresh server is built per request; no session state is kept.
 *
 * Secrets (wrangler secret put / .dev.vars):
 *   TELEGRAM_BOT_TOKEN  — required, from @BotFather
 *   MCP_AUTH_TOKEN      — optional; when set, clients must send the token
 *                         in one of: `Authorization: Bearer <MCP_AUTH_TOKEN>`,
 *                         `x-api-key: <MCP_AUTH_TOKEN>`,
 *                         `api-key: <MCP_AUTH_TOKEN>` or the URL query
 *                         `?token=<MCP_AUTH_TOKEN>` (same token, any form
 *                         the client supports).
 *   WEBHOOK_SECRET      — optional; when set, POST /webhook only accepts
 *                         updates whose `X-Telegram-Bot-Api-Secret-Token`
 *                         header matches (register the same value as the
 *                         setWebhook secret_token).
 *
 * Bindings:
 *   FILES               — optional R2 bucket. When bound, download_file and
 *                         get_message_file store files there and return a
 *                         short-lived URL served at GET /files/<key>
 *                         (lifetime: FILES_TTL_SECONDS, default 3600).
 *                         Also holds the known-chats list for list_chats.
 *
 * Webhook: point the bot's webhook at POST /webhook on this worker (via the
 * set_webhook MCP tool). Updates are written to the worker log (Workers
 * observability / wrangler tail). While a webhook is set, get_updates
 * returns an error on Telegram's side, so delete the webhook first if you
 * want to poll again.
 * Optional vars: TELEGRAM_DEFAULT_CHAT_ID, TELEGRAM_DEFAULT_THREAD_ID,
 * TELEGRAM_META_MODE ("true" = 2 meta-tools instead of all methods), and the
 * TELEGRAM_* tuning knobs documented in src/config.ts.
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { loadConfig } from "./core/config.js";
import { buildServer } from "./mcp/server.js";
import { TelegramClient, TelegramApiError, FileAttachment } from "./telegram/telegram-client.js";
import { R2BucketLike, R2FileStore, parseTtl, serveStoredFile } from "./core/file-store.js";
import { R2ChatStore, chatFromUpdate } from "./core/chat-store.js";
import { R2TrailStorage } from "./trail/trail-storage.js";
import { r2Token } from "./telegraph/client.js";
import { UploadTicket, signUploadTicket, verifyUploadTicket } from "./core/upload-ticket.js";

export interface Env {
  TELEGRAM_BOT_TOKEN?: string;
  MCP_AUTH_TOKEN?: string;
  WEBHOOK_SECRET?: string;
  /** Optional R2 bucket for temporary files (download_file, get_message_file). */
  FILES?: R2BucketLike;
  /** Lifetime of a temporary file URL in seconds (default 3600). */
  FILES_TTL_SECONDS?: string;
  [key: string]: string | R2BucketLike | undefined;
}

/**
 * A request is authorized when it carries the MCP_AUTH_TOKEN in any of the
 * credential forms MCP clients commonly support: Bearer authorization, the
 * `x-api-key` or `api-key` headers, or a `?token=` query parameter (for
 * URL-only clients; headers are preferred because URLs get logged). Header
 * names are case-insensitive (Headers normalizes them); the token value
 * must match exactly.
 */
function isAuthorized(request: Request, token: string): boolean {
  if (request.headers.get("authorization") === `Bearer ${token}`) return true;
  if (request.headers.get("x-api-key") === token) return true;
  if (request.headers.get("api-key") === token) return true;
  if (new URL(request.url).searchParams.get("token") === token) return true;
  return false;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** File field name → Bot API method, for the curl /upload endpoint. */
const UPLOAD_FIELD_METHODS: Record<string, string> = {
  document: "sendDocument",
  photo: "sendPhoto",
  video: "sendVideo",
  audio: "sendAudio",
  voice: "sendVoice",
  animation: "sendAnimation",
  sticker: "sendSticker",
  video_note: "sendVideoNote",
};

/** Telegram's multipart ceiling; also the /upload cap. */
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/**
 * POST /upload — the curl-friendly local-file front door.
 *
 * A bare local path string can never work through telegram_call: this Worker
 * cannot read the caller's disk, and Telegram treats a string file field as a
 * file_id or URL. So the bytes travel in the request, Bot-API style:
 *
 *   curl -X POST https://<worker>/upload \
 *     -H "Authorization: Bearer <MCP_AUTH_TOKEN>" \
 *     -F chat_id=-1004491533337 -F caption="..." \
 *     -F document=@/tmp/cne322/zipout/CNE322_SolarTracker.zip
 *
 * The file field name picks the method (document→sendDocument, photo→sendPhoto,
 * …); an explicit `method` field may override it but only within that allowlist.
 * Other string fields pass through to Telegram. Extra file parts (thumbnail,
 * cover) are forwarded as-is. Auth is the same MCP_AUTH_TOKEN as /mcp, and it
 * is REQUIRED here: without a configured token the endpoint stays closed
 * rather than becoming an open relay to the bot.
 *
 * Alternatively `?ticket=` (from the get_upload_link tool) replaces the token.
 * A ticket fixes the chat, file field and caption, so form text is ignored.
 */
async function handleUpload(request: Request, env: Env): Promise<Response> {
  if (!env.MCP_AUTH_TOKEN) {
    return json(
      { ok: false, error: "upload_disabled", message: "Set the MCP_AUTH_TOKEN secret to enable POST /upload." },
      503
    );
  }
  const rawTicket = new URL(request.url).searchParams.get("ticket");
  let ticket: UploadTicket | null = null;
  if (rawTicket !== null) {
    ticket = await verifyUploadTicket(rawTicket, env.MCP_AUTH_TOKEN);
    if (!ticket) {
      return json(
        { ok: false, error: "invalid_ticket", message: "Upload link is invalid or expired. Call get_upload_link again." },
        401
      );
    }
  } else if (!isAuthorized(request, env.MCP_AUTH_TOKEN)) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  if (request.method !== "POST") {
    return json({ ok: false, error: "method_not_allowed", message: "POST multipart/form-data to /upload." }, 405);
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return json(
      { ok: false, error: "invalid_form", message: "Expected multipart/form-data, e.g. curl -F document=@file.zip -F chat_id=<id>." },
      400
    );
  }

  const params: Record<string, unknown> = { ...ticket?.params };
  const attachments = new Map<string, FileAttachment>();
  const primaryFields: string[] = [];
  let explicitMethod: string | undefined;

  for (const [name, value] of form.entries()) {
    if (typeof value === "string") {
      if (ticket) continue;
      if (name === "method") explicitMethod = value;
      else params[name] = value;
      continue;
    }
    // File part. Never log its contents or name beyond what Telegram returns.
    const cap = Math.min(
      MAX_UPLOAD_BYTES,
      parseInt(typeof env.TELEGRAM_MAX_FILE_SIZE === "string" ? env.TELEGRAM_MAX_FILE_SIZE : "", 10) || MAX_UPLOAD_BYTES
    );
    if (value.size > cap) {
      return json(
        {
          ok: false,
          error: "file_too_large",
          message: `${name} is ${(value.size / 1048576).toFixed(1)} MB — the upload limit is ${Math.round(cap / 1048576)} MB (Telegram accepts at most 50 MB).`,
        },
        413
      );
    }
    attachments.set(name, { blob: value, filename: value.name || name });
    if (name in UPLOAD_FIELD_METHODS) primaryFields.push(name);
  }

  if (primaryFields.length === 0) {
    return json(
      {
        ok: false,
        error: "missing_file",
        message:
          "No file part found. Attach one with curl -F document=@/path/to/file " +
          `(field names: ${Object.keys(UPLOAD_FIELD_METHODS).join(", ")}).`,
      },
      400
    );
  }
  if (primaryFields.length > 1) {
    return json(
      { ok: false, error: "multiple_files", message: `Send one primary file per request, got: ${primaryFields.join(", ")}.` },
      400
    );
  }

  const field = primaryFields[0];
  if (ticket && ticket.field !== field) {
    return json(
      { ok: false, error: "field_mismatch", message: `This upload link expects -F ${ticket.field}=@/path/to/file, got "${field}".` },
      400
    );
  }
  const method = explicitMethod ?? UPLOAD_FIELD_METHODS[field];
  if (!Object.values(UPLOAD_FIELD_METHODS).includes(method)) {
    return json(
      {
        ok: false,
        error: "method_not_allowed",
        message: `method must be one of: ${Object.values(UPLOAD_FIELD_METHODS).join(", ")}.`,
      },
      400
    );
  }
  if (UPLOAD_FIELD_METHODS[field] !== method) {
    return json(
      {
        ok: false,
        error: "method_field_mismatch",
        message: `File field "${field}" is for ${UPLOAD_FIELD_METHODS[field]}, not ${method}. Rename the field to match.`,
      },
      400
    );
  }

  if (!params.chat_id && !env.TELEGRAM_DEFAULT_CHAT_ID) {
    return json(
      { ok: false, error: "missing_chat_id", message: "chat_id is required: curl -F chat_id=<id>." },
      400
    );
  }

  let config;
  try {
    config = loadConfig(env as Record<string, string | undefined>);
  } catch (error) {
    return json({ ok: false, error: "server_misconfigured", message: (error as Error).message }, 500);
  }

  const client = new TelegramClient(config, env.FILES && new R2ChatStore(env.FILES));
  try {
    const result = await client.uploadWithAttachments(method, params, attachments);
    return json({ ok: true, result });
  } catch (error) {
    if (error instanceof TelegramApiError) {
      const status = error.statusCode && error.statusCode >= 400 && error.statusCode < 600
        ? error.statusCode
        : 502;
      return json({ ok: false, error_code: error.statusCode ?? status, description: error.message }, status);
    }
    return json({ ok: false, error: "upload_failed", message: (error as Error).message }, 502);
  } finally {
    client.destroy();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response(
        "telegram-api-mcp worker is running. MCP endpoint: POST /mcp\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } }
      );
    }

    if (url.pathname === "/webhook") {
      if (request.method === "GET") {
        return new Response(
          "telegram webhook endpoint is active. Telegram delivers updates via POST.\n",
          { headers: { "content-type": "text/plain; charset=utf-8" } }
        );
      }
      if (request.method !== "POST") {
        return json({ error: "method_not_allowed" }, 405);
      }
      if (env.WEBHOOK_SECRET) {
        if (request.headers.get("x-telegram-bot-api-secret-token") !== env.WEBHOOK_SECRET) {
          return json({ error: "unauthorized" }, 401);
        }
      }
      let update: unknown;
      try {
        update = await request.json();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      // v1 receiver: acknowledge fast and keep the update in the worker log
      // (visible in the Cloudflare dashboard observability / wrangler tail).
      console.log("telegram_update", JSON.stringify(update));
      // Only trust updates proven to come from Telegram; a storage failure must
      // not make Telegram redeliver the update.
      if (env.FILES && env.WEBHOOK_SECRET) {
        try {
          const chat = chatFromUpdate(update);
          if (chat) await new R2ChatStore(env.FILES).remember(chat);
        } catch (error) {
          console.error("chat_store_failed", (error as Error).message);
        }
      }
      return json({ ok: true });
    }

    if (url.pathname === "/upload") {
      return handleUpload(request, env);
    }

    const fileTtl = parseTtl(env.FILES_TTL_SECONDS);
    const fileResponse = await serveStoredFile(request, env.FILES, fileTtl);
    if (fileResponse) return fileResponse;

    if (url.pathname !== "/mcp") {
      return json({ error: "not_found" }, 404);
    }

    if (env.MCP_AUTH_TOKEN) {
      if (!isAuthorized(request, env.MCP_AUTH_TOKEN)) {
        return json({ error: "unauthorized" }, 401);
      }
    }

    let config;
    try {
      config = loadConfig(env as Record<string, string | undefined>);
    } catch (error) {
      return json({ error: "server_misconfigured", message: (error as Error).message }, 500);
    }

    const secret = env.MCP_AUTH_TOKEN;
    const { server, client } = buildServer(config, {
      noLocalFs: true,
      chatStore: env.FILES ? new R2ChatStore(env.FILES) : undefined,
      trailStorage: env.FILES ? new R2TrailStorage(env.FILES) : undefined,
      telegraphToken: env.FILES ? r2Token(env.FILES) : undefined,
      createUploadLink: secret
        ? async (ticket) => `${url.origin}/upload?ticket=${await signUploadTicket(ticket, secret)}`
        : undefined,
      fileStore: env.FILES ? new R2FileStore(env.FILES, url.origin, fileTtl) : undefined,
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
      enableJsonResponse: true,
    });

    try {
      await server.connect(transport);
      return await transport.handleRequest(request);
    } finally {
      client.destroy();
      await server.close().catch(() => undefined);
    }
  },
};
