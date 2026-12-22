import { describe, it, expect } from "vitest";
import worker from "../src/worker.js";
import { parseMessageLink } from "../src/mcp/server.js";
import { R2BucketLike, R2FileStore, sanitizeFileName } from "../src/core/file-store.js";

describe("parseMessageLink", () => {
  it.each([
    ["https://t.me/c/4491533337/370", "-1004491533337", 370],
    ["t.me/c/4491533337/12/370?single", "-1004491533337", 370],
    ["https://t.me/mychannel/150", "@mychannel", 150],
    ["https://t.me/s/mychannel/150", "@mychannel", 150],
    ["https://telegram.me/mychannel/7/150/", "@mychannel", 150],
  ])("reads %s", (link, chatId, messageId) => {
    expect(parseMessageLink(link)).toEqual({ chatId, messageId });
  });

  it.each(["https://t.me/mychannel", "https://t.me/+AbCdEf", "https://evil.com/t.me/abcd/1", "https://t.me/mychannel/5?comment=9"])(
    "rejects %s",
    (link) => expect(parseMessageLink(link)).toBeNull()
  );
});

describe("Arabic file names", () => {
  it("survive storage and download", async () => {
    const objects = new Map<string, ArrayBuffer>();
    const bucket: R2BucketLike = {
      async put(key, value) { objects.set(key, value as ArrayBuffer); },
      async get(key) {
        const data = objects.get(key);
        return data ? { body: new Response(data).body!, size: data.byteLength, uploaded: new Date() } : null;
      },
      async delete(key) { objects.delete(key); },
      async list() { return { objects: [], truncated: false }; },
    };
    const data = new TextEncoder().encode("docx").buffer as ArrayBuffer;
    const { url } = await new R2FileStore(bucket, "https://worker.test").save("البحث كامل.docx", data);
    expect(url).toMatch(/^[\x21-\x7e]+$/);

    const res = await worker.fetch(new Request(url), { FILES: bucket });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("docx");
    expect(res.headers.get("content-disposition")).toContain(`filename*=UTF-8''${encodeURIComponent("البحث_كامل.docx")}`);
  });

  it("stay a single safe path segment", async () => {
    expect(sanitizeFileName('../a/"تقرير"<b>.pdf')).toBe("_تقرير_b_.pdf");
    const res = await worker.fetch(new Request("https://worker.test/files/%E0%A4%A"), {});
    expect(res.status).toBe(404);
  });
});
