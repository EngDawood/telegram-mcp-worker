import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import worker, { type Env } from "../src/worker.js";
import type { R2BucketLike } from "../src/core/file-store.js";
import { contentTypeFor } from "../src/core/file-store.js";
import { searchMethods } from "../src/mcp/methods/index.js";
import { findFormat } from "../src/mcp/formats.js";
import { Trail } from "../src/trail/trail.js";
import { FileTrailStorage, R2TrailStorage } from "../src/trail/trail-storage.js";

/** In-memory bucket that honours onlyIf like R2 does. */
function fakeBucket(): R2BucketLike {
  const objects = new Map<string, { data: ArrayBuffer; etag: string; type?: string }>();
  let version = 0;
  return {
    async put(key, value, options) {
      const current = objects.get(key);
      const cond = options?.onlyIf;
      if (cond instanceof Headers ? current : cond && current?.etag !== cond.etagMatches) return null;
      const data = typeof value === "string" ? (new TextEncoder().encode(value).buffer as ArrayBuffer) : value;
      objects.set(key, { data, etag: String(++version), type: options?.httpMetadata?.contentType });
      return {};
    },
    async get(key) {
      const o = objects.get(key);
      return o
        ? { body: new Response(o.data).body!, etag: o.etag, size: o.data.byteLength, uploaded: new Date(), httpMetadata: { contentType: o.type } }
        : null;
    },
    async delete(key) { objects.delete(key); },
    async list({ prefix }) {
      return { objects: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false };
    },
  };
}

const env = (FILES?: R2BucketLike): Env => ({
  TELEGRAM_BOT_TOKEN: "123:test-token",
  MCP_AUTH_TOKEN: "secret-token",
  TELEGRAM_META_MODE: "true",
  FILES,
});

async function tool(e: Env, name: string, args: Record<string, unknown>) {
  const res = await worker.fetch(
    new Request("https://worker.example/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-token",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
    e
  );
  const { result } = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
  return { text: result.content[0].text, isError: result.isError ?? false };
}

const telegramOk = (result: unknown) => ({ ok: true, status: 200, json: async () => ({ ok: true, result }) });

afterEach(() => vi.unstubAllGlobals());

describe("TRAIL on the Worker", () => {
  it("reads back in a later request what mark_trail recorded", async () => {
    const e = env(fakeBucket());
    const marked = await tool(e, "mark_trail", { content_id: "rss:item:1", action: "posted", requester: "daily" });
    expect(marked.text).toContain("recorded");
    expect((await tool(e, "get_trail", { content_id: "rss:item:" })).text).toContain("posted rss:item:1");
    expect((await tool(e, "get_trail_stats", {})).text).toContain("Total entries: 1");
  });

  it("reports an error when nothing can be stored", async () => {
    const args = { content_id: "a:b:1", action: "posted", requester: "r" };
    const none = await tool(env(), "mark_trail", args);
    expect(none).toMatchObject({ isError: true });
    expect(none.text).toContain("FILES");
    expect((await tool(env(), "get_trail", {})).isError).toBe(true);

    const broken = fakeBucket();
    broken.put = async () => { throw new Error("R2 down"); };
    const failed = await tool(env(broken), "mark_trail", args);
    expect(failed).toMatchObject({ isError: true });
    expect(failed.text).toContain("R2 down");
  });

  it("logs a telegram_call that carries _trail, without sending _trail to Telegram", async () => {
    const mockFetch = vi.fn().mockResolvedValue(telegramOk({ message_id: 7, chat: { id: -1, type: "channel" } }));
    vi.stubGlobal("fetch", mockFetch);
    const e = env(fakeBucket());
    await tool(e, "telegram_call", {
      method: "sendMessage",
      params: { chat_id: "-1", text: "hi", _trail: { content_id: "rss:item:2", requester: "daily" } },
    });
    expect(JSON.stringify(mockFetch.mock.calls)).not.toContain("_trail");
    expect((await tool(e, "get_trail", {})).text).toContain("posted rss:item:2 (req: daily) — platform=telegram, platform_id=7");
  });

  it("still reports the post as sent when logging fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(telegramOk({ message_id: 7 })));
    const res = await tool(env(), "telegram_call", {
      method: "sendMessage",
      params: { chat_id: "-1", text: "hi", _trail: { content_id: "x:y:1", requester: "daily" } },
    });
    expect(res.isError).toBe(false);
    expect(res.text).toContain("Sent, but not logged in TRAIL");
  });

  it("keeps every entry when several requests write at once", async () => {
    const bucket = fakeBucket();
    await Promise.all([1, 2, 3, 4].map((i) => new Trail(new R2TrailStorage(bucket)).append(`a:b:${i}`, "posted", "r")));
    expect((await new Trail(new R2TrailStorage(bucket)).query()).total).toBe(4);
  });

  it("still works on a local file", async () => {
    const file = join(await mkdtemp(join(tmpdir(), "trail-")), "data", "trail.jsonl");
    const trail = new Trail(new FileTrailStorage(file));
    expect((await trail.query()).total).toBe(0);
    await trail.append("a:b:1", "posted", "r");
    expect((await trail.query()).total).toBe(1);
  });
});

describe("telegram_find", () => {
  it.each([
    ["send photo", "sendPhoto"],
    ["send poll", "sendPoll"],
    ["forward message", "forwardMessage"],
    ["send_message", "sendMessage"],
    ["sendDocument", "sendDocument"],
    ["send photos", "sendPhoto"],
  ])("%s finds %s first", (query, method) => {
    expect(searchMethods(query)[0]?.apiMethod).toBe(method);
  });

  it("needs every word and a usable word", () => {
    expect(searchMethods("photo zebra")).toEqual([]);
    expect(searchMethods("???")).toEqual([]);
  });

  it("shows only names telegram_call accepts", async () => {
    const { text } = await tool(env(), "telegram_find", { query: "send photo" });
    expect(text).toContain("**sendPhoto**");
    expect(text).not.toContain("send_photo");
  });

  it("telegram_format accepts the same names", () => {
    expect(findFormat("sendMediaGroup")?.topic).toBe("media");
    expect(findFormat("sendPoll")?.topic).toBe("poll");
  });
});

describe("download_file", () => {
  it("uses the given filename and labels a docx as Word, still as an attachment", async () => {
    const mockFetch = vi.fn().mockImplementation(async (url: string) =>
      String(url).includes("/file/bot")
        ? new Response("data")
        : telegramOk({ file_id: "f", file_path: "documents/file_61.docx" })
    );
    vi.stubGlobal("fetch", mockFetch);
    const e = env(fakeBucket());
    const result = JSON.parse((await tool(e, "download_file", { file_id: "f", filename: "تقرير" })).text);
    expect(decodeURI(result.url)).toMatch(/\/تقرير\.docx$/);
    expect(result.content_type).toBe(contentTypeFor("a.docx"));
    expect(result.content_type).toContain("wordprocessingml");

    const served = await worker.fetch(new Request(result.url), e);
    expect(served.headers.get("content-type")).toContain("wordprocessingml");
    expect(served.headers.get("content-disposition")).toMatch(/^attachment/);
  });
});
