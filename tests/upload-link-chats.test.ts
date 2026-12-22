import { describe, it, expect, vi, afterEach } from "vitest";
import worker, { type Env } from "../src/worker.js";
import { R2BucketLike } from "../src/core/file-store.js";
import { signUploadTicket } from "../src/core/upload-ticket.js";

function fakeBucket() {
  const objects = new Map<string, string>();
  const puts = vi.fn();
  const bucket: R2BucketLike = {
    async put(key, value) { puts(key); objects.set(key, value as string); },
    async get(key) {
      const data = objects.get(key);
      return data === undefined ? null : { body: new Response(data).body!, size: data.length, uploaded: new Date(), etag: "x" };
    },
    async delete(key) { objects.delete(key); },
    // One key per page, to exercise pagination.
    async list({ prefix, cursor }) {
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix));
      const i = Number(cursor ?? 0);
      const truncated = i + 1 < keys.length;
      return { objects: keys.slice(i, i + 1).map((key) => ({ key })), truncated, cursor: truncated ? String(i + 1) : undefined };
    },
  };
  return { bucket, puts };
}

const baseEnv = (): Env => ({
  TELEGRAM_BOT_TOKEN: "123:test-token",
  MCP_AUTH_TOKEN: "secret-token",
  WEBHOOK_SECRET: "hook",
  TELEGRAM_META_MODE: "true",
});

async function tool(env: Env, name: string, args: Record<string, unknown>): Promise<string> {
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
    env
  );
  const body = (await res.json()) as { result: { content: { text: string }[] } };
  return body.result.content[0].text;
}

function upload(url: string, fields: Record<string, string> = {}, fileField = "document") {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  form.set(fileField, new Blob(["data"]), "report.pdf");
  return worker.fetch(new Request(url, { method: "POST", body: form }), baseEnv());
}

function webhook(env: Env, update: unknown, secret = "hook") {
  return worker.fetch(
    new Request("https://worker.example/webhook", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": secret },
      body: JSON.stringify(update),
    }),
    env
  );
}

const telegramOk = (result: unknown) => ({ status: 200, json: async () => ({ ok: true, result }) });

afterEach(() => vi.unstubAllGlobals());

describe("get_upload_link", () => {
  it("returns a curl command that uploads without the token, locked to its chat", async () => {
    const mockFetch = vi.fn().mockResolvedValue(telegramOk({ message_id: 5 }));
    vi.stubGlobal("fetch", mockFetch);

    const text = await tool(baseEnv(), "get_upload_link", { chat_id: -100123, caption: "it's تقرير" });
    expect(text).not.toContain("secret-token");
    const url = /'(https:[^']+)'/.exec(text)![1];

    const res = await upload(url, { chat_id: "999", caption: "hijack", method: "sendPhoto" });
    expect(res.status).toBe(200);
    const [apiUrl, init] = mockFetch.mock.calls[0];
    expect(String(apiUrl)).toContain("/sendDocument");
    expect(init.body.get("chat_id")).toBe("-100123");
    expect(init.body.get("caption")).toBe("it's تقرير");
    expect(init.body.get("document").name).toBe("report.pdf");
  });

  it("rejects forged, expired and wrong-field uploads without calling Telegram", async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
    const ticket = { field: "document", params: { chat_id: 1 }, exp: Date.now() + 60_000 };
    const link = (t: string) => `https://worker.example/upload?ticket=${t}`;

    expect((await upload(link(await signUploadTicket(ticket, "other")))).status).toBe(401);
    expect((await upload(link(await signUploadTicket({ ...ticket, exp: Date.now() - 1 }, "secret-token")))).status).toBe(401);
    expect((await upload(link("garbage"))).status).toBe(401);
    expect((await upload(link(await signUploadTicket(ticket, "secret-token")), {}, "photo")).status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("list_chats", () => {
  it("lists chats from webhook updates and sends, with live status", async () => {
    const { bucket, puts } = fakeBucket();
    const env = { ...baseEnv(), FILES: bucket };
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      String(url).endsWith("/getChatMember")
        ? telegramOk({ status: "administrator", can_post_messages: true })
        : telegramOk({ message_id: 1, chat: { id: 7, type: "private", first_name: "A" } })
    ));

    const added = {
      my_chat_member: { chat: { id: -1001, type: "channel", title: "News" }, new_chat_member: { status: "administrator" } },
    };
    await webhook(env, added);
    await webhook(env, added);
    await webhook(env, { channel_post: { chat: { id: -1001, type: "channel", title: "News" } } });
    expect(puts).toHaveBeenCalledTimes(1); // unchanged chats are not rewritten
    await tool(env, "telegram_call", { method: "sendMessage", params: { chat_id: 7, text: "hi" } });

    const all = JSON.parse(await tool(env, "list_chats", {}));
    expect(all.count).toBe(2);
    expect(all.chats).toContainEqual({ id: -1001, type: "channel", title: "News", status: "administrator", can_post: true });
    expect(all.chats).toContainEqual({ id: 7, type: "private", title: "A" });
    expect(JSON.parse(await tool(env, "list_chats", { type: "channel" })).count).toBe(1);
  });

  it("ignores updates that are not proven to come from Telegram", async () => {
    const { bucket, puts } = fakeBucket();
    const update = { message: { chat: { id: 1, type: "private" } } };
    expect((await webhook({ ...baseEnv(), FILES: bucket }, update, "wrong")).status).toBe(401);
    expect((await webhook({ ...baseEnv(), WEBHOOK_SECRET: undefined, FILES: bucket }, update)).status).toBe(200);
    expect(puts).not.toHaveBeenCalled();
  });
});
