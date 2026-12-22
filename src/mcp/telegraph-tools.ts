import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TelegraphClient, parsePagePath } from "../telegraph/client.js";
import { markdownToNodes, nodesToMarkdown } from "../telegraph/markdown.js";

const reply = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const failure = (tool: string, error: unknown) => ({
  content: [{ type: "text" as const, text: `${tool} failed: ${(error as Error).message}` }],
  isError: true,
});

export function registerTelegraphTools(server: McpServer, telegraph: TelegraphClient): void {
  server.tool(
    "telegraph_read",
    "Read a Telegraph (telegra.ph) page as Markdown. Works on any public page. Leave out page to list the pages this server created.",
    {
      page: z.string().optional().describe("Page link or path, e.g. https://telegra.ph/Title-12-31"),
      limit: z.number().int().min(1).max(200).optional().describe("Listing only: how many pages (default 50)"),
      offset: z.number().int().min(0).optional().describe("Listing only: pages to skip"),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async (params) => {
      try {
        if (params.page === undefined) return reply(await telegraph.list(params.limit ?? 50, params.offset ?? 0));
        const { content, ...page } = await telegraph.read(parsePagePath(params.page));
        return { content: [...reply(page).content, { type: "text" as const, text: nodesToMarkdown(content ?? []) }] };
      } catch (error) {
        return failure("telegraph_read", error);
      }
    }
  );

  server.tool(
    "telegraph_write",
    "Publish a Telegraph (telegra.ph) page from Markdown, or replace one this server created. The page is PUBLIC and " +
      "cannot be deleted, only overwritten. Returns its URL; to post it, send the URL with sendMessage. For a long post " +
      "inside Telegram itself, use sendRichMessage instead.",
    {
      markdown: z.string().min(1).describe(
        "The whole page body, without the title (max 64 KB). Headings, bold, italic, links, lists, quotes, code and images " +
          "by https URL work; tables are shown as plain text."
      ),
      title: z.string().min(1).max(256).optional().describe("Page title; required for a new page"),
      page: z.string().optional().describe("Link or path of the page to replace; leave out to create a new one"),
      author_name: z.string().max(128).optional().describe("Shown under the title"),
      author_url: z.string().max(512).optional().describe("Link on the author name, e.g. https://t.me/mychannel"),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async (params) => {
      try {
        const page = await telegraph.write({
          path: params.page === undefined ? undefined : parsePagePath(params.page),
          title: params.title,
          content: markdownToNodes(params.markdown),
          authorName: params.author_name,
          authorUrl: params.author_url,
        });
        return reply(page);
      } catch (error) {
        return failure("telegraph_write", error);
      }
    }
  );
}
