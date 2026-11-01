import type { SessionInfo, SessionSearchMatchRange, SessionSearchResponse, SessionSearchResult } from "./apiTypes.js";

export interface SessionTitleMatch {
  ranges: SessionSearchMatchRange[];
  score: number;
}

const MAX_SESSION_TITLE_RESULTS = 50;

/** Rank all already-listed sessions for the title quick switcher. */
export function sessionTitleSearchResults(sessions: readonly SessionInfo[], query: string): SessionSearchResult[] {
  const matches: { result: SessionSearchResult; score: number; modifiedTime: number }[] = [];
  for (const session of sessions) {
    const match = fuzzySessionTitleMatch(sessionDisplayTitle(session), query);
    if (match === undefined) continue;
    matches.push({
      result: { session, matches: [], totalMatches: 0, titleRanges: match.ranges },
      score: match.score,
      modifiedTime: parsedTime(session.modified),
    });
  }
  matches.sort((left, right) => right.score - left.score || right.modifiedTime - left.modifiedTime);
  return matches.map((match) => match.result);
}

/** Rank and cap already-listed sessions for API responses. */
export function sessionTitleSearchResponse(sessions: readonly SessionInfo[], query: string): SessionSearchResponse {
  const results = sessionTitleSearchResults(sessions, query);
  return {
    results: results.slice(0, MAX_SESSION_TITLE_RESULTS),
    truncated: results.length > MAX_SESSION_TITLE_RESULTS,
  };
}

export function sessionDisplayTitle(session: Pick<SessionInfo, "id" | "name" | "firstMessage">): string {
  const name = session.name?.trim();
  if (name !== undefined && name !== "") return name;
  const firstMessage = collapseWhitespace(session.firstMessage);
  return firstMessage === "" ? session.id : firstMessage;
}

/**
 * Ordered fuzzy matching for quick session switching. Every query character
 * must appear in order; contiguous and word-boundary matches rank higher.
 */
export function fuzzySessionTitleMatch(title: string, query: string): SessionTitleMatch | undefined {
  const displayTitle = collapseWhitespace(title);
  const normalizedTitle = normalizeForTitleSearch(displayTitle);
  const normalizedQuery = normalizeForTitleSearch(collapseWhitespace(query));
  if (normalizedQuery === "") return { ranges: [], score: 0 };

  const positions: { start: number; end: number }[] = [];
  let from = 0;
  for (const character of normalizedQuery) {
    const index = normalizedTitle.indexOf(character, from);
    if (index === -1) return undefined;
    positions.push({ start: index, end: index + character.length });
    from = index + character.length;
  }

  const firstPosition = positions[0];
  const lastPosition = positions.at(-1);
  if (firstPosition === undefined || lastPosition === undefined) return undefined;
  const contiguousPairs = positions.slice(1).filter((position, index) => position.start === positions[index]?.end).length;
  const wordBoundaryMatches = positions.filter((position) => position.start === 0 || isTitleBoundary(normalizedTitle[position.start - 1])).length;
  const span = lastPosition.end - firstPosition.start;
  const exactIndex = normalizedTitle.indexOf(normalizedQuery);
  const exactBonus = exactIndex === 0 ? 2_000 : exactIndex > 0 ? 1_000 : 0;
  const score = exactBonus + normalizedQuery.length * 20 + contiguousPairs * 12 + wordBoundaryMatches * 8 - span - firstPosition.start;

  // NFKC/lowercase can change string length for a small set of Unicode forms.
  // Keep the match but omit highlights rather than applying unsafe offsets.
  const offsetsReliable = normalizedTitle.length === displayTitle.length;
  return { ranges: offsetsReliable ? contiguousRanges(positions) : [], score };
}

function parsedTime(value: string): number {
  const time = Date.parse(value);
  return Number.isNaN(time) ? 0 : time;
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function normalizeForTitleSearch(value: string): string {
  return value.normalize("NFKC").toLowerCase();
}

function isTitleBoundary(character: string | undefined): boolean {
  return character !== undefined && /[^\p{L}\p{N}]/u.test(character);
}

function contiguousRanges(positions: readonly { start: number; end: number }[]): SessionSearchMatchRange[] {
  const ranges: SessionSearchMatchRange[] = [];
  for (const position of positions) {
    const previous = ranges.at(-1);
    if (previous?.end === position.start) previous.end = position.end;
    else ranges.push({ ...position });
  }
  return ranges;
}
