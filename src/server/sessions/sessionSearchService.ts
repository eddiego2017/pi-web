import { readFile } from "node:fs/promises";
import { tryParseEntry } from "./sessionFileFormat.js";
import { clientSessionFirstMessagePreview } from "./clientSessionPreview.js";
import { mapWithConcurrency } from "../../shared/mapWithConcurrency.js";
import type { SessionInfo, SessionSearchResponse, SessionSearchResult, SessionSearchStreamEvent } from "../../shared/apiTypes.js";
import { cwdPathsEqual } from "../workingDirectory.js";
import type { ArchivedSessionRecord } from "./sessionArchiveStore.js";
import type { PiSessionListEntry } from "./piSessionService.js";
import { parseSearchTokens, searchEntries, searchableEntriesFromSession } from "./sessionSearch.js";

export interface SessionSearchRequest {
  query: string;
  /** Limit the search to sessions of this workspace; omit to search all projects. */
  cwd?: string;
  signal?: AbortSignal;
}

export type SessionSearchListEntry = Omit<PiSessionListEntry, "allMessagesText">;

export interface SessionSearchSources {
  /** Uses the daemon-owned SessionSummaryScanner-backed candidate projection. */
  listCandidates(cwd: string, signal?: AbortSignal): Promise<SessionSearchListEntry[]>;
  /** Live provider-resolved workspace paths; absent when all-workspace search is unavailable. */
  listWorkspaceCwds?: (signal?: AbortSignal) => Promise<readonly string[]>;
  listArchived(): Promise<ArchivedSessionRecord[]>;
  /** Seam for tests; defaults to reading from disk. */
  readSessionFile?: (path: string, signal?: AbortSignal) => Promise<string>;
}

const MAX_RESULT_SESSIONS = 50;
const MAX_MATCHES_PER_SESSION = 3;
const SEARCH_PROGRESS_INTERVAL_MS = 250;
const SEARCH_PROGRESS_CANDIDATE_INTERVAL = 50;

/**
 * Search user/assistant message text across session files, including archived
 * sessions and abandoned branches. Sessions are scanned newest-first and the
 * response is capped at MAX_RESULT_SESSIONS with per-session example matches.
 */
export async function searchSessions(sources: SessionSearchSources, request: SessionSearchRequest): Promise<SessionSearchResponse> {
  const results: SessionSearchResult[] = [];
  let truncated = false;
  for await (const event of searchSessionsStream(sources, request)) {
    if (event.type === "result") results.push(event.result);
    else if (event.type === "done") truncated = event.truncated;
    else if (event.type === "error") throw new Error(event.error);
  }
  return { results, truncated };
}

/**
 * Incremental form of session search. Results are yielded as soon as each
 * matching session is scanned, so callers can stream them to the UI instead of
 * waiting for the whole all-project scan to finish.
 */
export async function* searchSessionsStream(sources: SessionSearchSources, request: SessionSearchRequest): AsyncGenerator<SessionSearchStreamEvent> {
  request.signal?.throwIfAborted();
  const tokens = parseSearchTokens(request.query);
  if (tokens.length === 0) {
    yield { type: "done", resultsCount: 0, scannedCount: 0, truncated: false };
    return;
  }

  const candidates = await collectCandidates(sources, request.cwd, request.signal);
  request.signal?.throwIfAborted();
  const readSessionFile = sources.readSessionFile ?? ((path: string, signal?: AbortSignal) => readFile(path, { encoding: "utf8", ...(signal === undefined ? {} : { signal }) }));

  let resultsCount = 0;
  let scannedCount = 0;
  let truncated = false;
  let lastProgressAt = Date.now();
  for (const candidate of candidates) {
    request.signal?.throwIfAborted();
    if (resultsCount >= MAX_RESULT_SESSIONS) {
      truncated = true;
      break;
    }
    const result = await searchCandidate(candidate, tokens, readSessionFile, request.signal);
    request.signal?.throwIfAborted();
    scannedCount += 1;
    if (result !== undefined) {
      resultsCount += 1;
      lastProgressAt = Date.now();
      yield { type: "result", result, resultsCount, scannedCount };
      continue;
    }
    const now = Date.now();
    if (scannedCount % SEARCH_PROGRESS_CANDIDATE_INTERVAL === 0 || now - lastProgressAt >= SEARCH_PROGRESS_INTERVAL_MS) {
      lastProgressAt = now;
      yield { type: "progress", resultsCount, scannedCount };
    }
  }
  yield { type: "done", resultsCount, scannedCount, truncated };
}

interface SearchCandidate {
  session: SessionInfo;
  filePath: string;
  modifiedTime: number;
}

async function collectCandidates(sources: SessionSearchSources, cwd: string | undefined, signal?: AbortSignal): Promise<SearchCandidate[]> {
  const [sessions, archivedRecords] = await Promise.all([listScopedSessions(sources, cwd, signal), sources.listArchived()]);
  signal?.throwIfAborted();
  const archivedIds = new Set(archivedRecords.map((record) => record.sessionId));
  const candidates: SearchCandidate[] = [];

  for (const session of sessions) {
    if (archivedIds.has(session.id)) continue;
    candidates.push({
      session: clientSessionFromListEntry(session),
      filePath: session.path,
      modifiedTime: session.modified.getTime(),
    });
  }

  for (const record of archivedRecords) {
    if (cwd !== undefined && !cwdPathsEqual(record.cwd, cwd)) continue;
    const candidate = archivedCandidate(record);
    if (candidate !== undefined) candidates.push(candidate);
  }

  return candidates.sort((a, b) => b.modifiedTime - a.modifiedTime);
}

async function listScopedSessions(sources: SessionSearchSources, cwd: string | undefined, signal?: AbortSignal): Promise<SessionSearchListEntry[]> {
  signal?.throwIfAborted();
  if (cwd !== undefined) return sources.listCandidates(cwd, signal);
  if (sources.listWorkspaceCwds === undefined) throw new Error("Searching across all workspaces is not supported");
  const cwds = [...new Set(await sources.listWorkspaceCwds(signal))];
  return (await mapWithConcurrency(cwds, 4, (workspaceCwd) => sources.listCandidates(workspaceCwd, signal), signal)).flat();
}

async function searchCandidate(candidate: SearchCandidate, tokens: readonly string[], readSessionFile: (path: string, signal?: AbortSignal) => Promise<string>, signal?: AbortSignal): Promise<SessionSearchResult | undefined> {
  let content: string;
  try {
    content = await readSessionFile(candidate.filePath, signal);
  } catch (error) {
    signal?.throwIfAborted();
    // Cleanup/archive may move a candidate after listing. Other I/O failures
    // must remain visible rather than claiming the search found no matches.
    if (isRecord(error) && (error["code"] === "ENOENT" || error["code"] === "ENOTDIR")) return undefined;
    throw error;
  }
  signal?.throwIfAborted();
  const entries = parseEntriesSafely(content);
  const matches = searchEntries(searchableEntriesFromSession(entries), tokens);
  if (matches.length === 0) return undefined;
  return {
    session: sessionInfoFromEntries(entries, candidate.session),
    matches: matches.slice(0, MAX_MATCHES_PER_SESSION),
    totalMatches: matches.length,
  };
}

function parseEntriesSafely(content: string): unknown[] {
  const entries: Record<string, unknown>[] = [];
  for (const line of content.split("\n")) {
    const entry = tryParseEntry(line);
    if (entry !== undefined) entries.push(entry);
  }
  return entries;
}

function sessionInfoFromEntries(entries: readonly unknown[], fallback: SessionInfo): SessionInfo {
  let name = fallback.name;
  let messageCount = 0;
  let firstMessage = "";
  let parentSessionPath = fallback.parentSessionPath;
  let lastActivityTime = Date.parse(fallback.modified);

  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    if (entry["type"] === "session") {
      parentSessionPath = typeof entry["parentSession"] === "string" ? entry["parentSession"] : parentSessionPath;
      continue;
    }
    if (entry["type"] === "session_info") {
      const value = entry["name"];
      name = typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
      continue;
    }
    if (entry["type"] !== "message") continue;
    messageCount += 1;
    const message = entry["message"];
    const activityTime = messageActivityTime(entry, message);
    if (activityTime !== undefined) lastActivityTime = Math.max(lastActivityTime, activityTime);
    if (firstMessage !== "" || !isRecord(message) || message["role"] !== "user") continue;
    const text = messageContentText(message["content"]);
    if (text !== "") firstMessage = text;
  }

  const session: SessionInfo = {
    ...fallback,
    modified: Number.isNaN(lastActivityTime) ? fallback.modified : new Date(lastActivityTime).toISOString(),
    messageCount: messageCount === 0 ? fallback.messageCount : messageCount,
    firstMessage: firstMessage === "" ? fallback.firstMessage : firstMessage,
  };
  return withSessionInfoOptionals(session, { ...(name === undefined ? {} : { name }), ...(parentSessionPath === undefined ? {} : { parentSessionPath }) });
}

function withSessionInfoOptionals(session: SessionInfo, optionals: { name?: string; parentSessionPath?: string }): SessionInfo {
  return {
    id: session.id,
    path: session.path,
    cwd: session.cwd,
    created: session.created,
    modified: session.modified,
    messageCount: session.messageCount,
    firstMessage: clientSessionFirstMessagePreview(session.firstMessage),
    ...(session.persisted === undefined ? {} : { persisted: session.persisted }),
    ...(optionals.name === undefined ? {} : { name: optionals.name }),
    ...(optionals.parentSessionPath === undefined ? {} : { parentSessionPath: optionals.parentSessionPath }),
    ...(session.archived === undefined ? {} : { archived: session.archived }),
    ...(session.archivedAt === undefined ? {} : { archivedAt: session.archivedAt }),
    ...(session.agentSubsession === undefined ? {} : { agentSubsession: session.agentSubsession }),
    ...(session.metadata === undefined ? {} : { metadata: session.metadata }),
  };
}

function messageActivityTime(entry: Record<string, unknown>, message: unknown): number | undefined {
  if (isRecord(message) && typeof message["timestamp"] === "number") return message["timestamp"];
  const timestamp = entry["timestamp"];
  if (typeof timestamp !== "string") return undefined;
  const time = Date.parse(timestamp);
  return Number.isNaN(time) ? undefined : time;
}

function clientSessionFromListEntry(session: SessionSearchListEntry): SessionInfo {
  return {
    id: session.id,
    path: session.path,
    cwd: session.cwd,
    persisted: true,
    ...(session.name === undefined ? {} : { name: session.name }),
    created: session.created.toISOString(),
    modified: session.modified.toISOString(),
    messageCount: session.messageCount,
    firstMessage: session.firstMessage,
    ...(session.parentSessionPath === undefined ? {} : { parentSessionPath: session.parentSessionPath }),
    ...(session.agentSubsession === undefined ? {} : { agentSubsession: session.agentSubsession }),
    ...(session.metadata === undefined ? {} : { metadata: session.metadata }),
  };
}

function archivedCandidate(record: ArchivedSessionRecord): SearchCandidate | undefined {
  const filePath = record.archivePath ?? record.originalPath;
  const created = record.created ?? record.archivedAt;
  const modified = record.modified ?? record.archivedAt;
  if (filePath === undefined || record.messageCount === undefined || record.firstMessage === undefined) return undefined;
  const modifiedTime = Date.parse(modified);
  return {
    session: {
      id: record.sessionId,
      path: record.originalPath ?? filePath,
      cwd: record.cwd,
      ...(record.name === undefined ? {} : { name: record.name }),
      created,
      modified,
      messageCount: record.messageCount,
      firstMessage: record.firstMessage,
      ...(record.parentSessionPath === undefined ? {} : { parentSessionPath: record.parentSessionPath }),
      ...(record.metadata === undefined ? {} : { metadata: record.metadata }),
      archived: true,
      archivedAt: record.archivedAt,
    },
    filePath,
    modifiedTime: Number.isNaN(modifiedTime) ? 0 : modifiedTime,
  };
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
