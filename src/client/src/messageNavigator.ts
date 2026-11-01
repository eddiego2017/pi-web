import { groupChatMessages } from "./chatGroups";
import type { ChatLine, ChatPart } from "./chatTypes";
import { localizedChatText } from "./localizedChatPresentation";
import { messageNavigatorMessages } from "./messageNavigatorMessages";

export const MESSAGE_NAVIGATOR_PAGE_SIZE = 10;

export interface MessageNavigationEntry {
  key: string;
  entryId?: string;
  streamId?: string;
  /** Display location only; never a durable history or mutation target. */
  index: number;
  projection: number;
  position: number;
  role: "user" | "assistant";
  preview: string;
}

export type MessageNavigatorPageItem = number | "gap";

/** Index the same readable slices that the transcript renders, not raw page offsets. */
export function messageNavigationEntries(messages: ChatLine[], messageStart = 0): MessageNavigationEntry[] {
  const entries: MessageNavigationEntry[] = [];
  const projections = new Map<string, number>();
  for (const group of groupChatMessages(messages, messageStart)) {
    if (group.kind !== "message") continue;
    const { message, index } = group;
    if (message.role !== "user" && message.role !== "assistant") continue;
    const preview = message.parts.flatMap(readablePartText).join(" ").replace(/\s+/g, " ").trim();
    if (preview === "") continue;
    const entryId = message.entryId ?? undefined;
    const streamId = messages[index - messageStart]?.streamId;
    const identity = entryId !== undefined ? ["entry", entryId] : streamId !== undefined ? ["stream", streamId] : ["display", index];
    const baseKey = JSON.stringify([...identity, message.role]);
    const projection = projections.get(baseKey) ?? 0;
    projections.set(baseKey, projection + 1);
    entries.push({
      key: JSON.stringify([...identity, message.role, projection]),
      ...(entryId === undefined ? {} : { entryId }),
      ...(streamId === undefined ? {} : { streamId }),
      index, projection, position: entries.length + 1, role: message.role, preview,
    });
  }
  return entries;
}

/** Only a provisional stream target may acquire a new durable entry identity. */
export function resolveMessageNavigationEntry(entries: readonly MessageNavigationEntry[], target: MessageNavigationEntry | undefined): MessageNavigationEntry | undefined {
  if (target === undefined) return undefined;
  return entries.find((entry) => entry.key === target.key)
    ?? (target.entryId !== undefined || target.streamId === undefined ? undefined
      : entries.find((entry) => entry.streamId === target.streamId && entry.role === target.role && entry.projection === target.projection));
}

export function currentMessageNavigationEntry(entries: readonly MessageNavigationEntry[], currentKey?: string): MessageNavigationEntry | undefined {
  return entries.find((entry) => entry.key === currentKey) ?? entries.at(-1);
}

export function adjacentMessageNavigationEntry(entries: readonly MessageNavigationEntry[], currentKey: string | undefined, direction: -1 | 1): MessageNavigationEntry | undefined {
  const current = currentMessageNavigationEntry(entries, currentKey);
  return current === undefined ? undefined : entries[current.position - 1 + direction];
}

export function messageNavigatorPageForPosition(position: number, pageSize = MESSAGE_NAVIGATOR_PAGE_SIZE): number {
  return Math.max(1, Math.ceil(Math.max(1, position) / pageSize));
}

export function messageNavigatorPageCount(messageCount: number, pageSize = MESSAGE_NAVIGATOR_PAGE_SIZE): number {
  return Math.max(1, Math.ceil(messageCount / pageSize));
}

export function messageNavigatorPageItems(currentPage: number, pageCount: number): MessageNavigatorPageItem[] {
  const last = Math.max(1, pageCount);
  const current = Math.min(last, Math.max(1, currentPage));
  if (last <= 7) return Array.from({ length: last }, (_, index) => index + 1);
  const pages = new Set([1, last, current - 1, current, current + 1].filter((page) => page >= 1 && page <= last));
  const ordered = [...pages].sort((left, right) => left - right);
  const result: MessageNavigatorPageItem[] = [];
  ordered.forEach((page, index) => {
    const previous = ordered[index - 1];
    if (previous !== undefined && page - previous > 1) result.push("gap");
    result.push(page);
  });
  return result;
}

function readablePartText(part: ChatPart): string[] {
  if (part.type === "media") return [messageNavigatorMessages.t(part.kind === "audio" ? "audio" : "image")];
  if (part.type === "image") return [messageNavigatorMessages.t("image")];
  if (part.type !== "text") return [];
  return [part.presentation === undefined ? part.displayText ?? part.text : localizedChatText(part.presentation)];
}
