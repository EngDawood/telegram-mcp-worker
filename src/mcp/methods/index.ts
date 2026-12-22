import { MethodDef } from "../method-registry.js";
import { messageMethods } from "./messages.js";
import { forwardingMethods } from "./forwarding.js";
import { editingMethods } from "./editing.js";
import { chatMethods } from "./chat.js";
import { botMethods } from "./bot.js";
import { forumMethods } from "./forum.js";
import { stickerMethods } from "./stickers.js";
import { paymentMethods } from "./payments.js";
import { businessMethods } from "./business.js";
import { storyMethods } from "./stories.js";
import { giftMethods } from "./gifts.js";
import { gameMethods } from "./games.js";
import { inlineMethods } from "./inline.js";
import { managedBotMethods } from "./managed-bots.js";
import { updateMethods } from "./updates.js";
import { passportMethods } from "./passport.js";
import { otherMethods } from "./other.js";

/**
 * Complete registry of ALL Telegram Bot API 9.6 methods.
 * Each method is defined declaratively �� no handler code, just data.
 */
export const allMethods: MethodDef[] = [
  ...messageMethods,
  ...forwardingMethods,
  ...editingMethods,
  ...chatMethods,
  ...botMethods,
  ...forumMethods,
  ...stickerMethods,
  ...paymentMethods,
  ...businessMethods,
  ...storyMethods,
  ...giftMethods,
  ...gameMethods,
  ...inlineMethods,
  ...managedBotMethods,
  ...updateMethods,
  ...passportMethods,
  ...otherMethods,
];

/** Lookup method by tool name */
export function findMethodByToolName(toolName: string): MethodDef | undefined {
  return allMethods.find((m) => m.toolName === toolName);
}

/** Lookup method by API method name */
export function findMethodByApiName(apiMethod: string): MethodDef | undefined {
  return allMethods.find((m) => m.apiMethod === apiMethod);
}

/**
 * Search methods by keywords (for meta-mode). Every word must match somewhere;
 * matches on the method name come first, an exact name before the rest.
 */
export function searchMethods(query: string): MethodDef[] {
  const words = (query.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    // "photos" should find sendPhoto
    .map((w) => (w.length > 3 ? w.replace(/s$/, "") : w));
  if (words.length === 0) return [];

  const rank = (m: MethodDef): number => {
    const name = `${m.toolName} ${m.apiMethod}`.toLowerCase();
    if (m.apiMethod.toLowerCase() === words.join("")) return 0;
    if (words.every((w) => name.includes(w))) return 1;
    const text = `${name} ${m.description} ${m.category}`.toLowerCase();
    return words.every((w) => text.includes(w)) ? 2 : 3;
  };
  return allMethods
    .map((method) => ({ method, rank: rank(method) }))
    .filter((r) => r.rank < 3)
    .sort((a, b) => a.rank - b.rank)
    .map((r) => r.method);
}
