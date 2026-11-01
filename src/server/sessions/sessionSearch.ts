import type { SessionSearchMatch, SessionSearchMatchRange } from "../../shared/apiTypes.js";

/**
 * Pure text-search core for session transcripts.
 *
 * Matching is multi-token AND: the query is split on whitespace and an entry
 * matches only when every token appears as a case-insensitive substring.
 * Tokens are NFKC-normalized and lowercased (not word-bounded), so CJK and
 * other unsegmented scripts work naturally.
 */

export interface SearchableEntry {
  entryId: string;
  role: "user" | "assistant";
  text: string;
  onCurrentPath: boolean;
  timestamp?: string;
}

const SNIPPET_CONTEXT_CHARS = 40;
const SNIPPET_MAX_LENGTH = 160;

export function parseSearchTokens(query: string): string[] {
  return query
    .split(/\s+/u)
    .map((token) => normalizeForSearch(token))
    .filter((token) => token !== "");
}

export function normalizeForSearch(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

export function entryMatchesTokens(text: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const haystack = normalizeForSearch(text);
  return tokens.every((token) => haystack.includes(token));
}

export function searchEntries(entries: readonly SearchableEntry[], tokens: readonly string[]): SessionSearchMatch[] {
  if (tokens.length === 0) return [];
  const matches: SessionSearchMatch[] = [];
  for (const entry of entries) {
    if (!entryMatchesTokens(entry.text, tokens)) continue;
    const { snippet, ranges } = buildSnippet(entry.text, tokens);
    matches.push({
      entryId: entry.entryId,
      role: entry.role,
      snippet,
      ranges,
      onCurrentPath: entry.onCurrentPath,
      ...(entry.timestamp === undefined ? {} : { timestamp: entry.timestamp }),
    });
  }
  return matches;
}

/**
 * Single-line excerpt centered on the first token occurrence, with highlight
 * ranges for every token occurrence that falls inside the excerpt window.
 *
 * Snippets are built on the whitespace-collapsed original text. NFKC-changing
 * inputs (e.g. full-width forms) can shift offsets between the normalized
 * haystack and the display text, so occurrences are located on a per-text
 * normalized copy of the collapsed string; when lengths diverge we fall back
 * to highlight-free snippets rather than risk misplaced ranges.
 */
function buildSnippet(text: string, tokens: readonly string[]): { snippet: string; ranges: SessionSearchMatchRange[] } {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  const haystack = normalizeForSearch(collapsed);
  const offsetsReliable = haystack.length === collapsed.length;

  const firstIndex = earliestTokenIndex(haystack, tokens);
  const windowStart = Math.max(0, (firstIndex === -1 ? 0 : firstIndex) - SNIPPET_CONTEXT_CHARS);
  const start = windowStart === 0 ? 0 : boundaryAfter(collapsed, windowStart);
  const end = Math.min(collapsed.length, start + SNIPPET_MAX_LENGTH);

  const prefix = start > 0 ? "…" : "";
  const suffix = end < collapsed.length ? "…" : "";
  const body = collapsed.slice(start, end);
  const snippet = `${prefix}${body}${suffix}`;

  if (!offsetsReliable) return { snippet, ranges: [] };
  const ranges = tokenRangesInWindow(haystack, tokens, start, end)
    .map((range) => ({ start: range.start - start + prefix.length, end: range.end - start + prefix.length }));
  return { snippet, ranges };
}

function earliestTokenIndex(haystack: string, tokens: readonly string[]): number {
  let earliest = -1;
  for (const token of tokens) {
    const index = haystack.indexOf(token);
    if (index === -1) continue;
    if (earliest === -1 || index < earliest) earliest = index;
  }
  return earliest;
}

/** Avoid splitting a surrogate pair when the window starts mid-character. */
function boundaryAfter(text: string, index: number): number {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff ? index + 1 : index;
}

function tokenRangesInWindow(haystack: string, tokens: readonly string[], windowStart: number, windowEnd: number): SessionSearchMatchRange[] {
  const ranges: SessionSearchMatchRange[] = [];
  for (const token of tokens) {
    let from = windowStart;
    while (from < windowEnd) {
      const index = haystack.indexOf(token, from);
      if (index === -1 || index >= windowEnd) break;
      ranges.push({ start: index, end: Math.min(index + token.length, windowEnd) });
      from = index + token.length;
    }
  }
  return mergeRanges(ranges);
}

function mergeRanges(ranges: SessionSearchMatchRange[]): SessionSearchMatchRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: SessionSearchMatchRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

/**
 * Extract searchable user/assistant text entries from raw session file entries
 * (as parsed from a pi session jsonl). Only `message` entries with user or
 * assistant roles contribute; tool output, thinking, and other entry kinds are
 * intentionally excluded from search.
 */
export function searchableEntriesFromSession(entries: readonly unknown[]): SearchableEntry[] {
  const currentPath = currentPathEntryIds(entries);
  const searchable: SearchableEntry[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || entry["type"] !== "message") continue;
    const id = entry["id"];
    if (typeof id !== "string") continue;
    const message = entry["message"];
    if (!isRecord(message)) continue;
    const role = message["role"];
    if (role !== "user" && role !== "assistant") continue;
    const text = messageContentText(message["content"]);
    if (text === "") continue;
    const timestamp = entry["timestamp"];
    searchable.push({
      entryId: id,
      role,
      text,
      onCurrentPath: currentPath.has(id),
      ...(typeof timestamp === "string" ? { timestamp } : {}),
    });
  }
  return searchable;
}

/**
 * Ids on the root→leaf path. Mirrors the SDK's leaf tracking: the last
 * non-header entry in file order is the leaf, and parent links walk back to
 * the root. Entries off this path belong to abandoned branches.
 */
function currentPathEntryIds(entries: readonly unknown[]): Set<string> {
  const parentById = new Map<string, string | null>();
  let leafId: string | undefined;
  for (const entry of entries) {
    if (!isRecord(entry) || entry["type"] === "session") continue;
    const id = entry["id"];
    if (typeof id !== "string") continue;
    const parentId = entry["parentId"];
    parentById.set(id, typeof parentId === "string" ? parentId : null);
    leafId = id;
  }
  const path = new Set<string>();
  let currentId: string | null = leafId ?? null;
  while (currentId !== null && parentById.has(currentId) && !path.has(currentId)) {
    path.add(currentId);
    currentId = parentById.get(currentId) ?? null;
  }
  return path;
}

function messageContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string") parts.push(part["text"]);
  }
  return parts.join(" ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
