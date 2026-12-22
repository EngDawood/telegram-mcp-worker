import { describe, it, expect, vi, afterEach } from "vitest";
import { TelegramClient } from "../src/telegram/telegram-client.js";
import { loadConfig } from "../src/core/config.js";

const makeClient = (env: Record<string, string> = {}) =>
  new TelegramClient(loadConfig({ TELEGRAM_BOT_TOKEN: "123:SECRET", TELEGRAM_MAX_RETRIES: "1", ...env }));

afterEach(() => vi.unstubAllGlobals());

describe("TelegramClient safety", () => {
  it("masks the token in network errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => { throw new Error(`fetch failed: ${url}`); }));
    const client = makeClient();
    const error: Error = await client.call("getMe", {}).then(() => { throw new Error("should fail"); }, (e) => e);
    client.destroy();
    expect(error.message).toContain("fetch failed");
    expect(`${error.message} ${error.stack}`).not.toContain("SECRET");
  });

  it("reports a long flood wait at once instead of sleeping", async () => {
    const mockFetch = vi.fn(async () => Response.json(
      { ok: false, error_code: 429, description: "Too Many Requests: retry after 300", parameters: { retry_after: 300 } },
      { status: 429 }
    ));
    vi.stubGlobal("fetch", mockFetch);
    const client = makeClient();
    await expect(client.call("getMe", {})).rejects.toMatchObject({ statusCode: 429, retryAfter: 300 });
    client.destroy();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["content-length says so", { "content-length": "999999" }],
    ["the stream runs past the limit", undefined],
  ])("stops downloading an oversized URL when %s", async (_name, headers) => {
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) { pulled++; c.enqueue(new Uint8Array(400)); }, // endless
      cancel() { cancelled = true; },
    });
    const mockFetch = vi.fn(async () => new Response(body, { headers }));
    vi.stubGlobal("fetch", mockFetch);
    const client = makeClient({ TELEGRAM_MAX_FILE_SIZE: "1000" });
    await expect(client.call("sendVideo", { chat_id: 1, video: "https://x.example/v.mp4" })).rejects.toMatchObject({ statusCode: 413 });
    client.destroy();
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(6);
    expect(mockFetch).toHaveBeenCalledTimes(1); // Telegram never called
  });

  it("still uploads a streamed file intact", async () => {
    const parts = ["abc", "def"];
    let sent: FormData | undefined;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { body: FormData }) => {
      if (!String(url).includes("api.telegram.org")) {
        return new Response(new ReadableStream({
          pull(c) { const p = parts.shift(); if (p) c.enqueue(new TextEncoder().encode(p)); else c.close(); },
        }));
      }
      sent = init!.body;
      return Response.json({ ok: true, result: { message_id: 1 } });
    }));
    const client = makeClient();
    await client.call("sendVideo", { chat_id: 1, video: "https://x.example/v.mp4" });
    client.destroy();
    const file = sent!.get("video") as File;
    expect(file.name).toBe("v.mp4");
    expect(await file.text()).toBe("abcdef");
  });
});
