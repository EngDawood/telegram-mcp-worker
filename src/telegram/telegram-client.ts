import { readFile, writeFile, stat, mkdir } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve, normalize, sep } from "node:path";
import {
  Api,
  InputFile,
  TelegramApiError as TransportApiError,
  NetworkError,
  TimeoutError,
  ParseError,
} from "node-telegram-bot-api";
import { Config } from "../core/config.js";
import { RateLimiter } from "../core/rate-limiter.js";
import { CircuitBreaker } from "../core/circuit-breaker.js";

/**
 * The transport layer is node-telegram-bot-api's (yagop, MIT): its Transport
 * does the fetch, urlencoded/multipart encoding (streaming, nested InputFile
 * hoisted to attach:// parts), envelope unwrap, and 429/transient retries.
 * Only Api/InputFile are used — not the Bot framework. Api.request
 * is protected and serializeParams is not exported, so dynamic dispatch
 * (telegram_call: any method name + params object) goes through this subclass.
 * Everything MCP-specific — default chat, base64 objects, local-path guidance,
 * remote-URL policy, /upload, downloads, token masking, the error contract —
 * stays in TelegramClient below.
 */
class DynamicApi extends Api {
  callMethod(method: string, params: Record<string, unknown>): Promise<unknown> {
    return this.request(method, params);
  }
}

/** Default fetch timeout: 60 seconds */
const FETCH_TIMEOUT_MS = 60_000;
/** Base delay for transient-retry backoff (the old loop started at 1s). */
const RETRY_BACKOFF_MS = 1000;
/** Longest 429 retry_after honoured by waiting; longer waits surface at once. */
const MAX_RETRY_AFTER_MS = 60_000;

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

/** A file part for uploadWithAttachments, keyed by its form field name. */
export interface FileAttachment {
  blob: Blob;
  filename: string;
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
      `only accepts a file_id or an http(s) URL as a string). Upload the bytes instead: ` +
      `curl -X POST <worker>/upload -H "Authorization: Bearer <MCP_AUTH_TOKEN>" ` +
      `-F chat_id=<id> -F ${field}=@${value.replace(/^file:\/\//i, "")} — or pass ` +
      `${field} as {"base64": "...", "filename": "..."} via telegram_call, an https URL, ` +
      `or a file_id. Ask telegram_format for the "upload" topic.`,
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

function log(level: "info" | "warn" | "error", msg: string): void {
  const ts = new Date().toISOString();
  console.error(`[${ts}] [${level.toUpperCase()}] ${msg}`);
}

function maskToken(str: string, token: string): string {
  return str.replaceAll(token, "***");
}

export class TelegramClient {
  private token: string;
  private api: DynamicApi;
  private rateLimiter: RateLimiter;
  private circuitBreaker: CircuitBreaker;
  private config: Config;
  private cleanupInterval: ReturnType<typeof setInterval>;

  constructor(config: Config) {
    this.config = config;
    this.token = config.botToken;
    this.api = new DynamicApi(this.token, {
      // Late-bound so the current global fetch is always used (tests stub it;
      // the library otherwise captures fetch at construction).
      fetch: (input, init) => globalThis.fetch(input, init),
      timeoutMs: FETCH_TIMEOUT_MS,
      // Retry mapping: the old hand-rolled loop made up to maxRetries attempts
      // on transient errors and maxRetries + 1 on 429. The library counts
      // retries after the first attempt for both, so maxRetries - 1 preserves
      // the transient attempt count and makes 429 one attempt shorter. A 429
      // asking to wait over the cap now surfaces immediately (retryAfter intact)
      // instead of hanging the agent for the full flood-wait.
      maxRetries: Number.isFinite(config.maxRetries) ? Math.max(0, config.maxRetries - 1) : 0,
      retryBackoffMs: RETRY_BACKOFF_MS,
      maxRetryAfterMs: MAX_RETRY_AFTER_MS,
    });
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
    // upload preparation sees the InputMedia inside them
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

    // Base64 upload objects / data: URIs / existing local files become
    // InputFile values in params here, and local paths that don't exist on
    // THIS machine fail fast with guidance — forwarding them made Telegram
    // answer "invalid file HTTP URL specified: URL host is empty", which
    // tells the caller nothing.
    const preparedParams = await this.prepareUploads(resolvedParams);

    this.circuitBreaker.check();
    await this.rateLimiter.acquire(preparedParams.chat_id as string | undefined);

    // Media given as an http(s) URL is always fetched here and uploaded as
    // multipart. Letting Telegram fetch the URL itself caps it at 5 MB for
    // photos and 20 MB for everything else and requires a MIME type it agrees
    // with (sendDocument by URL only accepts PDF and ZIP), so videos and large
    // images failed. Uploading the bytes lifts that to 10 MB / 50 MB and
    // behaves the same for every link — one path, and a precise error when a
    // link genuinely cannot be used.
    await this.prepareRemoteFiles(preparedParams);

    return this.dispatch(method, preparedParams);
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
    for (const [name, attachment] of attachments) {
      resolvedParams[name] = new InputFile(attachment.blob, {
        filename: attachment.filename,
        contentType: attachment.blob.type || undefined,
      });
    }
    this.circuitBreaker.check();
    await this.rateLimiter.acquire(resolvedParams.chat_id as string | undefined);
    return this.dispatch(method, resolvedParams);
  }

  /**
   * Walk every file slot (top-level fields + InputMedia media/thumbnail/cover)
   * and normalize what an agent may put there:
   *  - {"base64": "...", "filename": "...", "content_type": "..."} → InputFile
   *  - "data:<mime>;base64,..." → InputFile
   *  - a local path that exists on this machine → InputFile of its bytes
   *  - a local path that does NOT exist here → clear error, no Telegram call
   *  - file_id / http(s) URL / attach:// strings → untouched (URLs are
   *    streamed in prepareRemoteFiles)
   * Nested InputFiles are hoisted to attach:// parts by the transport's
   * serializer. Returns a cloned params object; caller objects never mutate.
   */
  private async prepareUploads(
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const copy = structuredClone(params) as Record<string, unknown>;
    const cap = Math.min(this.config.maxFileSize, MAX_BASE64_UPLOAD_BYTES);

    const slots: { field: string; get: () => unknown; set: (v: unknown) => void }[] = [];
    for (const field of FILE_FIELDS) {
      if (field in copy) {
        slots.push({ field, get: () => copy[field], set: (v) => { copy[field] = v; } });
      }
    }
    for (const item of inputMediaObjects(copy)) {
      for (const field of ["media", "thumbnail", "cover"]) {
        if (field in item) {
          slots.push({ field, get: () => item[field], set: (v) => { item[field] = v; } });
        }
      }
    }

    for (const slot of slots) {
      const value = slot.get();
      if (value === undefined || value === null) continue;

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
        slot.set(new InputFile(
          new Blob([Buffer.from(bytes)], { type: contentType ?? "application/octet-stream" }),
          { filename: sanitizeFilename(obj.filename, contentType), contentType }
        ));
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
        slot.set(new InputFile(
          new Blob([Buffer.from(bytes)], { type: contentType }),
          { filename: sanitizeFilename(undefined, contentType), contentType }
        ));
        continue;
      }

      if (looksLikeLocalPath(value)) {
        // A file:// URL naming a file on THIS machine (stdio build) still works.
        const bare = value.replace(/^file:\/\//i, "");
        let localPath: string | null = null;
        if (bare !== value && (await this.isLocalFile(bare))) localPath = bare;
        else if (bare === value && (await this.isLocalFile(value))) localPath = value;
        if (localPath === null) throw localPathError(slot.field, value);
        const blob = await this.readLocalFile(localPath);
        slot.set(new InputFile(blob, { filename: basename(localPath) }));
      }
    }

    return copy;
  }

  /** Every http(s) URL sitting in a file field, including inside InputMedia. */
  private collectRemoteUrls(params: Record<string, unknown>): { setter: (v: unknown) => void; url: string }[] {
    const found: { setter: (v: unknown) => void; url: string }[] = [];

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

  /**
   * Replace every remote file URL with a streaming InputFile. A preflight GET
   * validates reachability and the size cap (content-length) before anything
   * is sent to Telegram, so a bad link fails with a precise error; the upload
   * itself streams from a factory that re-fetches per transport attempt, so
   * retries stay replayable and bytes are never buffered whole. A counting
   * transform enforces the cap mid-stream when no content-length was given.
   * Mutates the (already cloned) params in place; a no-op when no file field
   * holds a URL.
   */
  private async prepareRemoteFiles(params: Record<string, unknown>): Promise<void> {
    const maxFileSize = this.config.maxFileSize;
    for (const target of this.collectRemoteUrls(params)) {
      let response: Response;
      try {
        response = await fetch(target.url, { redirect: "follow", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      } catch (error) {
        throw new TelegramApiError(
          `Could not download ${target.url}: ${(error as Error).message}. The link must be directly reachable from this machine.`,
          0
        );
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new TelegramApiError(
          `Could not download ${target.url} — HTTP ${response.status}. The link must point straight at the file, with no login or hotlink protection.`,
          response.status
        );
      }
      const contentLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(contentLength) && contentLength > maxFileSize) {
        await response.body?.cancel().catch(() => undefined);
        throw new TelegramApiError(
          `${target.url} is ${(contentLength / 1048576).toFixed(1)} MB — Telegram accepts at most ` +
            `${Math.round(maxFileSize / 1048576)} MB per upload. Send a smaller file or a shorter clip.`,
          413
        );
      }
      const contentType = response.headers.get("content-type") ?? undefined;
      const filename = filenameForUrl(target.url, contentType ?? null);
      await response.body?.cancel().catch(() => undefined);

      const url = target.url;
      target.setter(new InputFile(
        async () => {
          const res = await fetch(url, { redirect: "follow" });
          if (!res.ok || !res.body) {
            await res.body?.cancel().catch(() => undefined);
            throw new Error(`Could not download ${url} — HTTP ${res.status}`);
          }
          let total = 0;
          return res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              total += chunk.byteLength;
              if (total > maxFileSize) {
                controller.error(new Error(
                  `${url} exceeds the ${Math.round(maxFileSize / 1048576)} MB upload limit`
                ));
                return;
              }
              controller.enqueue(chunk);
            },
          }));
        },
        { filename, contentType }
      ));
    }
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

  /**
   * One call through the transport (which retries 429/transient failures
   * itself), wrapped in the circuit breaker: success/failure is recorded on
   * the final outcome only. As before, 4xx answers (including a surfaced
   * 429) do not count toward opening the circuit.
   */
  private async dispatch(
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    try {
      const result = await this.api.callMethod(method, params);
      this.circuitBreaker.recordSuccess();
      return result;
    } catch (error) {
      const adapted = this.adaptError(method, error);
      const code = adapted.statusCode;
      if (!(code !== undefined && code >= 400 && code < 500)) {
        const justOpened = this.circuitBreaker.recordFailure(code || undefined);
        if (justOpened) {
          log("error", `Circuit breaker OPENED after ${this.config.circuitBreakerThreshold} failures`);
        }
      }
      throw adapted;
    }
  }

  /**
   * Map transport errors onto this client's long-standing contract:
   * TelegramApiError with statusCode/retryAfter and a "method: description"
   * message, token masked everywhere. Error causes are flattened into the
   * message (masked) rather than attached, since they can echo the
   * token-bearing request URL.
   */
  private adaptError(method: string, error: unknown): TelegramApiError {
    if (error instanceof TelegramApiError) return error;
    if (error instanceof TransportApiError) {
      return new TelegramApiError(
        `${method}: ${maskToken(error.description || "Unknown error", this.token)}`,
        error.errorCode,
        error.retryAfter
      );
    }
    if (error instanceof TimeoutError) {
      return new TelegramApiError(
        `${method}: request timed out after ${FETCH_TIMEOUT_MS / 1000}s`,
        0
      );
    }
    if (error instanceof ParseError) {
      return new TelegramApiError(`Failed to parse response from ${method}`, 502);
    }
    if (error instanceof NetworkError) {
      // A 5xx with a non-envelope body arrives as NetworkError("Server error
      // 502 …") — keep the real status instead of flattening it to 0.
      const serverError = /^Server error (\d{3})\b/.exec(error.message);
      if (serverError) {
        return new TelegramApiError(
          maskToken(`${method}: ${error.message}`, this.token),
          Number(serverError[1])
        );
      }
      // Remote-file stream failures (re-fetch HTTP error, mid-stream size
      // cap) surface through the transport as network errors; preserve the
      // precise status the preflight path would have reported.
      // fetch wraps body-stream errors, so walk the whole cause chain.
      const causeMessages: string[] = [];
      let cause: unknown = error.cause;
      while (cause instanceof Error && causeMessages.length < 5) {
        causeMessages.push(cause.message);
        cause = cause.cause;
      }
      const causeMessage = causeMessages.find((m) =>
        /^Could not download .* — HTTP \d{3}$/.test(m) ||
        /exceeds the \d+ MB upload limit$/.test(m)
      ) ?? causeMessages[0] ?? "";
      const downloadError = /^Could not download .* — HTTP (\d{3})$/.exec(causeMessage);
      if (downloadError) {
        return new TelegramApiError(maskToken(causeMessage, this.token), Number(downloadError[1]));
      }
      if (/exceeds the \d+ MB upload limit$/.test(causeMessage)) {
        return new TelegramApiError(maskToken(causeMessage, this.token), 413);
      }
      const suffix = causeMessage ? `: ${causeMessage}` : "";
      return new TelegramApiError(
        maskToken(`${method}: network request failed${suffix}`, this.token),
        0
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    return new TelegramApiError(maskToken(message, this.token), 0);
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
    if (this.config.allowedUploadDirs.length > 0) {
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
  async downloadFile(fileId: string, destDir: string): Promise<string> {
    const { fileName, data } = await this.fetchFile(fileId);
    const destPath = resolve(normalize(join(destDir, fileName)));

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
