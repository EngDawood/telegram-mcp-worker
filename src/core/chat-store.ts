/**
 * Remembers the chats the bot has been seen in.
 *
 * The Bot API has no "list my chats" method, so the list is built up from
 * webhook updates and from successful calls. Each chat is one small JSON
 * object under `chats/` in the R2 bucket: outside the `tmp/` prefix, so it is
 * neither served by GET /files nor purged by the lifecycle rule.
 */
import { R2BucketLike } from "./file-store.js";

export interface KnownChat {
  id: number;
  type: string;
  title?: string;
  username?: string;
  /** Bot's last reported membership (administrator, member, left, kicked). */
  status?: string;
}

export interface ChatStore {
  remember(chat: KnownChat): Promise<void>;
  list(): Promise<KnownChat[]>;
}

const PREFIX = "chats/";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Turn a Bot API Chat object into a KnownChat; null when it is not one. */
export function toKnownChat(value: unknown): KnownChat | null {
  if (!isObject(value) || typeof value.id !== "number" || typeof value.type !== "string") return null;
  const title = value.title ?? [value.first_name, value.last_name].filter(Boolean).join(" ");
  const chat: KnownChat = { id: value.id, type: value.type };
  if (title) chat.title = String(title);
  if (typeof value.username === "string") chat.username = value.username;
  return chat;
}

/** The chat a webhook update came from, with the bot's status when reported. */
export function chatFromUpdate(update: unknown): KnownChat | null {
  if (!isObject(update)) return null;
  const membership = update.my_chat_member;
  if (isObject(membership)) {
    const chat = toKnownChat(membership.chat);
    const member = membership.new_chat_member;
    if (chat && isObject(member) && typeof member.status === "string") chat.status = member.status;
    return chat;
  }
  const query = update.callback_query;
  const message =
    update.message ?? update.edited_message ?? update.channel_post ?? update.edited_channel_post ??
    (isObject(query) ? query.message : undefined);
  return isObject(message) ? toKnownChat(message.chat) : null;
}

/** The chat a successful Bot API result refers to, if any. */
export function chatFromResult(method: string, result: unknown): KnownChat | null {
  if (method === "getChat") return toKnownChat(result);
  const first = Array.isArray(result) ? result[0] : result;
  return isObject(first) ? toKnownChat(first.chat) : null;
}

export class R2ChatStore implements ChatStore {
  constructor(private bucket: R2BucketLike) {}

  async remember(chat: KnownChat): Promise<void> {
    const key = `${PREFIX}${chat.id}.json`;
    const previous = await this.read(key);
    const next: KnownChat = { ...chat, status: chat.status ?? previous?.status };
    // Busy groups produce an update per message: write only when something changed.
    if (
      previous && previous.type === next.type && previous.title === next.title &&
      previous.username === next.username && previous.status === next.status
    ) return;
    await this.bucket.put(key, JSON.stringify(next), { httpMetadata: { contentType: "application/json" } });
  }

  async list(): Promise<KnownChat[]> {
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix: PREFIX, cursor });
      keys.push(...page.objects.map((o) => o.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    const chats = await Promise.all(keys.map((key) => this.read(key)));
    return chats.filter((c): c is KnownChat => c !== null);
  }

  private async read(key: string): Promise<KnownChat | null> {
    const object = await this.bucket.get(key);
    return object ? ((await new Response(object.body).json()) as KnownChat) : null;
  }
}
