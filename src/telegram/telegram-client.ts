import { readFile, writeFile, stat, mkdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve, normalize, sep } from "node:path";
import { Config } from "../core/config.js";
import { RateLimiter } from "../core/rate-limiter.js";
import { CircuitBreaker, CircuitOpenError } from "../core/circuit-breaker.js";
import { ChatStore, chatFromResult } from "../core/chat-store.js";

/** Default fetch timeout: 60 seconds */
const FETCH_TIMEOUT_MS = 60_000;
/** Longest 429 wait to sit through; longer ones go back to the caller. */
const MAX_RETRY_AFTER_SECONDS = 60;

/** Parameters that carry a file: a file_id, an HTTP URL, or a local path. */
const FILE_FIELDS = [
  "photo", "audio", "document", "video", "animation", "voice",
  "video_note", "sticker", "thumbnail", "certificate", "cover", "live_photo",
] as const;

function isHttpUrl(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\//i.test(value);
}

/**
 * Cap for base64-in-params uploads. Telegram accepts 50 MB multipart, but base64
 * inflates bytes by a third and the whole payload rides inside one MCP JSON
 * request held in Worker memory — 20 MB of file (~27 MB of JSON) is the sane
 * ceiling there. Bigger files: host them and pass an https URL, or use the
 * Worker's curl-friendly POST /upload endpoint (full 50 MB).
 */
export const MAX_BASE64_UPLOAD_BYTES = 20 * 1024 * 1024;

/** A file part to append to a multipart request, keyed by its form field name. */
export interface FileAttachment {
  blob: Blob;
  filename: string;
}

/** Marker left in params where a base64 upload object sat; the bytes live in attachments. */
const UPLOAD_MARKER = "__telegram_upload__";

function isUploadMarker(value: unknown): boolean {
  return (
    typeof value === "object" && value !== null &&
    (value as Record<string, unknown>)[UPLOAD_MARKER] === true
  );
}

/**
 * Does this string look like a path on the CALLER's disk rather than a file_id?
 * file_ids are opaque [A-Za-z0-9_-] tokens — they never start with /, ~, . or a
 * drive letter and never contain a scheme or backslash.
 */
function looksLikeLocalPath(value: string): boolean {
  if (/^(https?|attach|tg|data):/i.test(value)) return false;
  return (
    /^file:\/\//i.test(value) ||
    value.includes("/") ||
    value.includes("\\") ||
    // "report.zip" — a file_id never contains a dot, so an extension means a path
    /\.[A-Za-z0-9]{1,10}$/.test(value)
  );
}

function localPathError(field: string, value: string): TelegramApiError {
  return new TelegramApiError(
    `${field}: "${value}" is a local path on your machine — this server cannot read it ` +
      `(on the Cloudflare Worker there is no access to your filesystem, and Telegram itself ` +
      `only accepts a file_id or an http(s) URL as a string). Call the get_upload_link tool and run ` +
      `the curl command it returns (any size up to 50 MB). With the token you can also run: ` +
      `curl -X POST <worker>/upload -H "Authorization: Bearer <MCP_AUTH_TOKEN>" ` +
      `-F chat_id=<id> -F ${field}=@${value.replace(/^file:\/\//i, "")}. An https URL or a file_id also works. ` +
      `Ask telegram_format for the "upload" topic.`,
    400
  );
}

/** Strict base64 decode: whitespace tolerated, anything else malformed is rejected. */
function decodeBase64(field: string, input: string, cap: number): Uint8Array {
  const compact = input.replace(/\s+/g, "");
  if (compact.length === 0 || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new TelegramApiError(
      `${field}: "base64" is not valid base64. Encode the file bytes first ` +
        `(e.g. base64 -w0 file.zip) and pass {"base64": "...", "filename": "file.zip"}.`,
      400
    );
  }
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  const byteLength = (compact.length / 4) * 3 - padding;
  if (byteLength > cap) {
    throw new TelegramApiError(
      `${field}: upload is ${(byteLength / 1048576).toFixed(1)} MB, which exceeds the ` +
        `${Math.round(cap / 1048576)} MB limit for base64 uploads through telegram_call. ` +
        `Use the curl /upload endpoint (50 MB) or pass an https URL instead.`,
      413
    );
  }
  let binary: string;
  try {
    binary = atob(compact);
  } catch {
    throw new TelegramApiError(`${field}: "base64" could not be decoded.`, 400);
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function sanitizeFilename(name: unknown, contentType: string | undefined): string {
  const raw = typeof name === "string" ? name : "";
  const base = raw.split(/[\\/]/).pop()?.replace(/[\u0000-\u001f"]/g, "").trim() ?? "";
  if (base) return base;
  const ext = contentType && MIME_EXTENSIONS[contentType.split(";")[0].trim().toLowerCase()];
  return `file${ext ?? ".bin"}`;
}

/**
 * Every InputMedia object reachable from a call's params, wherever it hides:
 * sendMediaGroup's `media` array, editMessageMedia's single `media` object, and the
 * InputRichMessageMedia entries in `rich_message.media` (each of which wraps its own
 * InputMedia under `.media`). Returned objects are the live ones, so callers can rewrite
 * their `media` / `thumbnail` / `cover` fields in place.
 */
function inputMediaObjects(params: Record<string, unknown>): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];

  const push = (value: unknown) => {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      objects.push(value as Record<string, unknown>);
    }
  };

  if (typeof params.media === "object" && params.media !== null) {
    const entries = Array.isArray(params.media) ? params.media : [params.media];
    entries.forEach(push);
  }

  const rich = params.rich_message;
  if (typeof rich === "object" && rich !== null) {
    const entries = (rich as Record<string, unknown>).media;
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (typeof entry !== "object" || entry === null) continue;
        // InputRichMessageMedia = { id, media: InputMedia }; tolerate a bare InputMedia too
        const inner = (entry as Record<string, unknown>).media;
        if (typeof inner === "object" && inner !== null) push(inner);
        else push(entry);
      }
    }
  }

  return objects;
}

/** Guess a sane filename for a downloaded URL — Telegram infers type from it. */
function filenameForUrl(url: string, contentType: string | null): string {
  let name = "";
  try {
    name = basename(new URL(url).pathname);
  } catch {
    name = "";
  }
  if (extname(name)) return name;

  const ext = contentType && MIME_EXTENSIONS[contentType.split(";")[0].trim().toLowerCase()];
  return `${name || "file"}${ext ?? ".bin"}`;
}

const MIME_EXTENSIONS: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/mpeg": ".mp3",
  "audio/ogg": ".ogg",
  "audio/mp4": ".m4a",
  "application/pdf": ".pdf",
  "application/zip": ".zip",
};

interface TelegramResponse {
  ok: boolean;
  result?: unknown;
  description?: string;
  error_code?: number;
  parameters?: {
    retry_after?: number;
    migrate_to_chat_id?: number;
  };
}

function log(level: "info" | "warn" | "error", msg: string): void {
  const ts = new Date().toISOString();
  console.error(`[${ts}] [${level.toUpperCase()}] ${msg}`);
}

function maskToken(str: string, token: string): string {
  return str.replaceAll(token, "***");
}

/** Read a body, or return null once it exceeds maxBytes, without downloading the rest. */
async function readCapped(response: Response, maxBytes: number): Promise<Buffer | null> {
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    return bytes.byteLength > maxBytes ? null : bytes;
  }
  // content-length can be missing or wrong, so count what actually arrives.
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}

export class TelegramClient {
  private baseUrl: string;
  private token: string;
  private rateLimiter: RateLimiter;
  private circuitBreaker: CircuitBreaker;
  private config: Config;
  private cleanupInterval: ReturnType<typeof setInterval>;
  /** Where URLs Telegram could not fetch are mirrored before being uploaded. */
  private mirrorDir: string;

  /** @param chatStore When given, chats seen in successful results are remembered. */
  constructor(config: Config, private chatStore?: ChatStore) {
    this.config = config;
    this.token = config.botToken;
    this.mirrorDir = join(tmpdir(), "telegram-api-mcp");
    this.baseUrl = `https://api.telegram.org/bot${this.token}`;
    this.rateLimiter = new RateLimiter(config.globalRateLimit, config.perChatRateLimit);
    this.circuitBreaker = new CircuitBreaker(
      config.circuitBreakerThreshold,
      config.circuitBreakerCooldown
    );

    this.cleanupInterval = setInterval(() => this.rateLimiter.cleanup(), 60_000);
    // Don't prevent Node.js from exiting (no-op where timers are plain numbers, e.g. Workers)
    (this.cleanupInterval as unknown as { unref?: () => void }).unref?.();

    // Warn if no upload directory restrictions
    if (config.allowedUploadDirs.length === 0) {
      log("warn", "TELEGRAM_ALLOWED_UPLOAD_DIRS not set — file uploads unrestricted. Set it to restrict paths.");
    }
  }

  destroy(): void {
    clearInterval(this.cleanupInterval);
  }

  async call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const resolvedParams = this.applyDefaults(params);

    // media / rich_message may arrive as a JSON string (tool schema is untyped) — parse so
    // attach:// rewriting sees the InputMedia inside them
    for (const key of ["media", "rich_message"]) {
      const value = resolvedParams[key];
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
        try {
          resolvedParams[key] = JSON.parse(trimmed);
        } catch {
          // leave as-is (could be a bare file_id/URL for editMessageMedia misuse)
        }
      }
    }

    // Base64 upload objects / data: URIs become multipart attachments here, and
    // local paths that don't exist on THIS machine fail fast with guidance —
    // forwarding them made Telegram answer "invalid file HTTP URL specified:
    // URL host is empty", which tells the caller nothing.
    const prepared = await this.prepareUploads(resolvedParams);
    const preparedParams = prepared.params;
    const attachments = prepared.attachments;

    const chatId = preparedParams.chat_id as string | undefined;

    this.circuitBreaker.check();
    await this.rateLimiter.acquire(chatId);

    // Media given as an http(s) URL is always fetched here and uploaded as multipart.
    // Letting Telegram fetch the URL itself caps it at 5 MB for photos and 20 MB for
    // everything else and requires a MIME type it agrees with (sendDocument by URL only
    // accepts PDF and ZIP), so videos and large images failed. Uploading the bytes lifts
    // that to 10 MB / 50 MB and behaves the same for every link — one path, no retry
    // dance, and a precise error when a link genuinely cannot be used.
    if (this.collectRemoteUrls(preparedParams).length > 0) {
      const mirrored = await this.mirrorRemoteFiles(preparedParams);
      try {
        return await this.callWithRetry(method, mirrored.params, attachments);
      } finally {
        await Promise.all(mirrored.tempDirs.map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)));
      }
    }

    const multipart = attachments.size > 0 || this.hasFileParams(preparedParams);
    return this.callWithRetry(method, preparedParams, multipart ? attachments : null);
  }

  /**
   * Send a call whose file parts are already bytes (the Worker's POST /upload
   * curl endpoint). `attachments` is keyed by form field name — e.g.
   * { document: { blob, filename } } for sendDocument. Extra parts such as a
   * thumbnail ride along the same way.
   */
  async uploadWithAttachments(
    method: string,
    params: Record<string, unknown>,
    attachments: Map<string, FileAttachment>
  ): Promise<unknown> {
    const resolvedParams = this.applyDefaults(params);
    this.circuitBreaker.check();
    await this.rateLimiter.acquire(resolvedParams.chat_id as string | undefined);
    return this.callWithRetry(method, resolvedParams, attachments);
  }

  /**
   * Walk every file slot (top-level fields + InputMedia media/thumbnail/cover)
   * and normalize what an agent may put there:
   *  - {"base64": "...", "filename": "...", "content_type": "..."} → attachment
   *  - "data:<mime>;base64,..." → attachment
   *  - a local path that exists on this machine → left for multipart reading
   *  - a local path that does NOT exist here → clear error, no Telegram call
   *  - file_id / http(s) URL / attach:// strings → untouched
   * Returns a cloned params object; the caller's objects are never mutated.
   */
  private async prepareUploads(
    params: Record<string, unknown>
  ): Promise<{ params: Record<string, unknown>; attachments: Map<string, FileAttachment> }> {
    const copy = structuredClone(params) as Record<string, unknown>;
    const attachments = new Map<string, FileAttachment>();
    const cap = Math.min(this.config.maxFileSize, MAX_BASE64_UPLOAD_BYTES);
    let counter = 0;

    const slots: { field: string; get: () => unknown; set: (v: unknown) => void; topLevel: boolean }[] = [];
    for (const field of FILE_FIELDS) {
      if (field in copy) {
        slots.push({ field, get: () => copy[field], set: (v) => { copy[field] = v; }, topLevel: true });
      }
    }
    for (const item of inputMediaObjects(copy)) {
      for (const field of ["media", "thumbnail", "cover"]) {
        if (field in item) {
          slots.push({ field, get: () => item[field], set: (v) => { item[field] = v; }, topLevel: false });
        }
      }
    }

    for (const slot of slots) {
      const value = slot.get();
      if (value === undefined || value === null) continue;

      const attach = (blob: Blob, filename: string) => {
        if (slot.topLevel) {
          attachments.set(slot.field, { blob, filename });
          slot.set({ [UPLOAD_MARKER]: true });
        } else {
          const name = `upload${counter++}`;
          attachments.set(name, { blob, filename });
          slot.set(`attach://${name}`);
        }
      };

      if (typeof value === "object") {
        const obj = value as Record<string, unknown>;
        if (typeof obj.base64 !== "string") {
          throw new TelegramApiError(
            `${slot.field}: expected a file_id, an https URL, or an upload object ` +
              `{"base64": "...", "filename": "...", "content_type": "..."}. ` +
              `Ask telegram_format for the "upload" topic.`,
            400
          );
        }
        const contentType = typeof obj.content_type === "string" ? obj.content_type : undefined;
        const bytes = decodeBase64(slot.field, obj.base64, cap);
        attach(
          new Blob([Buffer.from(bytes)], { type: contentType ?? "application/octet-stream" }),
          sanitizeFilename(obj.filename, contentType)
        );
        continue;
      }

      if (typeof value !== "string") continue;

      const dataUri = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(value);
      if (dataUri) {
        if (!dataUri[2]) {
          throw new TelegramApiError(
            `${slot.field}: only base64 data: URIs are supported (data:<mime>;base64,...).`,
            400
          );
        }
        const contentType = dataUri[1] || "application/octet-stream";
        const bytes = decodeBase64(slot.field, dataUri[3], cap);
        attach(new Blob([Buffer.from(bytes)], { type: contentType }), sanitizeFilename(undefined, contentType));
        continue;
      }

      if (looksLikeLocalPath(value)) {
        // A file:// URL naming a file on THIS machine (stdio build) still works.
        const bare = value.replace(/^file:\/\//i, "");
        if (bare !== value && (await this.isLocalFile(bare))) {
          slot.set(bare);
        } else if (!(await this.isLocalFile(value))) {
          throw localPathError(slot.field, value);
        }
      }
    }

    return { params: copy, attachments };
  }

  /** Every http(s) URL sitting in a file field, including inside InputMedia. */
  private collectRemoteUrls(params: Record<string, unknown>): { setter: (v: string) => void; url: string }[] {
    const found: { setter: (v: string) => void; url: string }[] = [];

    for (const field of FILE_FIELDS) {
      const value = params[field];
      if (isHttpUrl(value)) {
        found.push({ url: value, setter: (v) => { params[field] = v; } });
      }
    }

    for (const item of inputMediaObjects(params)) {
      for (const field of ["media", "thumbnail", "cover"]) {
        const value = item[field];
        if (isHttpUrl(value)) {
          found.push({ url: value, setter: (v) => { item[field] = v; } });
        }
      }
    }

    return found;
  }

  /** Download every remote file field to a temp file and swap the URLs for local paths. */
  private async mirrorRemoteFiles(
    params: Record<string, unknown>
  ): Promise<{ params: Record<string, unknown>; tempDirs: string[] }> {
    const copy = structuredClone(params) as Record<string, unknown>;
    const targets = this.collectRemoteUrls(copy);

    const tempDirs: string[] = [];
    for (const target of targets) {
      let response: Response;
      try {
        response = await fetch(target.url, { redirect: "follow" });
      } catch (error) {
        throw new TelegramApiError(
          `Could not download ${target.url}: ${(error as Error).message}. The link must be directly reachable from this machine.`,
          0
        );
      }
      if (!response.ok) {
        throw new TelegramApiError(
          `Could not download ${target.url} — HTTP ${response.status}. The link must point straight at the file, with no login or hotlink protection.`,
          response.status
        );
      }
      const bytes = await readCapped(response, this.config.maxFileSize);
      if (!bytes) {
        throw new TelegramApiError(
          `${target.url} is too large — Telegram accepts at most ` +
            `${Math.round(this.config.maxFileSize / 1048576)} MB per upload. Send a smaller file or a shorter clip.`,
          413
        );
      }
      // One directory per file: the name on disk is the name Telegram shows.
      const dir = join(this.mirrorDir, randomUUID());
      await mkdir(dir, { recursive: true });
      tempDirs.push(dir);
      const filePath = join(dir, filenameForUrl(target.url, response.headers.get("content-type")));
      await writeFile(filePath, bytes);
      target.setter(filePath);
    }

    return { params: copy, tempDirs };
  }

  private applyDefaults(params: Record<string, unknown>): Record<string, unknown> {
    const result = { ...params };
    if (!result.chat_id && this.config.defaultChatId) {
      result.chat_id = this.config.defaultChatId;
    }
    if (!result.message_thread_id && this.config.defaultThreadId) {
      result.message_thread_id = this.config.defaultThreadId;
    }
    return result;
  }

  private async callWithRetry(
    method: string,
    params: Record<string, unknown>,
    attachments: Map<string, FileAttachment> | null,
    attempt = 1
  ): Promise<unknown> {
    try {
      const result = attachments
        ? await this.callMultipart(method, params, attachments)
        : await this.callJson(method, params);

      this.circuitBreaker.recordSuccess();
      await this.rememberChat(method, result);
      return result;
    } catch (caught) {
      if (caught instanceof CircuitOpenError) throw caught;
      // Network errors can echo the request URL, which contains the token.
      const error = caught instanceof TelegramApiError
        ? caught
        : new Error(maskToken((caught as Error).message, this.token));

      const err = error as TelegramApiError;

      // Don't retry 4xx (except 429)
      if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500 && err.statusCode !== 429) {
        throw error;
      }

      // 429: respect retry_after (or default 5s if not provided)
      if (err.statusCode === 429) {
        const retryAfter = err.retryAfter ?? 5;
        // A long flood wait is reported at once: the caller can come back later.
        if (attempt <= this.config.maxRetries && retryAfter <= MAX_RETRY_AFTER_SECONDS) {
          const waitMs = retryAfter * 1000;
          log("warn", `Rate limited on ${method}, waiting ${retryAfter}s (attempt ${attempt}/${this.config.maxRetries})`);
          await sleep(waitMs);
          return this.callWithRetry(method, params, attachments, attempt + 1);
        }
        throw error; // Exhausted retries on 429, or too long to wait
      }

      // Record failure for circuit breaker (429 already handled above)
      const justOpened = this.circuitBreaker.recordFailure(err.statusCode);
      if (justOpened) {
        log("error", `Circuit breaker OPENED after ${this.config.circuitBreakerThreshold} failures`);
      }

      // Retry on transient errors (5xx, network)
      if (attempt < this.config.maxRetries) {
        const backoffMs = Math.min(1000 * Math.pow(2, attempt - 1), 10_000);
        log("warn", `Retrying ${method} in ${backoffMs}ms (attempt ${attempt + 1}/${this.config.maxRetries})`);
        await sleep(backoffMs);
        return this.callWithRetry(method, params, attachments, attempt + 1);
      }

      throw error;
    }
  }

  /** Never throws: the Telegram call already succeeded, so it must not be retried. */
  private async rememberChat(method: string, result: unknown): Promise<void> {
    if (!this.chatStore) return;
    try {
      const chat = chatFromResult(method, result);
      if (chat) await this.chatStore.remember(chat);
    } catch (error) {
      log("warn", `Could not remember chat: ${(error as Error).message}`);
    }
  }

  private async callJson(method: string, params: Record<string, unknown>): Promise<unknown> {
    const url = `${this.baseUrl}/${method}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
        signal: controller.signal,
      });
      return this.handleResponse(method, response);
    } finally {
      clearTimeout(timeout);
    }
  }

  private async callMultipart(
    method: string,
    params: Record<string, unknown>,
    attachments: Map<string, FileAttachment>
  ): Promise<unknown> {
    const url = `${this.baseUrl}/${method}`;
    const formData = new FormData();

    // Byte uploads (base64 objects, data: URIs, curl /upload parts). Top-level
    // fields are keyed by their own name; InputMedia parts are keyed upload<N>
    // and referenced from the media JSON as attach://upload<N>.
    for (const [name, attachment] of attachments) {
      formData.append(name, attachment.blob, attachment.filename);
    }

    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue;
      if (isUploadMarker(value)) continue; // bytes already appended above

      if (typeof value === "string" && (await this.isLocalFile(value))) {
        const file = await this.readLocalFile(value);
        formData.append(key, file, basename(value));
      } else if (key === "media" && typeof value === "object") {
        // sendMediaGroup (array) / editMessageMedia (object): local paths inside InputMedia go via attach://
        const rewritten = Array.isArray(value)
          ? await this.attachInputMediaFiles(value, formData)
          : (await this.attachInputMediaFiles([value], formData))[0];
        formData.append(key, JSON.stringify(rewritten));
      } else if (key === "rich_message" && typeof value === "object" && value !== null) {
        // sendRichMessage: the InputMedia sits one level deeper, inside rich_message.media[].media,
        // and the markdown/html references it as tg://photo|video|audio?id=<id>. Same attach:// trick.
        const rich = structuredClone(value) as Record<string, unknown>;
        const entries = rich.media;
        if (Array.isArray(entries)) {
          const counter = { n: 0 }; // one namespace for the whole post, or names collide
          const rewritten: unknown[] = [];
          for (const entry of entries) {
            if (typeof entry !== "object" || entry === null) {
              rewritten.push(entry);
              continue;
            }
            const item = { ...(entry as Record<string, unknown>) };
            const inner = item.media;
            if (typeof inner === "object" && inner !== null) {
              item.media = (await this.attachInputMediaFiles([inner], formData, counter))[0];
              rewritten.push(item);
            } else {
              rewritten.push((await this.attachInputMediaFiles([item], formData, counter))[0]);
            }
          }
          rich.media = rewritten;
        }
        formData.append(key, JSON.stringify(rich));
      } else if (typeof value === "object") {
        formData.append(key, JSON.stringify(value));
      } else {
        formData.append(key, String(value));
      }
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        method: "POST",
        body: formData,
        signal: controller.signal,
      });
      return this.handleResponse(method, response);
    } finally {
      clearTimeout(timeout);
    }
  }

  private async handleResponse(method: string, response: Response): Promise<unknown> {
    let data: TelegramResponse;
    try {
      data = (await response.json()) as TelegramResponse;
    } catch {
      throw new TelegramApiError(
        `Failed to parse response from ${method} (HTTP ${response.status})`,
        response.status
      );
    }

    if (!data.ok) {
      const description = data.description
        ? maskToken(data.description, this.token)
        : "Unknown error";

      throw new TelegramApiError(
        `${method}: ${description}`,
        data.error_code || response.status,
        data.parameters?.retry_after
      );
    }

    return data.result;
  }

  /** Rewrite local file paths inside InputMedia[] to attach://<name>, appending the files to the form. */
  private async attachInputMediaFiles(
    media: unknown[],
    formData: FormData,
    counter: { n: number } = { n: 0 }
  ): Promise<unknown[]> {
    const result: unknown[] = [];

    for (const entry of media) {
      if (typeof entry !== "object" || entry === null) {
        result.push(entry);
        continue;
      }
      const item = { ...(entry as Record<string, unknown>) };
      for (const field of ["media", "thumbnail", "cover"]) {
        const val = item[field];
        if (typeof val === "string" && (await this.isLocalFile(val))) {
          const name = `file${counter.n++}`;
          formData.append(name, await this.readLocalFile(val), basename(val));
          item[field] = `attach://${name}`;
        }
      }
      result.push(item);
    }

    return result;
  }

  private hasFileParams(params: Record<string, unknown>): boolean {
    const fileFields = new Set<string>(FILE_FIELDS);

    for (const [key, value] of Object.entries(params)) {
      if (fileFields.has(key) && typeof value === "string") {
        if (isAbsolute(value)) return true;
      }
    }

    // InputMedia paths live in media[].media / media[].thumbnail — for sendMediaGroup,
    // editMessageMedia and the rich_message.media entries alike
    for (const item of inputMediaObjects(params)) {
      for (const field of ["media", "thumbnail", "cover"]) {
        if (typeof item[field] === "string" && isAbsolute(item[field] as string)) return true;
      }
    }

    return false;
  }

  private async isLocalFile(value: string): Promise<boolean> {
    if (!isAbsolute(value)) return false;
    try {
      const info = await stat(value);
      return info.isFile();
    } catch {
      return false;
    }
  }

  private async readLocalFile(filePath: string): Promise<Blob> {
    const resolved = resolve(normalize(filePath));

    // Path traversal protection: require trailing separator in comparison.
    // The mirror dir holds files this server downloaded itself, so it is always allowed —
    // otherwise TELEGRAM_ALLOWED_UPLOAD_DIRS would block the URL-upload fallback.
    if (this.config.allowedUploadDirs.length > 0 && !resolved.startsWith(this.mirrorDir + sep)) {
      const isAllowed = this.config.allowedUploadDirs.some((dir) => {
        const normalizedDir = resolve(normalize(dir));
        const dirWithSep = normalizedDir.endsWith(sep) ? normalizedDir : normalizedDir + sep;
        return resolved.startsWith(dirWithSep) || resolved === normalizedDir;
      });
      if (!isAllowed) {
        throw new Error(
          `File upload blocked: ${resolved} is not in allowed directories. ` +
            `Set TELEGRAM_ALLOWED_UPLOAD_DIRS to allow specific paths.`
        );
      }
    }

    const info = await stat(resolved);
    if (info.size > this.config.maxFileSize) {
      throw new Error(
        `File too large: ${(info.size / 1024 / 1024).toFixed(1)}MB exceeds ` +
          `limit of ${(this.config.maxFileSize / 1024 / 1024).toFixed(0)}MB`
      );
    }

    const buffer = await readFile(resolved);
    return new Blob([buffer]);
  }

  /**
   * Fetch a file's bytes by file_id (getFile + download). Works on any
   * runtime; the caller decides where the bytes go.
   */
  async fetchFile(fileId: string): Promise<{ fileName: string; data: ArrayBuffer }> {
    // Step 1: getFile to get file_path
    const fileInfo = (await this.call("getFile", { file_id: fileId })) as {
      file_id: string;
      file_path?: string;
      file_size?: number;
    };

    if (!fileInfo.file_path) {
      throw new Error("Telegram returned no file_path — file may be too large (>20MB)");
    }

    // Step 2: download from https://api.telegram.org/file/bot<token>/<file_path>
    const url = `https://api.telegram.org/file/bot${this.token}/${fileInfo.file_path}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120_000);

    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`Download failed: HTTP ${response.status}`);
      }
      const fileName = fileInfo.file_path.split("/").pop() || `file_${fileId}`;
      return { fileName, data: await response.arrayBuffer() };
    } catch (error) {
      // fetch errors can echo the request URL, which contains the token
      throw new Error(maskToken((error as Error).message, this.token));
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Download a file by file_id. Returns the local path. */
  async downloadFile(
    fileId: string,
    destDir: string,
    nameFor: (telegramName: string) => string = (name) => name
  ): Promise<string> {
    const { fileName, data } = await this.fetchFile(fileId);
    const destPath = resolve(normalize(join(destDir, nameFor(fileName))));

    // Security: ensure dest is inside destDir
    const normalizedDir = resolve(normalize(destDir));
    if (!destPath.startsWith(normalizedDir + sep) && destPath !== normalizedDir) {
      throw new Error(`Path traversal blocked: ${destPath} is not inside ${normalizedDir}`);
    }

    await mkdir(dirname(destPath), { recursive: true });
    await writeFile(destPath, Buffer.from(data));

    return destPath;
  }
}

export class TelegramApiError extends Error {
  statusCode?: number;
  retryAfter?: number;

  constructor(message: string, statusCode?: number, retryAfter?: number) {
    super(message);
    this.name = "TelegramApiError";
    this.statusCode = statusCode;
    this.retryAfter = retryAfter;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
