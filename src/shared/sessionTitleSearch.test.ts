import { describe, expect, it } from "vitest";
import type { SessionInfo } from "./apiTypes.js";
import { fuzzySessionTitleMatch, sessionDisplayTitle, sessionTitleSearchResponse } from "./sessionTitleSearch.js";

function session(id: string, modified: string, name = `Session ${id}`): SessionInfo {
  return {
    id,
    path: `/sessions/${id}.jsonl`,
    cwd: "/repo",
    name,
    created: "2026-07-01T00:00:00.000Z",
    modified,
    messageCount: 1,
    firstMessage: "First message",
  };
}

describe("sessionTitleSearchResponse", () => {
  it("returns recent sessions for blank queries and ranks title matches", () => {
    const olderExact = session("exact", "2026-07-01T00:00:00.000Z", "Search UI");
    const newerFuzzy = session("fuzzy", "2026-07-03T00:00:00.000Z", "Session archive cleanup handler");
    const recent = session("recent", "2026-07-04T00:00:00.000Z", "Kubernetes worker");

    expect(sessionTitleSearchResponse([olderExact, newerFuzzy, recent], "").results.map((result) => result.session.id)).toEqual(["recent", "fuzzy", "exact"]);
    expect(sessionTitleSearchResponse([newerFuzzy, olderExact, recent], "search").results.map((result) => result.session.id)).toEqual(["exact", "fuzzy"]);
  });

  it("caps title results and reports truncation", () => {
    const sessions = Array.from({ length: 55 }, (_, index) => session(String(index), new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()));

    const response = sessionTitleSearchResponse(sessions, "");
    expect(response.truncated).toBe(true);
    expect(response.results).toHaveLength(50);
  });
});

describe("sessionDisplayTitle", () => {
  it("prefers a named session and falls back to its first message or id", () => {
    expect(sessionDisplayTitle({ id: "s1", name: " Search UI ", firstMessage: "ignored" })).toBe("Search UI");
    expect(sessionDisplayTitle({ id: "s1", firstMessage: "  first   message\ntext " })).toBe("first message text");
    expect(sessionDisplayTitle({ id: "s1", firstMessage: "  " })).toBe("s1");
  });
});

describe("fuzzySessionTitleMatch", () => {
  it("matches query characters in order and returns highlight ranges", () => {
    const match = fuzzySessionTitleMatch("Search UI improvements", "srch ui");

    expect(match).toBeDefined();
    expect(match?.ranges.map((range) => "Search UI improvements".slice(range.start, range.end)).join(""))
      .toBe("Srch UI");
  });

  it("matches non-BMP characters without splitting their highlight ranges", () => {
    const match = fuzzySessionTitleMatch("🚀 Search UI", "🚀s");

    expect(match?.ranges).toEqual([{ start: 0, end: 2 }, { start: 3, end: 4 }]);
  });

  it("rejects titles that do not contain every query character in order", () => {
    expect(fuzzySessionTitleMatch("Search UI improvements", "zebra")).toBeUndefined();
  });

  it("ranks exact prefix matches above scattered fuzzy matches", () => {
    const exact = fuzzySessionTitleMatch("Search UI", "search");
    const scattered = fuzzySessionTitleMatch("Session archive cleanup handler", "search");

    expect(exact?.score).toBeGreaterThan(scattered?.score ?? Number.NEGATIVE_INFINITY);
  });

  it("treats a blank query as a recent-session match", () => {
    expect(fuzzySessionTitleMatch("Any title", "   ")).toEqual({ ranges: [], score: 0 });
  });
});
