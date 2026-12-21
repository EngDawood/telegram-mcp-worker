import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelegramClient, TelegramApiError } from "../src/telegram/telegram-client.js";
import { Config } from "../src/core/config.js";

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    botToken: "123:test-token",
    globalRateLimit: 100,
    perChatRateLimit: 100,
    maxRetries: 1,
    circuitBreakerThreshold: 5,
    circuitBreakerCooldown: 30000,
    allowedUploadDirs: [],
    maxFileSize: 50 * 1024 * 1024,
    metaMode: false,
    ...overrides,
  };
}

/** A real Response carrying Telegram's { ok, result } envelope. */
function ok(result: unknown): Response {
  return new Response(JSON.stringify({ ok: true, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function apiError(code: number, description: string, parameters?: object): Response {
  return new Response(
    JSON.stringify({ ok: false, error_code: code, description, parameters }),
    { status: code, headers: { "content-type": "application/json" } }
  );
}

/** Read a captured fetch body (urlencoded, multipart stream, or Blob) as text. */
async function bodyText(init: { body?: unknown }): Promise<string> {
  const body = init.body;
  if (body instanceof URLSearchParams) return body.toString();
  if (typeof body === "string") return body;
  return new Response(body as BodyInit).text();
}

/** One part of a multipart body, by field name. */
function formField(
  text: string,
  name: string
): { filename?: string; contentType?: string; value: string } | null {
  const match = new RegExp(
    `name="${name}"(?:; filename="([^"]*)")?(?:\\r\\nContent-Type: ([^\\r]+))?\\r\\n\\r\\n([\\s\\S]*?)(?=\\r\\n--)`
  ).exec(text);
  return match
    ? { filename: match[1], contentType: match[2], value: match[3] }
    : null;
}

describe("TelegramClient", () => {
  let client: TelegramClient;

  beforeEach(() => {
    client = new TelegramClient(makeConfig());
  });

  afterEach(() => {
    client.destroy();
    vi.unstubAllGlobals();
  });

  it("applies default chat_id", async () => {
    const clientWithDefault = new TelegramClient(makeConfig({ defaultChatId: "-100999" }));
    const mockFetch = vi.fn().mockImplementation(() => Promise.resolve(ok({ message_id: 1 })));
    vi.stubGlobal("fetch", mockFetch);

    await clientWithDefault.call("sendMessage", { text: "hello" });

    const body = new URLSearchParams(await bodyText(mockFetch.mock.calls[0][1]));
    expect(body.get("chat_id")).toBe("-100999");
    expect(body.get("text")).toBe("hello");
    clientWithDefault.destroy();
  });

  it("does not override explicit chat_id with default", async () => {
    const clientWithDefault = new TelegramClient(makeConfig({ defaultChatId: "-100999" }));
    const mockFetch = vi.fn().mockImplementation(() => Promise.resolve(ok(true)));
    vi.stubGlobal("fetch", mockFetch);

    await clientWithDefault.call("sendMessage", { chat_id: 42, text: "hello" });

    const body = new URLSearchParams(await bodyText(mockFetch.mock.calls[0][1]));
    expect(body.get("chat_id")).toBe("42");
    clientWithDefault.destroy();
  });

  it("dispatches an arbitrary Bot API method by name", async () => {
    const mockFetch = vi.fn().mockImplementation(() => Promise.resolve(ok({ id: 5 })));
    vi.stubGlobal("fetch", mockFetch);

    const result = await client.call("getChat", { chat_id: "@somechannel" });

    expect(result).toEqual({ id: 5 });
    expect(String(mockFetch.mock.calls[0][0])).toBe(
      "https://api.telegram.org/bot123:test-token/getChat"
    );
    const body = new URLSearchParams(await bodyText(mockFetch.mock.calls[0][1]));
    expect(body.get("chat_id")).toBe("@somechannel");
  });

  it("throws TelegramApiError on API error, preserving statusCode and message format", async () => {
    const mockFetch = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(apiError(400, "Bad Request: chat not found"))
      );
    vi.stubGlobal("fetch", mockFetch);

    const error = await client
      .call("sendMessage", { chat_id: 1, text: "hi" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TelegramApiError);
    expect((error as TelegramApiError).statusCode).toBe(400);
    expect((error as Error).message).toBe("sendMessage: Bad Request: chat not found");
  });

  it("masks token in error messages", async () => {
    const mockFetch = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(apiError(401, "Unauthorized: token 123:test-token is invalid"))
      );
    vi.stubGlobal("fetch", mockFetch);

    const error = await client.call("getMe", {}).catch((e: unknown) => e);
    expect((error as Error).message).not.toContain("123:test-token");
    expect((error as Error).message).toContain("***");
  });

  it("masks token in network error messages", async () => {
    const mockFetch = vi
      .fn()
      .mockRejectedValue(
        new Error("fetch failed: https://api.telegram.org/bot123:test-token/getMe")
      );
    vi.stubGlobal("fetch", mockFetch);

    const error = await client.call("getMe", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TelegramApiError);
    expect((error as Error).message).not.toContain("123:test-token");
    expect((error as Error).message).toContain("***");
  });

  it("retries on 429 with retry_after", async () => {
    let callCount = 0;
    const mockFetch = vi.fn().mockImplementation(() => {
      callCount++;
      return Promise.resolve(
        callCount === 1
          ? apiError(429, "Too Many Requests", { retry_after: 0 })
          : ok(true)
      );
    });
    vi.stubGlobal("fetch", mockFetch);

    const clientRetry = new TelegramClient(makeConfig({ maxRetries: 3 }));
    const result = await clientRetry.call("getMe", {});
    expect(result).toBe(true);
    expect(callCount).toBe(2);
    clientRetry.destroy();
  });

  it("surfaces a 429 whose retry_after exceeds the cap instead of hanging", async () => {
    const mockFetch = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(apiError(429, "Too Many Requests", { retry_after: 3600 }))
      );
    vi.stubGlobal("fetch", mockFetch);

    const clientRetry = new TelegramClient(makeConfig({ maxRetries: 3 }));
    const error = await clientRetry.call("getMe", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TelegramApiError);
    expect((error as TelegramApiError).statusCode).toBe(429);
    expect((error as TelegramApiError).retryAfter).toBe(3600);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    clientRetry.destroy();
  });

  it("does not retry on 4xx errors (except 429)", async () => {
    const mockFetch = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(apiError(400, "Bad Request: chat not found"))
      );
    vi.stubGlobal("fetch", mockFetch);

    await expect(client.call("sendMessage", { chat_id: 1, text: "hi" }))
      .rejects.toThrow(TelegramApiError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("applies default thread_id", async () => {
    const clientWithThread = new TelegramClient(makeConfig({ defaultThreadId: 42 }));
    const mockFetch = vi.fn().mockImplementation(() => Promise.resolve(ok(true)));
    vi.stubGlobal("fetch", mockFetch);

    await clientWithThread.call("sendMessage", { chat_id: 1, text: "hello" });

    const body = new URLSearchParams(await bodyText(mockFetch.mock.calls[0][1]));
    expect(body.get("message_thread_id")).toBe("42");
    clientWithThread.destroy();
  });

  it("does not override explicit thread_id with default", async () => {
    const clientWithThread = new TelegramClient(makeConfig({ defaultThreadId: 42 }));
    const mockFetch = vi.fn().mockImplementation(() => Promise.resolve(ok(true)));
    vi.stubGlobal("fetch", mockFetch);

    await clientWithThread.call("sendMessage", { chat_id: 1, text: "hello", message_thread_id: 99 });

    const body = new URLSearchParams(await bodyText(mockFetch.mock.calls[0][1]));
    expect(body.get("message_thread_id")).toBe("99");
    clientWithThread.destroy();
  });

  it("uploads local files inside sendMediaGroup via attach://", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tg-attach-"));
    const first = join(dir, "a.jpg");
    const second = join(dir, "b.jpg");
    await writeFile(first, Buffer.from([0xff, 0xd8, 0xff]));
    await writeFile(second, Buffer.from([0xff, 0xd8, 0xff]));

    const mockFetch = vi.fn().mockImplementation(() => Promise.resolve(ok([])));
    vi.stubGlobal("fetch", mockFetch);

    await client.call("sendMediaGroup", {
      chat_id: 1,
      media: [
        { type: "photo", media: first, caption: "a" },
        { type: "photo", media: second },
      ],
    });

    const text = await bodyText(mockFetch.mock.calls[0][1]);
    const media = JSON.parse(formField(text, "media")!.value);
    expect(media[0].media).toMatch(/^attach:\/\//);
    expect(media[1].media).toMatch(/^attach:\/\//);
    expect(media[0].media).not.toBe(media[1].media);
    for (const entry of media) {
      const part = formField(text, entry.media.replace("attach://", ""));
      expect(part).not.toBeNull();
      expect(part!.filename).toMatch(/^[ab]\.jpg$/);
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("uploads local files inside rich_message.media via attach://", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tg-rich-"));
    const clip = join(dir, "trailer.mp4");
    const cover = join(dir, "cover.jpg");
    await writeFile(clip, Buffer.from([0x00, 0x00, 0x00, 0x18]));
    await writeFile(cover, Buffer.from([0xff, 0xd8, 0xff]));

    const mockFetch = vi.fn().mockImplementation(() => Promise.resolve(ok({})));
    vi.stubGlobal("fetch", mockFetch);

    await client.call("sendRichMessage", {
      chat_id: 1,
      rich_message: {
        markdown: "# Post\n\n![](tg://video?id=trailer \"Caption\")",
        media: [{ id: "trailer", media: { type: "video", media: clip, cover } }],
      },
    });

    const text = await bodyText(mockFetch.mock.calls[0][1]);
    const rich = JSON.parse(formField(text, "rich_message")!.value);
    expect(rich.media[0].id).toBe("trailer");
    expect(rich.media[0].media.media).toMatch(/^attach:\/\//);
    expect(rich.media[0].media.cover).toMatch(/^attach:\/\//);
    expect(rich.media[0].media.media).not.toBe(rich.media[0].media.cover);
    for (const ref of [rich.media[0].media.media, rich.media[0].media.cover]) {
      expect(formField(text, ref.replace("attach://", ""))).not.toBeNull();
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("accepts rich_message passed as a JSON string", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tg-rich-str-"));
    const clip = join(dir, "clip.mp4");
    await writeFile(clip, Buffer.from([0x00, 0x00, 0x00, 0x18]));

    const mockFetch = vi.fn().mockImplementation(() => Promise.resolve(ok({})));
    vi.stubGlobal("fetch", mockFetch);

    await client.call("sendRichMessage", {
      chat_id: 1,
      rich_message: JSON.stringify({
        markdown: "![](tg://video?id=v0)",
        media: [{ id: "v0", media: { type: "video", media: clip } }],
      }),
    });

    const text = await bodyText(mockFetch.mock.calls[0][1]);
    const rich = JSON.parse(formField(text, "rich_message")!.value);
    expect(rich.media[0].media.media).toMatch(/^attach:\/\//);
    await rm(dir, { recursive: true, force: true });
  });

  it("accepts media passed as a JSON string", async () => {
    const mockFetch = vi.fn().mockImplementation(() => Promise.resolve(ok([])));
    vi.stubGlobal("fetch", mockFetch);

    await client.call("sendMediaGroup", {
      chat_id: 1,
      media: JSON.stringify([{ type: "photo", media: "AgACAgIAAxkBAAI-file-id" }]),
    });

    const body = new URLSearchParams(await bodyText(mockFetch.mock.calls[0][1]));
    const media = JSON.parse(body.get("media")!);
    expect(media[0].media).toBe("AgACAgIAAxkBAAI-file-id");
  });

  it("uploads media URLs as multipart instead of letting Telegram fetch them", async () => {
    // Telegram's own URL fetching caps at 5 MB for photos and 20 MB for other files.
    const videoBytes = Buffer.alloc(64, 7);
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (String(url).startsWith("https://cdn.example.com/")) {
        return Promise.resolve(
          new Response(videoBytes, {
            status: 200,
            headers: {
              "content-type": "video/mp4",
              "content-length": String(videoBytes.byteLength),
            },
          })
        );
      }
      return Promise.resolve(ok({ message_id: 7 }));
    });
    vi.stubGlobal("fetch", mockFetch);

    const result = await client.call("sendVideo", {
      chat_id: 1,
      video: "https://cdn.example.com/clip.mp4",
    });

    expect(result).toEqual({ message_id: 7 });
    const apiCall = mockFetch.mock.calls.find((c) => String(c[0]).includes("api.telegram.org"))!;
    expect(apiCall[1].headers["content-type"]).toMatch(/^multipart\/form-data/);
    const text = await bodyText(apiCall[1]);
    const video = formField(text, "video");
    expect(video).not.toBeNull();
    expect(video!.filename).toBe("clip.mp4");
  });

  it("uploads every URL inside a media group", async () => {
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (String(url).startsWith("https://cdn.example.com/")) {
        return Promise.resolve(
          new Response(Buffer.alloc(8), {
            status: 200,
            headers: { "content-type": "image/jpeg", "content-length": "8" },
          })
        );
      }
      return Promise.resolve(ok([]));
    });
    vi.stubGlobal("fetch", mockFetch);

    await client.call("sendMediaGroup", {
      chat_id: 1,
      media: [
        { type: "photo", media: "https://cdn.example.com/a.jpg" },
        { type: "photo", media: "https://cdn.example.com/b.jpg" },
      ],
    });

    const apiCall = mockFetch.mock.calls.find((c) => String(c[0]).includes("api.telegram.org"))!;
    const text = await bodyText(apiCall[1]);
    const media = JSON.parse(formField(text, "media")!.value);
    expect(media[0].media).toMatch(/^attach:\/\//);
    expect(media[1].media).toMatch(/^attach:\/\//);
    expect(media[0].media).not.toBe(media[1].media);
    for (const entry of media) {
      expect(formField(text, entry.media.replace("attach://", ""))).not.toBeNull();
    }
  });

  it("reports an unreachable link instead of hiding it", async () => {
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (String(url).startsWith("https://cdn.example.com/")) {
        return Promise.resolve(new Response("forbidden", { status: 403 }));
      }
      return Promise.resolve(ok({}));
    });
    vi.stubGlobal("fetch", mockFetch);

    await expect(client.call("sendVideo", { chat_id: 1, video: "https://cdn.example.com/clip.mp4" }))
      .rejects.toThrow(/HTTP 403/);
    // Nothing was sent to Telegram — the failure is surfaced, not papered over.
    expect(mockFetch.mock.calls.some((c) => String(c[0]).includes("api.telegram.org"))).toBe(false);
  });

  it("preserves the HTTP status when the streaming re-fetch fails", async () => {
    let cdnCalls = 0;
    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: { body?: unknown }) => {
      if (String(url).startsWith("https://cdn.example.com/")) {
        cdnCalls++;
        // Preflight succeeds; the upload stream's re-fetch is refused.
        return Promise.resolve(
          cdnCalls === 1
            ? new Response(Buffer.alloc(8), {
                status: 200,
                headers: { "content-type": "video/mp4", "content-length": "8" },
              })
            : new Response("forbidden", { status: 403 })
        );
      }
      // A real fetch consumes the upload stream; do the same so its error surfaces.
      await new Response(init?.body as BodyInit).text();
      return ok({});
    });
    vi.stubGlobal("fetch", mockFetch);

    const error = await client
      .call("sendVideo", { chat_id: 1, video: "https://cdn.example.com/clip.mp4" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TelegramApiError);
    expect((error as TelegramApiError).statusCode).toBe(403);
  });

  it("reports a file over the upload limit with its real size", async () => {
    const small = new TelegramClient(makeConfig({ maxFileSize: 32 }));
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (String(url).startsWith("https://cdn.example.com/")) {
        return Promise.resolve(
          new Response(Buffer.alloc(1024), {
            status: 200,
            headers: { "content-type": "video/mp4", "content-length": "1024" },
          })
        );
      }
      return Promise.resolve(ok({}));
    });
    vi.stubGlobal("fetch", mockFetch);

    await expect(small.call("sendVideo", { chat_id: 1, video: "https://cdn.example.com/big.mp4" }))
      .rejects.toThrow(/Telegram accepts at most/);
    expect(mockFetch.mock.calls.some((c) => String(c[0]).includes("api.telegram.org"))).toBe(false);
    small.destroy();
  });
});

describe("byte uploads and local paths", () => {
  let client: TelegramClient;
  beforeEach(() => { client = new TelegramClient(makeConfig()); });
  afterEach(() => { client.destroy(); vi.unstubAllGlobals(); });

  function okFetch() {
    const mockFetch = vi.fn().mockImplementation(() => Promise.resolve(ok({ message_id: 9 })));
    vi.stubGlobal("fetch", mockFetch);
    return mockFetch;
  }

  it("uploads a base64 document object as multipart with bytes, filename and params intact", async () => {
    const mockFetch = okFetch();
    const bytes = Buffer.from("PK\x03\x04 fake zip bytes");
    await client.call("sendDocument", {
      chat_id: "-1004491533337",
      caption: "CNE 322 - Solar Tracker Lab Project",
      document: { base64: bytes.toString("base64"), filename: "CNE322_SolarTracker.zip", content_type: "application/zip" },
    });
    const text = await bodyText(mockFetch.mock.calls[0][1]);
    expect(formField(text, "chat_id")!.value).toBe("-1004491533337");
    expect(formField(text, "caption")!.value).toBe("CNE 322 - Solar Tracker Lab Project");
    const file = formField(text, "document")!;
    expect(file.filename).toBe("CNE322_SolarTracker.zip");
    expect(file.contentType).toBe("application/zip");
    expect(file.value).toContain("fake zip bytes");
  });

  it("uploads base64 inside sendMediaGroup via attach://", async () => {
    const mockFetch = okFetch();
    await client.call("sendMediaGroup", {
      chat_id: 1,
      media: [{ type: "document", media: { base64: Buffer.from("hi").toString("base64"), filename: "a.txt" } }],
    });
    const text = await bodyText(mockFetch.mock.calls[0][1]);
    const media = JSON.parse(formField(text, "media")!.value);
    expect(media[0].media).toMatch(/^attach:\/\//);
    const part = formField(text, media[0].media.replace("attach://", ""))!;
    expect(part.filename).toBe("a.txt");
    expect(part.value).toBe("hi");
  });

  it("accepts a data: URI as an upload", async () => {
    const mockFetch = okFetch();
    await client.call("sendDocument", {
      chat_id: 1,
      document: `data:text/plain;base64,${Buffer.from("hello").toString("base64")}`,
    });
    const text = await bodyText(mockFetch.mock.calls[0][1]);
    expect(formField(text, "document")!.value).toBe("hello");
  });

  it("uploads /upload attachments as multipart parts keyed by field name", async () => {
    const mockFetch = okFetch();
    const attachments = new Map([
      ["document", { blob: new Blob(["zip-bytes"], { type: "application/zip" }), filename: "report.zip" }],
      ["thumbnail", { blob: new Blob(["thumb"], { type: "image/jpeg" }), filename: "thumb.jpg" }],
    ]);
    const result = await client.uploadWithAttachments(
      "sendDocument",
      { chat_id: 1, caption: "via curl" },
      attachments
    );
    expect(result).toEqual({ message_id: 9 });
    expect(String(mockFetch.mock.calls[0][0])).toContain("/sendDocument");
    const text = await bodyText(mockFetch.mock.calls[0][1]);
    expect(formField(text, "caption")!.value).toBe("via curl");
    const document = formField(text, "document")!;
    expect(document.filename).toBe("report.zip");
    expect(document.contentType).toBe("application/zip");
    expect(document.value).toBe("zip-bytes");
    expect(formField(text, "thumbnail")!.value).toBe("thumb");
  });

  it.each([
    "/tmp/cne322/zipout/CNE322_SolarTracker.zip",
    "file:///tmp/cne322/zipout/CNE322_SolarTracker.zip",
    "/home/claude/test.txt",
    "C:\\Users\\agent\\report.zip",
    "CNE322_SolarTracker.zip",
    "zipout/CNE322_SolarTracker.zip",
  ])("rejects local path %s fast with guidance and no Telegram call", async (path) => {
    const mockFetch = okFetch();
    await expect(client.call("sendDocument", { chat_id: 1, document: path }))
      .rejects.toThrow(/local path/i);
    await expect(client.call("sendDocument", { chat_id: 1, document: path }))
      .rejects.toThrow(/base64|curl/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("passes a file_id string through unchanged", async () => {
    const mockFetch = okFetch();
    await client.call("sendDocument", { chat_id: 1, document: "BQACAgIAAxkBAAI-file-id" });
    const body = new URLSearchParams(await bodyText(mockFetch.mock.calls[0][1]));
    expect(body.get("document")).toBe("BQACAgIAAxkBAAI-file-id");
  });

  it("rejects invalid base64 without calling Telegram", async () => {
    const mockFetch = okFetch();
    await expect(client.call("sendDocument", {
      chat_id: 1, document: { base64: "not!base64!", filename: "x.zip" },
    })).rejects.toThrow(/base64/i);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("rejects a base64 upload over the size cap without calling Telegram", async () => {
    const small = new TelegramClient(makeConfig({ maxFileSize: 16 }));
    const mockFetch = okFetch();
    await expect(small.call("sendDocument", {
      chat_id: 1,
      document: { base64: Buffer.alloc(64).toString("base64"), filename: "big.zip" },
    })).rejects.toThrow(/too large|exceeds|limit/i);
    expect(mockFetch).not.toHaveBeenCalled();
    small.destroy();
  });
});
