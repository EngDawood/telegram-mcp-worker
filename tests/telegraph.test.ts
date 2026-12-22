import { describe, it, expect, vi, afterEach } from "vitest";
import { TelegraphClient, configuredToken, parsePagePath, r2Token } from "../src/telegraph/client.js";
import { markdownToNodes, nodesToMarkdown } from "../src/telegraph/markdown.js";
import type { R2BucketLike } from "../src/core/file-store.js";
import worker, { type Env } from "../src/worker.js";

function fakeBucket() {
  const objects = new Map<string, string>();
  const bucket: R2BucketLike = {
    async put(key, value, options) {
      if (options?.onlyIf instanceof Headers && objects.has(key)) return null;
      objects.set(key, value as string);
      return {};
    },
    async get(key) {
      const data = objects.get(key);
      return data === undefined ? null : { body: new Response(data).body!, etag: "x", size: data.length, uploaded: new Date() };
    },
    async delete(key) { objects.delete(key); },
    async list() { return { objects: [], truncated: false }; },
  };
  return { bucket, objects };
}

/** Fake Telegraph: records calls, answers per method. */
function stubTelegraph(results: Record<string, unknown> = {}) {
  const calls: { method: string; params: URLSearchParams }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: { body: URLSearchParams }) => {
    const method = String(url).split("/").pop()!;
    calls.push({ method, params: init.body });
    if (method === "createAccount") return Response.json({ ok: true, result: { access_token: "new-token" } });
    const result = results[method] ?? { path: "T-1", url: "https://telegra.ph/T-1", title: "T" };
    return Response.json(typeof result === "string" ? { ok: false, error: result } : { ok: true, result });
  }));
  return calls;
}

async function tool(FILES: R2BucketLike | undefined, name: string, args: Record<string, unknown>) {
  const env: Env = { TELEGRAM_BOT_TOKEN: "123:t", MCP_AUTH_TOKEN: "s", TELEGRAM_META_MODE: "true", FILES };
  const res = await worker.fetch(new Request("https://worker.example/mcp", {
    method: "POST",
    headers: { authorization: "Bearer s", "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), env);
  return ((await res.json()) as { result: { content: { text: string }[]; isError?: boolean } }).result;
}

afterEach(() => vi.unstubAllGlobals());

describe("markdown conversion", () => {
  it("maps Markdown to Telegraph tags", () => {
    expect(markdownToNodes("# عنوان\n\n**a** [b](https://x.y/?p=1&q=2)\n\n### h")).toEqual([
      { tag: "h3", children: ["عنوان"] },
      { tag: "p", children: [
        { tag: "strong", children: ["a"] }, " ",
        { tag: "a", attrs: { href: "https://x.y/?p=1&q=2" }, children: ["b"] },
      ] },
      { tag: "h4", children: ["h"] },
    ]);
    expect(markdownToNodes("![cap](https://a.b/i.png)")).toEqual([
      { tag: "figure", children: [{ tag: "img", attrs: { src: "https://a.b/i.png" } }, { tag: "figcaption", children: ["cap"] }] },
    ]);
  });

  it("keeps content Telegraph has no tag for", () => {
    expect(JSON.stringify(markdownToNodes("| a | b |\n|---|---|\n| 1 | 2 |"))).toContain("| 1 | 2 |");
    expect(nodesToMarkdown(markdownToNodes("x <b>raw</b>"))).toBe("x <b>raw</b>");
  });

  it("survives a read, edit, write cycle", () => {
    const md = nodesToMarkdown(markdownToNodes(
      "## h\n\n5 * 3 snake_case **b** _i_ `c*d`\n\n- one\n- two\n  - nested\n\n1. a\n2. b\n\n> q\n>\n> r\n\n```\na < b\n```\n\n![c](https://a.b/i.png)\n\n---"
    ));
    expect(nodesToMarkdown(markdownToNodes(md))).toBe(md);
  });

  it("makes old relative image links absolute", () => {
    expect(nodesToMarkdown([{ tag: "img", attrs: { src: "/file/a.jpg" } }])).toBe("![](https://telegra.ph/file/a.jpg)");
  });
});

describe("telegraph tools", () => {
  it("accepts links and paths, and nothing else", () => {
    for (const p of ["https://telegra.ph/T-12-31", "telegra.ph/T-12-31?x=1", "https://graph.org/T-12-31/", "T-12-31"]) {
      expect(parsePagePath(p)).toBe("T-12-31");
    }
    expect(() => parsePagePath("https://evil.example/T-12-31")).toThrow("not a Telegraph page");
    expect(() => parsePagePath("a/b")).toThrow();
  });

  it("creates one account, keeps its token private and reuses it", async () => {
    const { bucket, objects } = fakeBucket();
    const calls = stubTelegraph();
    const first = await tool(bucket, "telegraph_write", { title: "T", markdown: "hi" });
    await tool(bucket, "telegraph_write", { title: "U", markdown: "hi" });
    expect(calls.map((c) => c.method)).toEqual(["createAccount", "createPage", "createPage"]);
    expect(calls[2].params.get("access_token")).toBe("new-token");
    expect(JSON.stringify(first)).not.toContain("new-token");
    expect([...objects.keys()]).toEqual(["telegraph/token"]);
  });

  it("uses the account another request created first", async () => {
    const { bucket, objects } = fakeBucket();
    const token = await r2Token(bucket)(async () => { objects.set("telegraph/token", "theirs"); return "mine"; });
    expect(token).toBe("theirs");
  });

  it("keeps title and author when an edit leaves them out", async () => {
    const calls = stubTelegraph({ getPage: { path: "T-1", title: "Old", author_name: "A", author_url: "https://t.me/a" } });
    await new TelegraphClient(configuredToken("k")).write({ path: "T-1", content: ["x"] });
    const edit = calls.find((c) => c.method === "editPage")!.params;
    expect([edit.get("title"), edit.get("author_name"), edit.get("author_url")]).toEqual(["Old", "A", "https://t.me/a"]);
  });

  it("reads a page without needing an account", async () => {
    const calls = stubTelegraph({ getPage: { path: "T-1", url: "u", title: "T", content: [{ tag: "p", children: ["body"] }] } });
    const res = await tool(undefined, "telegraph_read", { page: "https://telegra.ph/T-1" });
    expect(res.content[1].text).toBe("body");
    expect(calls.map((c) => c.method)).toEqual(["getPage"]);
  });

  it("reports clear errors", async () => {
    stubTelegraph({ editPage: "PAGE_ACCESS_DENIED" });
    const { bucket } = fakeBucket();
    const denied = await tool(bucket, "telegraph_write", { page: "T-1", markdown: "x" });
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain("another Telegraph account");
    expect((await tool(bucket, "telegraph_write", { title: "T", markdown: "x".repeat(70_000) })).content[0].text).toContain("64 KB");
    expect((await tool(bucket, "telegraph_write", { markdown: "x" })).content[0].text).toContain("needs a title");
    expect((await tool(undefined, "telegraph_write", { title: "T", markdown: "x" })).content[0].text).toContain("TELEGRAPH_ACCESS_TOKEN");
  });
});
