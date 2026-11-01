import { describe, expect, it } from "vitest";
import { entryMatchesTokens, parseSearchTokens, searchEntries, searchableEntriesFromSession, type SearchableEntry } from "./sessionSearch.js";

function entry(overrides: Partial<SearchableEntry> = {}): SearchableEntry {
  return {
    entryId: "e1",
    role: "user",
    text: "deploy nginx with cert-manager",
    onCurrentPath: true,
    ...overrides,
  };
}

describe("parseSearchTokens", () => {
  it("splits on whitespace and lowercases", () => {
    expect(parseSearchTokens("  Deploy   NGINX ")).toEqual(["deploy", "nginx"]);
  });

  it("applies NFKC normalization so full-width forms match", () => {
    expect(parseSearchTokens("ＮＧＩＮＸ")).toEqual(["nginx"]);
  });

  it("returns no tokens for blank queries", () => {
    expect(parseSearchTokens("   ")).toEqual([]);
  });
});

describe("entryMatchesTokens", () => {
  it("requires every token to appear (AND semantics)", () => {
    expect(entryMatchesTokens("deploy nginx now", ["deploy", "nginx"])).toBe(true);
    expect(entryMatchesTokens("deploy apache now", ["deploy", "nginx"])).toBe(false);
  });

  it("matches CJK substrings without word boundaries", () => {
    expect(entryMatchesTokens("我哋今日部署nginx到集群", ["部署", "nginx"])).toBe(true);
  });

  it("never matches with an empty token list", () => {
    expect(entryMatchesTokens("anything", [])).toBe(false);
  });
});

describe("searchEntries", () => {
  it("returns matches with highlight ranges over the snippet", () => {
    const matches = searchEntries([entry()], ["nginx"]);
    expect(matches).toHaveLength(1);
    const match = matches[0];
    expect(match?.entryId).toBe("e1");
    const range = match?.ranges[0];
    expect(range === undefined ? undefined : match?.snippet.slice(range.start, range.end)).toBe("nginx");
  });

  it("highlights every token occurrence inside the snippet window", () => {
    const match = searchEntries([entry({ text: "nginx then nginx again" })], ["nginx"])[0];
    const highlighted = match?.ranges.map((r) => match.snippet.slice(r.start, r.end));
    expect(highlighted).toEqual(["nginx", "nginx"]);
  });

  it("skips entries that do not match all tokens", () => {
    const matches = searchEntries([entry({ text: "just apache" }), entry({ entryId: "e2", text: "nginx deploy" })], ["deploy", "nginx"]);
    expect(matches.map((m) => m.entryId)).toEqual(["e2"]);
  });

  it("centers long snippets near the first match and adds ellipses", () => {
    const text = `${"a ".repeat(100)}needle${" b".repeat(100)}`;
    const match = searchEntries([entry({ text })], ["needle"])[0];
    expect(match?.snippet).toContain("needle");
    expect(match?.snippet.startsWith("…")).toBe(true);
    expect(match?.snippet.endsWith("…")).toBe(true);
    expect(match?.snippet.length ?? Infinity).toBeLessThan(text.length);
    const range = match?.ranges[0];
    expect(range === undefined ? undefined : match?.snippet.slice(range.start, range.end)).toBe("needle");
  });

  it("collapses whitespace in snippets", () => {
    const match = searchEntries([entry({ text: "deploy\n\n  nginx\tnow" })], ["nginx"])[0];
    expect(match?.snippet).toBe("deploy nginx now");
  });

  it("preserves case-insensitive matches while highlighting original text", () => {
    const match = searchEntries([entry({ text: "Deploy NGINX today" })], ["nginx"])[0];
    const range = match?.ranges[0];
    expect(range === undefined ? undefined : match?.snippet.slice(range.start, range.end)).toBe("NGINX");
  });

  it("carries branch and timestamp metadata through", () => {
    const match = searchEntries([entry({ onCurrentPath: false, timestamp: "2026-07-01T00:00:00.000Z" })], ["nginx"])[0];
    expect(match?.onCurrentPath).toBe(false);
    expect(match?.timestamp).toBe("2026-07-01T00:00:00.000Z");
  });

  it("drops highlight ranges when NFKC changes string length", () => {
    const match = searchEntries([entry({ text: "ﬁnd nginx setup" })], ["nginx"])[0];
    expect(match?.snippet).toContain("nginx");
    expect(match?.ranges).toEqual([]);
  });
});

describe("searchableEntriesFromSession", () => {
  const fileEntries = [
    { type: "session", version: 3, id: "s", timestamp: "t0", cwd: "/repo" },
    { type: "message", id: "m1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "first question" }] } },
    { type: "message", id: "m2", parentId: "m1", timestamp: "t2", message: { role: "assistant", content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "first answer" }] } },
    { type: "message", id: "m3", parentId: "m1", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "branched question" }] } },
    { type: "message", id: "m4", parentId: "m3", timestamp: "t4", message: { role: "toolResult", content: [{ type: "text", text: "tool output" }] } },
    { type: "model_change", id: "m5", parentId: "m3", timestamp: "t5", provider: "p", modelId: "m" },
  ];

  it("extracts only user/assistant message text", () => {
    const entries = searchableEntriesFromSession(fileEntries);
    expect(entries.map((e) => e.entryId)).toEqual(["m1", "m2", "m3"]);
    expect(entries.map((e) => e.text)).toEqual(["first question", "first answer", "branched question"]);
  });

  it("marks entries off the root-to-leaf path", () => {
    const entries = searchableEntriesFromSession(fileEntries);
    const byId = new Map(entries.map((e) => [e.entryId, e]));
    // Leaf is m5 (last entry), path: m5 -> m3 -> m1. m2 is an abandoned branch.
    expect(byId.get("m1")?.onCurrentPath).toBe(true);
    expect(byId.get("m3")?.onCurrentPath).toBe(true);
    expect(byId.get("m2")?.onCurrentPath).toBe(false);
  });

  it("ignores thinking content when searching assistant messages", () => {
    const entries = searchableEntriesFromSession(fileEntries);
    expect(entries.find((e) => e.entryId === "m2")?.text).not.toContain("hidden");
  });

  it("supports plain string message content", () => {
    const entries = searchableEntriesFromSession([
      { type: "message", id: "m1", parentId: null, timestamp: "t", message: { role: "user", content: "plain text" } },
    ]);
    expect(entries[0]?.text).toBe("plain text");
  });
});
