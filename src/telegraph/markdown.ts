/** Markdown <-> Telegraph's content format (https://telegra.ph/api#Content-format). */

import { Lexer, type Token, type Tokens } from "marked";

export type TelegraphNode = string | TelegraphElement;
export interface TelegraphElement {
  tag: string;
  attrs?: { href?: string; src?: string };
  children?: TelegraphNode[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: "\u00a0" };
const decode = (text: string): string => text.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name: string) => ENTITIES[name]);

const el = (tag: string, children?: TelegraphNode[], attrs?: TelegraphElement["attrs"]): TelegraphElement => ({
  tag,
  ...(attrs && { attrs }),
  ...(children && { children }),
});

const figure = (image: Tokens.Image): TelegraphElement =>
  el("figure", [
    el("img", undefined, { src: image.href }),
    ...(image.text ? [el("figcaption", [decode(image.text)])] : []),
  ]);

function inline(tokens: Token[] = []): TelegraphNode[] {
  return tokens.flatMap((token): TelegraphNode[] => {
    switch (token.type) {
      case "strong": return [el("strong", inline(token.tokens))];
      case "em": return [el("em", inline(token.tokens))];
      case "del": return [el("s", inline(token.tokens))];
      case "codespan": return [el("code", [token.text as string])];
      case "br": return [el("br")];
      case "link": return [el("a", inline(token.tokens), { href: token.href as string })];
      case "image": return [el("img", undefined, { src: token.href as string })];
      case "escape": return [token.text as string];
      case "text": return token.tokens ? inline(token.tokens) : [decode(token.text as string)];
      default: return [token.raw]; // raw HTML is shown as text, never dropped
    }
  });
}

/** Images become captioned figures of their own; the text around them stays in paragraphs. */
function paragraph(tokens: Token[] = []): TelegraphNode[] {
  const out: TelegraphNode[] = [];
  let run: Token[] = [];
  const flush = () => {
    if (run.some((t) => t.raw.trim())) out.push(el("p", inline(run)));
    run = [];
  };
  for (const token of tokens) {
    if (token.type === "image") {
      flush();
      out.push(figure(token as Tokens.Image));
    } else run.push(token);
  }
  flush();
  return out;
}

function blocks(tokens: Token[]): TelegraphNode[] {
  return tokens.flatMap((token): TelegraphNode[] => {
    switch (token.type) {
      case "space":
      case "def": return [];
      // Telegraph has two heading levels only.
      case "heading": return [el((token.depth as number) <= 2 ? "h3" : "h4", inline(token.tokens))];
      case "paragraph": return paragraph(token.tokens);
      case "code": return [el("pre", [token.text as string])];
      case "hr": return [el("hr")];
      case "blockquote":
        return [el("blockquote", (token.tokens ?? []).flatMap((t, i): TelegraphNode[] => {
          const content = t.type === "paragraph" ? inline(t.tokens) : blocks([t]);
          return i > 0 && t.type === "paragraph" ? [el("br"), ...content] : content;
        }))];
      case "list": {
        const list = token as Tokens.List;
        return [el(list.ordered ? "ol" : "ul", list.items.map((item) => {
          const mark = item.task ? [item.checked ? "☑ " : "☐ "] : [];
          return el("li", [...mark, ...item.tokens.flatMap((t) =>
            t.type === "text" || t.type === "paragraph" ? inline([{ ...t, type: "text" } as Token]) : blocks([t]))]);
        }))];
      }
      // No tables on Telegraph: keep the source readable in a fixed-width block.
      case "table": return [el("pre", [token.raw.trimEnd()])];
      case "text": return paragraph(token.tokens ?? [token]);
      default: return token.raw.trim() ? [el("p", [token.raw.trim()])] : [];
    }
  });
}

export function markdownToNodes(markdown: string): TelegraphNode[] {
  return blocks(new Lexer({ gfm: true }).lex(markdown));
}

// ─── Nodes to Markdown ──────────────────────────────────────────────────

const absolute = (url = ""): string => (url.startsWith("/") ? `https://telegra.ph${url}` : url);
const escape = (text: string): string => text.replace(/([\\`*_[\]])/g, "\\$1");
const plain = (nodes: TelegraphNode[] = []): string =>
  nodes.map((n) => (typeof n === "string" ? n : n.tag === "br" ? "\n" : plain(n.children))).join("");

const BLOCK_TAGS = new Set(["p", "h3", "h4", "blockquote", "aside", "pre", "ul", "ol", "figure", "hr"]);

/** Put emphasis marks inside surrounding spaces: "** a**" is not bold in Markdown. */
function wrap(mark: string, text: string): string {
  const [, before, body, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text)!;
  return body ? `${before}${mark}${body}${mark}${after}` : text;
}

function toMarkdown(node: TelegraphNode): string {
  if (typeof node === "string") return escape(node);
  const inner = () => (node.children ?? []).map(toMarkdown).join("");
  switch (node.tag) {
    case "h3": return `## ${inner()}\n\n`;
    case "h4": return `### ${inner()}\n\n`;
    case "p": return `${inner()}\n\n`;
    case "b":
    case "strong": return wrap("**", inner());
    case "i":
    case "em": return wrap("_", inner());
    case "s": return wrap("~~", inner());
    case "code": return `\`${plain(node.children)}\``;
    case "pre": return `\`\`\`\n${plain(node.children).replace(/\n$/, "")}\n\`\`\`\n\n`;
    case "br": return "  \n";
    case "hr": return "---\n\n";
    case "a": return `[${inner()}](${absolute(node.attrs?.href)})`;
    case "img": return `![](${absolute(node.attrs?.src)})`;
    case "video":
    case "iframe": return `[${node.tag}](${absolute(node.attrs?.src)})`;
    case "blockquote":
    case "aside": return `${inner().trim().split("\n").map((l) => `> ${l}`).join("\n")}\n\n`;
    case "ul":
    case "ol": {
      const items = (node.children ?? []).filter((c): c is TelegraphElement => typeof c !== "string");
      return `${items.map((item, i) => {
        const bullet = node.tag === "ol" ? `${i + 1}. ` : "- ";
        const body = (item.children ?? [])
          .map((c) => (typeof c !== "string" && BLOCK_TAGS.has(c.tag) ? `\n${toMarkdown(c)}` : toMarkdown(c)))
          .join("").trim().replace(/\n{2,}/g, "\n");
        return bullet + body.replace(/\n/g, `\n${" ".repeat(bullet.length)}`);
      }).join("\n")}\n\n`;
    }
    case "figure": {
      const parts = (node.children ?? []).filter((c): c is TelegraphElement => typeof c !== "string");
      const caption = parts.find((c) => c.tag === "figcaption");
      const image = parts.find((c) => c.tag === "img");
      if (image) return `![${escape(plain(caption?.children))}](${absolute(image.attrs?.src)})\n\n`;
      return `${inner()}\n\n`;
    }
    default: return inner();
  }
}

export function nodesToMarkdown(nodes: TelegraphNode[]): string {
  return nodes.map(toMarkdown).join("").replace(/\n{3,}/g, "\n\n").trim();
}
