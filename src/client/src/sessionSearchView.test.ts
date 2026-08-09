import { describe, expect, it } from "vitest";
import type { SessionSearchResult } from "./api";
import { defaultSelectedSessionKey, nextSelectedSessionKey, selectedSessionResult, sessionResultKey } from "./sessionSearchView";

function result(id: string, cwd = "/repo"): SessionSearchResult {
  return {
    session: {
      id,
      path: `/sessions/${id}.jsonl`,
      cwd,
      created: "2026-07-01T00:00:00.000Z",
      modified: "2026-07-02T00:00:00.000Z",
      messageCount: 1,
      firstMessage: "hello",
    },
    matches: [],
    totalMatches: 1,
  };
}

describe("sessionSearchView", () => {
  const first = result("a");
  const second = result("b");
  const third = result("a", "/other");
  const results = [first, second, third];

  it("keys results by cwd and id so duplicate ids across projects stay distinct", () => {
    expect(sessionResultKey(first)).not.toBe(sessionResultKey(third));
  });

  it("defaults selection to the first result", () => {
    expect(defaultSelectedSessionKey(results)).toBe(sessionResultKey(first));
    expect(defaultSelectedSessionKey([])).toBeUndefined();
  });

  it("moves selection down and wraps around", () => {
    expect(nextSelectedSessionKey(results, sessionResultKey(first), "down")).toBe(sessionResultKey(second));
    expect(nextSelectedSessionKey(results, sessionResultKey(third), "down")).toBe(sessionResultKey(first));
    expect(nextSelectedSessionKey(results, sessionResultKey(first), "up")).toBe(sessionResultKey(third));
  });

  it("recovers from a stale selection", () => {
    expect(nextSelectedSessionKey(results, "missing", "down")).toBe(sessionResultKey(first));
    expect(nextSelectedSessionKey(results, "missing", "up")).toBe(sessionResultKey(third));
    expect(nextSelectedSessionKey([], undefined, "down")).toBeUndefined();
  });

  it("resolves the selected result by key", () => {
    expect(selectedSessionResult(results, sessionResultKey(second))?.session.id).toBe("b");
    expect(selectedSessionResult(results, undefined)).toBeUndefined();
  });
});
