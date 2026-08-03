import type { ChatLine, ChatPart } from "./components/shared";

export const MESSAGE_NAVIGATOR_PAGE_SIZE = 10;

export interface MessageNavigationEntry {
  index: number;
  projection: number;
  position: number;
  role: "user" | "assistant";
  preview: string;
}

export type MessageNavigatorPageItem = number | "gap";

export function messageNavigationEntries(messages: readonly ChatLine[], messageStart = 0): MessageNavigationEntry[] {
  const entries: MessageNavigationEntry[] = [];
  messages.forEach((message, offset) => {
    if (!isNavigableMessage(message)) return;
    entries.push({
      index: message.history?.index ?? messageStart + offset,
      projection: message.history?.projection ?? 0,
      position: entries.length + 1,
      role: message.role,
      preview: messageNavigationPreview(message),
    });
  });
  return entries;
}

export function currentMessageNavigationEntry(entries: readonly MessageNavigationEntry[], currentIndex: number | undefined, currentProjection = 0): MessageNavigationEntry | undefined {
  if (entries.length === 0) return undefined;
  if (currentIndex === undefined) return entries.at(-1);
  const exact = entries.find((entry) => entry.index === currentIndex && entry.projection === currentProjection);
  if (exact !== undefined) return exact;
  return entries.find((entry) => compareHistoryPosition(entry, currentIndex, currentProjection) > 0) ?? entries.at(-1);
}

export function adjacentMessageNavigationEntry(entries: readonly MessageNavigationEntry[], currentIndex: number | undefined, direction: -1 | 1, currentProjection = 0): MessageNavigationEntry | undefined {
  const current = currentMessageNavigationEntry(entries, currentIndex, currentProjection);
  if (current === undefined) return undefined;
  const position = entries.findIndex((entry) => entry.index === current.index && entry.projection === current.projection);
  return entries[position + direction];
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

function compareHistoryPosition(entry: Pick<MessageNavigationEntry, "index" | "projection">, index: number, projection: number): number {
  return entry.index === index ? entry.projection - projection : entry.index - index;
}

function isNavigableMessage(message: ChatLine): message is ChatLine & { role: "user" | "assistant" } {
  if (message.role !== "user" && message.role !== "assistant") return false;
  if (message.source === "compaction" || message.source === "branch_summary") return false;
  return message.parts.some(isReadableMessagePart);
}

function isReadableMessagePart(part: ChatPart): boolean {
  return part.type === "text" || part.type === "image";
}

function messageNavigationPreview(message: ChatLine): string {
  const parts = message.parts.flatMap((part): string[] => {
    if (part.type === "text") return [part.text];
    if (part.type === "image") return ["Image attachment"];
    return [];
  });
  const preview = parts.join(" ").replace(/\s+/g, " ").trim();
  return preview === "" ? "Message" : preview;
}
