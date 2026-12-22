/** Client for the Telegraph API (https://telegra.ph/api). Separate from the Bot API. */

import type { R2BucketLike } from "../core/file-store.js";
import type { TelegraphNode } from "./markdown.js";

const API = "https://api.telegra.ph";
const MAX_CONTENT_BYTES = 64 * 1024;

export interface TelegraphPage {
  path: string;
  url: string;
  title: string;
  description?: string;
  author_name?: string;
  author_url?: string;
  views?: number;
  can_edit?: boolean;
  content?: TelegraphNode[];
}

/** Supplies the account token; `create` makes a new Telegraph account. */
export type TokenSource = (create: () => Promise<string>) => Promise<string>;

/** A fixed token from configuration, or an error saying how to set one. */
export function configuredToken(token: string | undefined): TokenSource {
  return async () => {
    if (token) return token;
    throw new Error("set TELEGRAPH_ACCESS_TOKEN, or bind an R2 bucket as FILES so an account can be created and kept.");
  };
}

/** The only R2 prefix served publicly is tmp/, so this object stays private. */
const TOKEN_KEY = "telegraph/token";

/** One account, created on first use and kept in R2: losing it means its pages can't be edited. */
export function r2Token(bucket: R2BucketLike): TokenSource {
  const load = async () => {
    const object = await bucket.get(TOKEN_KEY);
    return object ? new Response(object.body).text() : null;
  };
  return async (create) => {
    const saved = await load();
    if (saved) return saved;
    const token = await create();
    const stored = await bucket.put(TOKEN_KEY, token, { onlyIf: new Headers({ "if-none-match": "*" }) });
    // Another request created the account first: use that one.
    return stored === null ? (await load()) ?? token : token;
  };
}

/** Accept a page link or its bare path. */
export function parsePagePath(page: string): string {
  const match = /^(?:(?:https?:\/\/)?(?:www\.)?(?:telegra\.ph|graph\.org)\/)?([^/?#\s]+)\/?(?:[?#].*)?$/i.exec(page.trim());
  if (!match) throw new Error(`"${page}" is not a Telegraph page link, e.g. https://telegra.ph/Title-12-31`);
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export class TelegraphClient {
  constructor(private tokens: TokenSource) {}

  read(path: string): Promise<TelegraphPage> {
    return this.call("getPage", { path, return_content: "true" });
  }

  async list(limit: number, offset: number): Promise<{ total_count: number; pages: TelegraphPage[] }> {
    return this.call("getPageList", { access_token: await this.token(), limit: String(limit), offset: String(offset) });
  }

  /** Create a page, or replace the one at `path`. */
  async write(page: {
    path?: string;
    title?: string;
    content: TelegraphNode[];
    authorName?: string;
    authorUrl?: string;
  }): Promise<TelegraphPage> {
    const content = JSON.stringify(page.content);
    const size = new TextEncoder().encode(content).length;
    if (page.content.length === 0) throw new Error("the page has no content.");
    if (size > MAX_CONTENT_BYTES) {
      throw new Error(`the content is ${Math.ceil(size / 1024)} KB; Telegraph allows 64 KB. Split it into several pages.`);
    }

    let { title, authorName, authorUrl } = page;
    if (page.path && (title === undefined || authorName === undefined || authorUrl === undefined)) {
      // editPage replaces the whole page, so carry over what the caller left out.
      const current = await this.call<TelegraphPage>("getPage", { path: page.path });
      title ??= current.title;
      authorName ??= current.author_name;
      authorUrl ??= current.author_url;
    }
    if (!title) throw new Error("a new page needs a title.");

    const params: Record<string, string> = { access_token: await this.token(), title, content };
    if (authorName) params.author_name = authorName;
    if (authorUrl) params.author_url = authorUrl;
    if (page.path) params.path = page.path;
    return this.call(page.path ? "editPage" : "createPage", params);
  }

  private token(): Promise<string> {
    return this.tokens(async () => {
      const account = await this.call<{ access_token: string }>("createAccount", { short_name: "telegram-mcp" });
      return account.access_token;
    });
  }

  private async call<T>(method: string, params: Record<string, string>): Promise<T> {
    const response = await fetch(`${API}/${method}`, {
      method: "POST",
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await response.json().catch(() => null)) as { ok: boolean; result?: T; error?: string } | null;
    if (!body) throw new Error(`Telegraph returned HTTP ${response.status}`);
    if (!body.ok) throw new Error(explain(body.error ?? `HTTP ${response.status}`));
    return body.result as T;
  }
}

function explain(error: string): string {
  if (error === "PAGE_ACCESS_DENIED") return `${error}: this page belongs to another Telegraph account, so it can only be read.`;
  if (error === "PAGE_NOT_FOUND") return `${error}: check the link.`;
  return error;
}
