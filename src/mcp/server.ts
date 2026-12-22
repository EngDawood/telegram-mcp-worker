import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { Config } from "../core/config.js";
import { TelegramClient, TelegramApiError } from "../telegram/telegram-client.js";
import { MethodDef, buildZodSchema } from "./method-registry.js";
import { allMethods, searchMethods, findMethodByApiName, findMethodByToolName } from "./methods/index.js";
import { CircuitOpenError } from "../core/circuit-breaker.js";
import { registerTelegraphTools } from "./telegraph-tools.js";
import { TelegraphClient, TokenSource, configuredToken } from "../telegraph/client.js";
import { FORMATS, findFormat, formatIndex } from "./formats.js";
import { Trail } from "../trail/trail.js";
import { FileTrailStorage, TrailStorage, UnavailableTrailStorage } from "../trail/trail-storage.js";
import { FileStore, sanitizeFileName } from "../core/file-store.js";
import { ChatStore, KnownChat } from "../core/chat-store.js";
import { UploadTicket, UPLOAD_TICKET_TTL_SECONDS } from "../core/upload-ticket.js";

export interface ServerOptions {
  /** Where downloaded files go when there is no local filesystem (Worker + R2). */
  fileStore?: FileStore;
  /** True on runtimes without a local filesystem (the Worker). */
  noLocalFs?: boolean;
  /** Chats the bot has been seen in; enables list_chats. */
  chatStore?: ChatStore;
  /** Where the TRAIL log is kept; a local file when omitted. */
  trailStorage?: TrailStorage;
  /** Where the Telegraph token comes from when none is configured. */
  telegraphToken?: TokenSource;
  /** Turns a ticket into a token-free upload URL; enables get_upload_link. */
  createUploadLink?: (ticket: UploadTicket) => Promise<string>;
}

/** Pre-built Zod schemas for all methods (built once, reused on every call). */
const schemaCache = new Map<string, ReturnType<typeof buildZodSchema>>();

/** Module-level TRAIL instance for auto-logging in callTelegram. */
let trailInstance: Trail | null = null;

function getSchema(
  method: MethodDef,
  defaultChatId?: string
): ReturnType<typeof buildZodSchema> {
  const cacheKey = defaultChatId ? `${method.apiMethod}:default-chat` : method.apiMethod;
  let schema = schemaCache.get(cacheKey);
  if (!schema) {
    schema = buildZodSchema(method.params, { defaultChatId });
    schemaCache.set(cacheKey, schema);
  }
  return schema;
}

/** Build a fully-registered MCP server + its Telegram client (transport-agnostic). */
export function buildServer(
  config: Config,
  options: ServerOptions = {}
): { server: McpServer; client: TelegramClient } {
  const client = new TelegramClient(config, options.chatStore);

  const server = new McpServer({
    name: "telegram-api-mcp",
    version: "0.1.0",
  });

  log("info", `Starting server in ${config.metaMode ? "meta" : "standard"} mode with ${allMethods.length} methods`);

  if (config.metaMode) {
    registerMetaTools(server, client, config, Boolean(options.createUploadLink));
  } else {
    registerAllTools(server, client, config);
  }

  registerFormatTool(server);
  trailInstance = registerTrailTools(server, options);
  registerDownloadTools(server, client, config, options);
  registerTelegraphTools(server, new TelegraphClient(
    (!config.telegraphToken && options.telegraphToken) || configuredToken(config.telegraphToken)
  ));
  if (options.createUploadLink) registerUploadLinkTool(server, config, options.createUploadLink);
  if (options.chatStore) registerListChatsTool(server, client, config, options.chatStore);

  return { server, client };
}

export async function startServer(config: Config): Promise<void> {
  const { server, client } = buildServer(config);

  const shutdown = () => {
    client.destroy();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// ─── Standard Mode ──────────────────────────────────────────────────────

function registerAllTools(server: McpServer, client: TelegramClient, config: Config): void {
  for (const method of allMethods) {
    const zodSchema = getSchema(method, config.defaultChatId);

    const annotations = method.annotations || { destructiveHint: false };

    server.tool(
      method.toolName,
      method.description,
      zodSchema.shape,
      annotations,
      async (params) => {
        return callTelegram(client, method, params as Record<string, unknown>);
      }
    );
  }
}

// ─── Meta Mode ──────────────────────────────────────────────────────────

/** Descriptions name sibling tools (send_photo); telegram_call only takes sendPhoto. */
const withApiNames = (text: string): string =>
  text.replace(/\b[a-z]+(?:_[a-z]+)+\b/g, (name) => findMethodByToolName(name)?.apiMethod ?? name);

function registerMetaTools(server: McpServer, client: TelegramClient, config: Config, hasUploadLink: boolean): void {
  server.tool(
    "telegram_find",
    "Search Telegram Bot API methods by keyword. Returns matching methods with their parameters; pass the method name to telegram_call. Use this to discover available methods before calling them.",
    {
      query: z.string().optional().describe("Search words, all must match (e.g. 'send photo', 'ban', 'poll', 'sticker')"),
      category: z.string().optional().describe("Filter by category: messages, media, polls, chat, members, invite, forum, stickers, inline, payments, business, stories, gifts, games, bot, updates, editing, forwarding, managed_bots, passport, other"),
    },
    async (params) => {
      let results = params.query ? searchMethods(params.query) : allMethods;

      if (params.category) {
        results = results.filter((m) => m.category === params.category);
      }

      if (results.length === 0) {
        return { content: [{ type: "text" as const, text: "No methods found. Every word must match; try fewer or different words." }] };
      }

      const text = results
        .slice(0, 20)
        .map((m) => {
          const required = m.params.filter((p) => p.required).map((p) => p.name);
          const optional = m.params.filter((p) => !p.required).map((p) => p.name).slice(0, 5);
          return [
            `**${m.apiMethod}** [${m.category}]`,
            `  ${withApiNames(m.description)}`,
            `  Required: ${required.join(", ") || "none"}`,
            `  Optional: ${optional.join(", ")}${m.params.filter((p) => !p.required).length > 5 ? " ..." : ""}`,
            `  Returns: ${m.returns}`,
          ].join("\n");
        })
        .join("\n\n");

      return {
        content: [{
          type: "text" as const,
          text: `Found ${results.length} method(s):\n\n${text}${results.length > 20 ? `\n\n... and ${results.length - 20} more. Narrow your search.` : ""}`,
        }],
      };
    }
  );

  server.tool(
    "telegram_call",
    "Call any Telegram Bot API method. Use telegram_find first to discover method names and required parameters. " +
      (hasUploadLink
        ? "To send a LOCAL file of any size, call get_upload_link and run the curl command it returns. " +
          "File fields here take an https URL, a file_id, or, for files under about 10 KB when you have no shell, " +
          "{\"base64\": \"...\", \"filename\": \"...\"}."
        : "File fields take an https URL, a file_id, or a local path when this server runs on the same machine. " +
          "See telegram_format topic 'upload'.") +
      " To log a post in TRAIL, add _trail: {content_id, requester} to params.",
    {
      method: z.string().describe("API method name (e.g. sendMessage, banChatMember)"),
      params: z.record(z.unknown()).optional().describe("Method parameters as JSON object"),
    },
    async (args) => {
      const methodDef = findMethodByApiName(args.method);
      if (!methodDef) {
        return {
          content: [{ type: "text" as const, text: `Unknown method: "${args.method}". Use telegram_find to search for the correct method name. Method names are camelCase (e.g. sendMessage, not send_message).` }],
          isError: true,
        };
      }

      return executeMethod(client, methodDef, (args.params || {}) as Record<string, unknown>, config.defaultChatId);
    }
  );
}

// ─── Formats ───────────────────────────────────────────────────────────

/**
 * A JSON Schema can say `rich_message: object`; it cannot teach an agent what a rich
 * post is or how its markdown works. This tool answers that question before anything
 * is sent, so a malformed post never reaches a channel to find out.
 */
function registerFormatTool(server: McpServer): void {
  server.tool(
    "telegram_format",
    "Ask what shape a structured Telegram parameter must have BEFORE sending. Call this whenever you " +
      "are about to build a rich post, an album, a keyboard, or a poll and are not certain of the exact " +
      "syntax. Topics: " + FORMATS.map((f) => f.topic).join(", ") + ". Omit the topic to list them all. " +
      "For a post longer than a 1024-character caption, ask for 'rich_message'.",
    {
      topic: z.string().optional().describe(
        "Format to explain — a topic ('rich_message', 'media', 'reply_markup', 'poll'), a tool name " +
        "('send_rich_message', 'send_media_group'), or plain wording ('long post', 'table', 'album', 'buttons')"
      ),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (params) => {
      if (!params.topic) {
        return { content: [{ type: "text" as const, text: formatIndex() }] };
      }
      const doc = findFormat(params.topic);
      if (!doc) {
        return {
          content: [{ type: "text" as const, text: `No format named "${params.topic}".\n\n${formatIndex()}` }],
          isError: true,
        };
      }
      return {
        content: [{
          type: "text" as const,
          text: `${doc.body}\n\n---\nApplies to: ${doc.applies}`,
        }],
      };
    }
  );

  for (const doc of FORMATS) {
    server.resource(
      `format-${doc.topic}`,
      `telegram://format/${doc.topic}`,
      { description: doc.summary, mimeType: "text/markdown" },
      async (uri) => ({
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: doc.body }],
      })
    );
  }
}

// ─── TRAIL ─────────────────────────────────────────────────────────────

function defaultTrailStorage(options: ServerOptions): TrailStorage {
  // A Worker's filesystem is wiped between requests; never log to it.
  if (options.noLocalFs) return new UnavailableTrailStorage();
  return new FileTrailStorage(join(dirname(fileURLToPath(import.meta.url)), "..", "data", "trail.jsonl"));
}

function registerTrailTools(server: McpServer, options: ServerOptions): Trail {
  const trail = new Trail(options.trailStorage ?? defaultTrailStorage(options), "telegram-mcp");

  server.tool(
    "get_trail",
    "Query the TRAIL content log. Check what content was posted, failed, or skipped across pipelines.",
    {
      content_id: z.string().optional().describe("Filter by content ID (exact or prefix like 'civitai:image:')"),
      action: z.union([z.string(), z.array(z.string())]).optional().describe("Filter by action (posted, failed, skipped, etc.)"),
      requester: z.string().optional().describe("Filter by workflow/task ID"),
      trace_id: z.string().optional().describe("Filter by pipeline trace ID"),
      since: z.string().optional().describe("ISO 8601 timestamp — only entries after this time"),
      limit: z.number().int().min(0).max(500).optional().describe("Max entries, newest first (default: 50, 0 = all)"),
      offset: z.number().int().min(0).optional().describe("Entries to skip for pagination (default: 0)"),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (params) => {
      const { entries, total } = await trail.query({
        content_id: params.content_id,
        action: params.action,
        requester: params.requester,
        trace_id: params.trace_id,
        since: params.since,
        limit: params.limit ?? 50,
        offset: params.offset,
      });
      if (entries.length === 0) {
        return { content: [{ type: "text" as const, text: "No trail entries found." }] };
      }
      const lines = entries.map((e) => {
        const d = e.details ?? {};
        const detailParts = Object.entries(d)
          .filter(([, v]) => typeof v !== "object")
          .map(([k, v]) => `${k}=${v}`);
        const detailStr = detailParts.length ? ` — ${detailParts.join(", ")}` : "";
        return `[${e.timestamp}] ${e.action} ${e.content_id} (req: ${e.requester})${detailStr}`;
      });
      return { content: [{ type: "text" as const, text: `TRAIL Log (${entries.length}/${total}):\n\n${lines.join("\n")}` }] };
    }
  );

  server.tool(
    "mark_trail",
    "Write an entry to the TRAIL content log. Use to explicitly record content actions.",
    {
      content_id: z.string().describe("Content ID in format source:type:id"),
      action: z.string().describe("Action: fetched, selected, posted, failed, skipped"),
      requester: z.string().describe("Workflow/task ID"),
      details: z.record(z.unknown()).optional().describe("Platform-specific data"),
      trace_id: z.string().optional().describe("Pipeline trace ID"),
      tags: z.array(z.string()).optional().describe("Labels for filtering"),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async (params) => {
      await trail.append(params.content_id, params.action, params.requester, {
        details: params.details,
        trace_id: params.trace_id,
        tags: params.tags,
      });
      return { content: [{ type: "text" as const, text: `Trail entry recorded: ${params.action} ${params.content_id} (req: ${params.requester})` }] };
    }
  );

  server.tool(
    "get_trail_stats",
    "Get summary statistics from the TRAIL content log.",
    {
      requester: z.string().optional().describe("Filter by workflow/task ID"),
      since: z.string().optional().describe("ISO 8601 timestamp — only count entries after this"),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (params) => {
      const stats = await trail.stats(params.requester, params.since);
      const actionLines = Object.entries(stats.by_action)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([act, count]) => `  ${act}: ${count}`)
        .join("\n");
      const text = [
        `TRAIL Statistics:`,
        `Total entries: ${stats.total_entries}`,
        `Unique content IDs: ${stats.unique_content_ids}`,
        `First entry: ${stats.first_entry ?? "N/A"}`,
        `Last entry: ${stats.last_entry ?? "N/A"}`,
        `By action:\n${actionLines}`,
      ].join("\n");
      return { content: [{ type: "text" as const, text }] };
    }
  );

  return trail;
}

// ─── Download ───────────────────────────────────────────────────────────

const NO_STORAGE_MESSAGE =
  "No file storage on this deployment: bind an R2 bucket as FILES in wrangler.toml " +
  "(see README, \"Temporary file storage\"). The file_id is still usable in send_* calls.";

/** Media fields of a Message that carry a downloadable file, in lookup order. */
const MEDIA_FIELDS = [
  "document", "video", "animation", "audio", "voice", "video_note", "sticker",
] as const;

/** Pull the downloadable file out of a Message (largest size for photos). */
export function extractMedia(
  message: Record<string, unknown>
): { kind: string; fileId: string; fileName?: string } | null {
  const photo = message.photo;
  if (Array.isArray(photo) && photo.length > 0) {
    const largest = photo[photo.length - 1] as { file_id: string };
    return { kind: "photo", fileId: largest.file_id };
  }
  for (const kind of MEDIA_FIELDS) {
    const media = message[kind] as { file_id?: string; file_name?: string } | undefined;
    if (media?.file_id) return { kind, fileId: media.file_id, fileName: media.file_name };
  }
  return null;
}

/**
 * Split a message link into chat and message ID. Handles private
 * (t.me/c/<id>/<msg>), public (t.me/<name>/<msg>) and topic links
 * (.../<topic>/<msg>); null when it is not a message link.
 */
export function parseMessageLink(link: string): { chatId: string; messageId: number } | null {
  const match =
    /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/(?:c\/(\d+)|(?:s\/)?([A-Za-z]\w{3,}))\/(?:\d+\/)?(\d+)\/?(?:\?([^#]*))?(?:#.*)?$/i
      .exec(link.trim());
  if (!match) return null;
  // ?comment=N points at a message in the linked discussion group, not at this one.
  if (new URLSearchParams(match[4] ?? "").has("comment")) return null;
  return { chatId: match[1] ? `-100${match[1]}` : `@${match[2]}`, messageId: Number(match[3]) };
}

function registerDownloadTools(
  server: McpServer,
  client: TelegramClient,
  config: Config,
  options: ServerOptions
): void {
  const defaultDir = process.env.TELEGRAM_DOWNLOAD_DIR || (process.platform === "win32"
    ? `${process.env.USERPROFILE || "C:\\Users\\user"}\\Downloads\\telegram-mcp`
    : `${process.env.HOME || "/tmp"}/telegram-mcp-downloads`);

  /** The caller's name if given, keeping Telegram's extension when it has none. */
  const pickName = (preferred: string | undefined, telegramName: string): string => {
    if (!preferred) return telegramName;
    const name = sanitizeFileName(preferred);
    const ext = /\.\w+$/.exec(telegramName)?.[0] ?? "";
    return /\.\w+$/.test(name) ? name : name + ext;
  };

  /** Fetch a file and put it wherever this runtime can keep it. */
  const download = async (
    fileId: string,
    destDir?: string,
    preferredName?: string
  ): Promise<Record<string, unknown>> => {
    if (options.fileStore) {
      const { fileName, data } = await client.fetchFile(fileId);
      const stored = await options.fileStore.save(pickName(preferredName, fileName), data);
      return {
        url: stored.url,
        expires_at: stored.expiresAt,
        size: stored.size,
        content_type: stored.contentType,
      };
    }
    if (options.noLocalFs) throw new Error(NO_STORAGE_MESSAGE);
    return { path: await client.downloadFile(fileId, destDir || defaultDir, (name) => pickName(preferredName, name)) };
  };

  const where = options.fileStore
    ? "Stores it in temporary storage and returns a short-lived download URL."
    : "Saves locally and returns the path.";

  server.tool(
    "download_file",
    `Download a file from Telegram by file_id. ${where} Use after receiving a message with a photo, video, document, voice, etc. Max 20MB (Telegram Bot API limit).`,
    {
      file_id: z.string().describe("File ID from a message (photo[-1].file_id, document.file_id, video.file_id, etc.)"),
      dest_dir: z.string().optional().describe(`Directory to save to (default: ${defaultDir}); ignored when files go to temporary storage`),
      filename: z.string().optional().describe("Name to save it under, e.g. the message's document.file_name. Telegram's own name is generic (file_61.docx)."),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async (params) => {
      try {
        const result = await download(params.file_id, params.dest_dir, params.filename);
        const text = result.path
          ? `Downloaded to: ${result.path}`
          : JSON.stringify(result, null, 2);
        return { content: [{ type: "text" as const, text }] };
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: `Download failed: ${(error as Error).message}` }],
          isError: true,
        };
      }
    }
  );

  const chatId = z.union([z.number().int(), z.string()]);

  server.tool(
    "get_message_file",
    "Get the file (photo, document, video, voice, ...) attached to an existing message. Pass its t.me link, " +
      "or from_chat_id + message_id. " +
      "The Bot API cannot read a message by ID, so this forwards it silently to a scratch chat, reads the file_id, " +
      "deletes the forwarded copy, and downloads the file. The bot must be able to read the source chat.",
    {
      link: z.string().optional().describe("Message link, e.g. https://t.me/c/1234567890/150 or https://t.me/channel/150"),
      from_chat_id: chatId.optional().describe("Chat the message lives in (ID or @username); not needed with link"),
      message_id: z.number().int().optional().describe("ID of the message that carries the file; not needed with link"),
      scratch_chat_id: chatId.optional().describe(
        "Chat the temporary forward goes to — a private chat with the bot is best" +
          (config.defaultChatId ? ` (default: ${config.defaultChatId})` : " (required: no default chat is configured)")
      ),
      download: z.boolean().optional().describe("Also download the file (default true). False returns only the file_id."),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async (params) => {
      const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

      let fromChatId = params.from_chat_id;
      let messageId = params.message_id;
      if (params.link !== undefined) {
        const parsed = parseMessageLink(params.link);
        if (!parsed) {
          return fail(
            `"${params.link}" is not a message link this tool can read. Expected https://t.me/c/<id>/<message> ` +
              "or https://t.me/<channel>/<message> (links to comments are not supported)."
          );
        }
        fromChatId = parsed.chatId;
        messageId = parsed.messageId;
      }
      if (fromChatId === undefined || messageId === undefined) {
        return fail("Pass link, or both from_chat_id and message_id.");
      }

      const scratch = params.scratch_chat_id ?? config.defaultChatId;
      if (scratch === undefined) {
        return fail("scratch_chat_id is required: no TELEGRAM_DEFAULT_CHAT_ID is configured.");
      }

      try {
        const forwarded = (await client.call("forwardMessage", {
          chat_id: scratch,
          from_chat_id: fromChatId,
          message_id: messageId,
          disable_notification: true,
        })) as Record<string, unknown>;

        // Remove the copy before anything else can fail.
        let cleanup: string | undefined;
        try {
          await client.call("deleteMessage", { chat_id: scratch, message_id: forwarded.message_id });
        } catch (error) {
          cleanup = `Forwarded copy ${String(forwarded.message_id)} was left in chat ${String(scratch)}: ${(error as Error).message}`;
        }

        const media = extractMedia(forwarded);
        if (!media) {
          return fail(`Message ${messageId} has no downloadable file.${cleanup ? ` ${cleanup}` : ""}`);
        }

        const result: Record<string, unknown> = { kind: media.kind, file_id: media.fileId };
        if (media.fileName) result.file_name = media.fileName;
        if (cleanup) result.warning = cleanup;

        if (params.download !== false) {
          try {
            Object.assign(result, await download(media.fileId, undefined, options.fileStore && media.fileName));
          } catch (error) {
            // The file_id is still worth returning.
            result.download_error = (error as Error).message;
          }
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return fail(`get_message_file failed: ${(error as Error).message}`);
      }
    }
  );
}

// ─── Upload link ────────────────────────────────────────────────────────

function registerUploadLinkTool(
  server: McpServer,
  config: Config,
  createUploadLink: (ticket: UploadTicket) => Promise<string>
): void {
  server.tool(
    "get_upload_link",
    "Send a LOCAL file (up to 50 MB) to a chat or channel. Returns a curl command to run in your shell; " +
      "running it uploads the file and posts it. No token is needed. This is the best way to send a file " +
      "from disk: do not base64 it into telegram_call. The link works only for this chat and expires in " +
      `${UPLOAD_TICKET_TTL_SECONDS / 60} minutes. Each run of the command posts the file again.`,
    {
      chat_id: z.union([z.number().int(), z.string()]).optional().describe(
        "Target chat ID or @channelusername" +
          (config.defaultChatId ? ` (default: ${config.defaultChatId})` : " (required: no default chat is configured)")
      ),
      type: z.enum(["document", "photo", "video", "audio", "voice", "animation", "sticker", "video_note"])
        .optional().describe("How to send it (default: document, which keeps the file as is)"),
      caption: z.string().max(4096).optional().describe("Caption (Telegram limit: 1024 characters after formatting)"),
      parse_mode: z.enum(["HTML", "MarkdownV2", "Markdown"]).optional().describe("Caption formatting"),
      message_thread_id: z.number().int().optional().describe("Forum topic ID"),
      disable_notification: z.boolean().optional().describe("Send silently"),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async ({ type, ...rest }) => {
      const params = { ...rest, chat_id: rest.chat_id ?? config.defaultChatId };
      if (params.chat_id === undefined) {
        return {
          content: [{ type: "text" as const, text: "chat_id is required: no TELEGRAM_DEFAULT_CHAT_ID is configured." }],
          isError: true,
        };
      }
      const field = type ?? "document";
      const exp = Date.now() + UPLOAD_TICKET_TTL_SECONDS * 1000;
      const url = await createUploadLink({ field, params, exp });
      return {
        content: [{
          type: "text" as const,
          text:
            `Run this, replacing the path (expires ${new Date(exp).toISOString()}):\n\n` +
            `curl -sS -F '${field}=@/path/to/file' '${url}'\n\n` +
            `Success looks like {"ok":true,"result":{"message_id":...}}. If curl cannot reach the host, ` +
            `the sandbox's network policy must allow ${new URL(url).hostname}.`,
        }],
      };
    }
  );
}

// ─── Chats ──────────────────────────────────────────────────────────────

/** Live checks per list_chats call; Workers cap outgoing requests per invocation. */
const MAX_LIVE_CHECKS = 40;

function registerListChatsTool(
  server: McpServer,
  client: TelegramClient,
  config: Config,
  chatStore: ChatStore
): void {
  const botId = Number(config.botToken.split(":")[0]);

  const describeChat = async (chat: KnownChat, live: boolean): Promise<Record<string, unknown>> => {
    if (!live || chat.type === "private") return { ...chat };
    try {
      const member = (await client.call("getChatMember", { chat_id: chat.id, user_id: botId })) as Record<string, unknown>;
      const row: Record<string, unknown> = { ...chat, status: member.status };
      // Only channels have this right; in groups an ordinary member can post.
      if (chat.type === "channel") row.can_post = member.status === "administrator" && member.can_post_messages === true;
      return row;
    } catch (error) {
      return { ...chat, check_error: (error as Error).message };
    }
  };

  server.tool(
    "list_chats",
    "List the channels, groups and private chats this bot knows, with chat_id, title and the bot's current status. " +
      "The Bot API cannot list a bot's chats, so this shows chats seen since tracking began: any chat that sent " +
      "the webhook an update or that a call here succeeded on. To add a missing one, call getChat on its " +
      "@username or ID through telegram_call.",
    {
      type: z.enum(["channel", "supergroup", "group", "private"]).optional().describe("Only this chat type"),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async (params) => {
      try {
        const chats = (await chatStore.list()).filter((c) => !params.type || c.type === params.type);
        const rows = await Promise.all(chats.map((chat, i) => describeChat(chat, i < MAX_LIVE_CHECKS)));
        const result: Record<string, unknown> = { count: rows.length, chats: rows };
        if (chats.length > MAX_LIVE_CHECKS) {
          result.note = `Only the first ${MAX_LIVE_CHECKS} were checked live; the rest show the last known status.`;
        }
        if (rows.length === 0) {
          result.note = "No matching chats seen yet. Call getChat on a channel's @username or ID to add it.";
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: `list_chats failed: ${(error as Error).message}` }],
          isError: true,
        };
      }
    }
  );
}

// ─── Execution ──────────────────────────────────────────────────────────

/** For meta-mode: validate then call. */
async function executeMethod(
  client: TelegramClient,
  method: MethodDef,
  params: Record<string, unknown>,
  defaultChatId?: string
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  const schema = getSchema(method, defaultChatId);
  const parseResult = schema.safeParse(params);

  if (!parseResult.success) {
    const errors = parseResult.error.issues
      .map((i) => `  ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    const required = method.params.filter((p) => p.required).map((p) => p.name);
    return {
      content: [{ type: "text", text: `Validation error for ${method.apiMethod}:\n${errors}\n\nRequired params: ${required.join(", ") || "none"}. Use telegram_find(query: "${method.apiMethod}") to see full parameter list.` }],
      isError: true,
    };
  }

  return callTelegram(client, method, parseResult.data as Record<string, unknown>, params._trail);
}

/** Methods that produce posts/messages worth logging. */
const LOGGED_METHODS = new Set([
  "sendMessage", "sendPhoto", "sendVideo", "sendDocument", "sendAudio",
  "sendAnimation", "sendVoice", "sendVideoNote", "sendMediaGroup",
  "sendPaidMedia", "sendSticker", "sendLocation", "sendVenue", "sendContact",
  "sendPoll", "sendDice", "sendChecklist", "sendGame", "sendInvoice",
  "sendGift", "sendMessageDraft", "forwardMessage", "forwardMessages",
  "copyMessage", "copyMessages", "postStory",
]);

/** For standard mode: already validated by SDK, just call. */
async function callTelegram(
  client: TelegramClient,
  method: MethodDef,
  params: Record<string, unknown>,
  /** The caller's _trail object. Separate, because validation strips it from params. */
  trailInput?: unknown
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  try {
    const result = await client.call(method.apiMethod, params);
    let trailNote = "";

    // Auto-log send/forward/copy/post calls
    if (LOGGED_METHODS.has(method.apiMethod) && result != null) {
      const r = (Array.isArray(result) ? result[0] : result) as Record<string, unknown> | undefined;
      // TRAIL auto-logging
      const _trail = trailInput as Record<string, unknown> | undefined;
      const trailCid = _trail?.content_id as string | undefined;
      const trailReq = _trail?.requester as string | undefined;
      if (_trail && !(trailCid && trailReq)) {
        trailNote = "\n\nNot logged in TRAIL: _trail needs content_id and requester.";
      } else if (trailCid && trailReq && trailInstance) {
        // Awaited: a Worker drops work still pending once the response is sent.
        await trailInstance.append(trailCid, "posted", trailReq, {
          details: {
            platform: "telegram",
            platform_id: String(r?.message_id ?? ""),
            chat_id: String(params.chat_id ?? ""),
          },
          trace_id: _trail?.trace_id as string | undefined,
        }).catch((err) => {
          // The post is out; reporting an error would invite a duplicate.
          trailNote = `\n\nSent, but not logged in TRAIL: ${(err as Error).message}`;
          log("warn", `trail write failed: ${(err as Error).message}`);
        });
      }
    }

    const text = formatResult(method.apiMethod, result) + trailNote;
    return { content: [{ type: "text", text }] };
  } catch (error) {
    const message = error instanceof CircuitOpenError
      ? error.message
      : error instanceof TelegramApiError
        ? error.message
        : `Unexpected error: ${(error as Error).message}`;

    return {
      content: [{ type: "text", text: message }],
      isError: true,
    };
  }
}

const MAX_RESPONSE_LENGTH = 100_000;

function formatResult(method: string, result: unknown): string {
  if (result === true) return `${method}: Success`;

  let text: string;
  if (typeof result === "object" && result !== null) {
    text = JSON.stringify(result, null, 2);
  } else {
    text = String(result);
  }

  // Truncate to prevent filling context window
  if (text.length > MAX_RESPONSE_LENGTH) {
    text = text.slice(0, MAX_RESPONSE_LENGTH) + `\n\n... [truncated, ${text.length} chars total]`;
  }

  return text;
}

function log(level: "info" | "warn" | "error", msg: string): void {
  const ts = new Date().toISOString();
  console.error(`[${ts}] [${level.toUpperCase()}] ${msg}`);
}
