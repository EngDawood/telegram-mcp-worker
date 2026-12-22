/**
 * Where the TRAIL log lives. Entries are JSONL lines, oldest first.
 *
 * The stdio build appends to a local file. A Worker has no lasting filesystem
 * (a file written during one request is gone in the next), so there the log is
 * kept in R2, one object per month.
 */

import { readFile, appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { R2BucketLike } from "../core/file-store.js";

export interface TrailStorage {
  /** Persist one line. Must reject when the line was not stored. */
  append(line: string): Promise<void>;
  /** The whole log; empty string when nothing was logged yet. */
  read(): Promise<string>;
}

export class FileTrailStorage implements TrailStorage {
  constructor(private filePath: string) {}

  async append(line: string): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, line + "\n", "utf-8");
  }

  async read(): Promise<string> {
    try {
      return await readFile(this.filePath, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }
}

const PREFIX = "trail/";
const MAX_ATTEMPTS = 8;

export class R2TrailStorage implements TrailStorage {
  constructor(private bucket: R2BucketLike) {}

  /**
   * R2 has no append, so rewrite the month's object, but only if nobody else
   * changed it since it was read. A lost race is retried on the fresh content.
   */
  async append(line: string): Promise<void> {
    const key = `${PREFIX}${new Date().toISOString().slice(0, 7)}.jsonl`;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, Math.random() * 100 * 2 ** Math.min(attempt, 4)));
      }
      const current = await this.bucket.get(key);
      const previous = current ? await new Response(current.body).text() : "";
      try {
        const stored = await this.bucket.put(key, previous + line + "\n", {
          httpMetadata: { contentType: "application/x-ndjson" },
          onlyIf: current ? { etagMatches: current.etag } : new Headers({ "if-none-match": "*" }),
        });
        if (stored !== null) return;
      } catch (error) {
        // 10058: too many writes to the same key; nothing was stored.
        if (!(error as Error).message.includes("(10058)")) throw error;
      }
    }
    throw new Error("the log is busy; try again");
  }

  async read(): Promise<string> {
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix: PREFIX, cursor });
      keys.push(...page.objects.map((o) => o.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    const parts = await Promise.all(
      keys.sort().map(async (key) => {
        const object = await this.bucket.get(key);
        return object ? new Response(object.body).text() : "";
      })
    );
    return parts.join("");
  }
}

/** For a Worker without a bucket: say so instead of pretending to log. */
export class UnavailableTrailStorage implements TrailStorage {
  private fail(): never {
    throw new Error("TRAIL has no storage on this deployment: bind an R2 bucket as FILES in wrangler.toml.");
  }
  async append(): Promise<void> { this.fail(); }
  async read(): Promise<string> { return this.fail(); }
}
