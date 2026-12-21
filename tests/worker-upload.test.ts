import { describe, it, expect, vi, afterEach } from "vitest";
import worker from "../src/worker.js";

const ENV = { TELEGRAM_BOT_TOKEN: "123:test-token", MCP_AUTH_TOKEN: "secret-token" };

/** File global is missing on Node 18; FormData creates the File for us. */
function filePart(parts: BlobPart[], name: string, type = "application/octet-stream"): File {
  const form = new FormData();
  form.append("f", new Blob(parts, { type }), name);
  return form.get("f") as File;
}

function uploadRequest(form: FormData, token: string | null = "secret-token"): Request {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request("https://worker.example/upload", { method: "POST", headers, body: form });
}

/** A real Response carrying Telegram's { ok, result } envelope. */
function ok(result: unknown): Response {
  return new Response(JSON.stringify({ ok: true, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function zipForm(): FormData {
  const form = new FormData();
  form.set("chat_id", "-1004491533337");
  form.set("caption", "CNE 322 - Solar Tracker Lab Project");
  form.set("document", filePart([Buffer.from("PK fake zip")], "CNE322_SolarTracker.zip", "application/zip"));
  return form;
}

describe("POST /upload (curl local-file endpoint)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("forwards a curl-style multipart document upload to Telegram sendDocument", async () => {
    const mockFetch = vi.fn().mockImplementation(() => Promise.resolve(ok({ message_id: 321 })));
    vi.stubGlobal("fetch", mockFetch);

    const res = await worker.fetch(uploadRequest(zipForm()), ENV);
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; result: { message_id: number } };
    expect(body.ok).toBe(true);
    expect(body.result.message_id).toBe(321);

    const [url, init] = mockFetch.mock.calls[0];
    expect(String(url)).toContain("/sendDocument");
    expect(init.headers["content-type"]).toMatch(/^multipart\/form-data/);
    const text = await new Response(init.body as BodyInit).text();
    expect(text).toContain('name="chat_id"\r\n\r\n-1004491533337');
    expect(text).toContain('name="caption"\r\n\r\nCNE 322 - Solar Tracker Lab Project');
    expect(text).toContain('name="document"; filename="CNE322_SolarTracker.zip"');
    expect(text).toContain("Content-Type: application/zip");
    expect(text).toContain("PK fake zip");
  });

  it("rejects missing or wrong auth with 401 and no Telegram call", async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
    for (const token of [null, "wrong"]) {
      const res = await worker.fetch(uploadRequest(zipForm(), token), ENV);
      expect(res.status).toBe(401);
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("accepts the x-api-key header form like /mcp does", async () => {
    const mockFetch = vi.fn().mockImplementation(() => Promise.resolve(ok({ message_id: 1 })));
    vi.stubGlobal("fetch", mockFetch);
    const req = new Request("https://worker.example/upload", {
      method: "POST", headers: { "x-api-key": "secret-token" }, body: zipForm(),
    });
    const res = await worker.fetch(req, ENV);
    expect(res.status).toBe(200);
  });

  it("400s clearly when the file part or chat_id is missing", async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);

    const noFile = new FormData();
    noFile.set("chat_id", "1");
    const res1 = await worker.fetch(uploadRequest(noFile), ENV);
    expect(res1.status).toBe(400);
    expect(JSON.stringify(await res1.json())).toMatch(/file|document/i);

    const noChat = new FormData();
    noChat.set("document", filePart(["x"], "a.zip"));
    const res2 = await worker.fetch(uploadRequest(noChat), ENV);
    expect(res2.status).toBe(400);
    expect(JSON.stringify(await res2.json())).toMatch(/chat_id/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("rejects a method outside the send-media allowlist", async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
    const form = zipForm();
    form.set("method", "banChatMember");
    const res = await worker.fetch(uploadRequest(form), ENV);
    expect(res.status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("derives the method from the file field name", async () => {
    const mockFetch = vi.fn().mockImplementation(() => Promise.resolve(ok({ message_id: 2 })));
    vi.stubGlobal("fetch", mockFetch);
    const form = new FormData();
    form.set("chat_id", "1");
    form.set("photo", filePart([Buffer.from([0xff, 0xd8])], "a.jpg", "image/jpeg"));
    const res = await worker.fetch(uploadRequest(form), ENV);
    expect(res.status).toBe(200);
    expect(String(mockFetch.mock.calls[0][0])).toContain("/sendPhoto");
  });
});
