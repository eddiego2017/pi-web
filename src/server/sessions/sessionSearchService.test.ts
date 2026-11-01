import { describe, expect, it } from "vitest";
import type { ArchivedSessionRecord } from "./sessionArchiveStore.js";
import type { PiSessionListEntry } from "./piSessionService.js";
import { searchSessions, searchSessionsStream, type SessionSearchSources } from "./sessionSearchService.js";

function sessionFileContent(lines: unknown[]): string {
  return lines.map((line) => JSON.stringify(line)).join("\n");
}

function listEntry(overrides: Partial<PiSessionListEntry> = {}): PiSessionListEntry {
  return {
    id: "session-1",
    path: "/sessions/session-1.jsonl",
    cwd: "/repo",
    created: new Date("2026-07-01T00:00:00.000Z"),
    modified: new Date("2026-07-02T00:00:00.000Z"),
    messageCount: 2,
    firstMessage: "first",
    allMessagesText: "deploy nginx with cert-manager and reply",
    ...overrides,
  };
}

function simpleSessionFile(text: string): string {
  return sessionFileContent([
    { type: "session", version: 3, id: "session-1", timestamp: "2026-07-01T00:00:00.000Z", cwd: "/repo" },
    { type: "message", id: "m1", parentId: null, timestamp: "2026-07-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text }] } },
  ]);
}

function sources(overrides: Partial<SessionSearchSources> = {}): SessionSearchSources {
  return {
    listCandidates: () => Promise.resolve([]),
    listWorkspaceCwds: () => Promise.resolve([]),
    listArchived: () => Promise.resolve([]),
    readSessionFile: () => Promise.reject(new Error("no file")),
    ...overrides,
  };
}

describe("searchSessions", () => {
  it("returns empty results for a blank query", async () => {
    const response = await searchSessions(sources(), { query: "   " });
    expect(response).toEqual({ results: [], truncated: false });
  });

  it("scopes the search to a cwd when provided", async () => {
    const listed: string[] = [];
    const response = await searchSessions(sources({
      listCandidates: (cwd) => {
        listed.push(cwd);
        return Promise.resolve([listEntry()]);
      },
      readSessionFile: () => Promise.resolve(simpleSessionFile("deploy nginx please")),
    }), { query: "nginx", cwd: "/repo" });

    expect(listed).toEqual(["/repo"]);
    expect(response.results).toHaveLength(1);
    expect(response.results[0]?.session.id).toBe("session-1");
    expect(response.results[0]?.matches[0]?.snippet).toContain("nginx");
  });

  it("searches all projects when cwd is omitted", async () => {
    const response = await searchSessions(sources({
      listWorkspaceCwds: () => Promise.resolve(["/repo-a", "/repo-b"]),
      listCandidates: (cwd) => Promise.resolve(cwd === "/repo-a"
        ? [listEntry({ id: "a", cwd, path: "/sessions/a.jsonl" })]
        : [listEntry({ id: "b", cwd, path: "/sessions/b.jsonl", allMessagesText: "unrelated words only" })]),
      readSessionFile: (path) => Promise.resolve(path === "/sessions/a.jsonl" ? simpleSessionFile("deploy nginx now") : simpleSessionFile("unrelated")),
    }), { query: "nginx" });

    expect(response.results.map((result) => result.session.id)).toEqual(["a"]);
  });

  it("does not treat the scanner's deliberately empty transcript aggregate as a negative match", async () => {
    const reads: string[] = [];
    await searchSessions(sources({
      listCandidates: () => Promise.resolve([
        listEntry({ id: "hit", path: "/sessions/hit.jsonl", allMessagesText: "" }),
        listEntry({ id: "miss", path: "/sessions/miss.jsonl", allMessagesText: "" }),
      ]),
      readSessionFile: (path) => {
        reads.push(path);
        return Promise.resolve(simpleSessionFile("deploy nginx now"));
      },
    }), { query: "nginx", cwd: "/repo" });

    expect(reads).toEqual(["/sessions/hit.jsonl", "/sessions/miss.jsonl"]);
  });

  it("enumerates all-project candidates through provider workspace paths and the shared listing contract", async () => {
    const listed: string[] = [];
    const response = await searchSessions(sources({
      listWorkspaceCwds: () => Promise.resolve(["/repo", "/worktree", "/repo"]),
      listCandidates: (cwd) => {
        listed.push(cwd);
        return Promise.resolve([listEntry({ id: cwd === "/repo" ? "main" : "worktree", cwd, path: `/sessions/${cwd === "/repo" ? "main" : "worktree"}.jsonl` })]);
      },
      readSessionFile: () => Promise.resolve(simpleSessionFile("deploy nginx now")),
    }), { query: "nginx" });

    expect(listed).toEqual(["/repo", "/worktree"]);
    expect(response.results.map((result) => result.session.id)).toEqual(["main", "worktree"]);
  });

  it("includes archived sessions and marks them", async () => {
    const archived: ArchivedSessionRecord = {
      sessionId: "arch-1",
      cwd: "/repo",
      archivedAt: "2026-06-01T00:00:00.000Z",
      archivePath: "/archive/arch-1.jsonl",
      created: "2026-05-01T00:00:00.000Z",
      modified: "2026-05-02T00:00:00.000Z",
      messageCount: 1,
      firstMessage: "old",
    };
    const response = await searchSessions(sources({
      listArchived: () => Promise.resolve([archived]),
      readSessionFile: () => Promise.resolve(simpleSessionFile("nginx history")),
    }), { query: "nginx", cwd: "/repo" });

    expect(response.results).toHaveLength(1);
    expect(response.results[0]?.session.archived).toBe(true);
    expect(response.results[0]?.session.id).toBe("arch-1");
  });

  it("excludes archived sessions from other cwds in scoped searches", async () => {
    const archived: ArchivedSessionRecord = {
      sessionId: "arch-1",
      cwd: "/other",
      archivedAt: "2026-06-01T00:00:00.000Z",
      archivePath: "/archive/arch-1.jsonl",
      created: "c",
      modified: "m",
      messageCount: 1,
      firstMessage: "old",
    };
    const response = await searchSessions(sources({
      listArchived: () => Promise.resolve([archived]),
      readSessionFile: () => Promise.resolve(simpleSessionFile("nginx history")),
    }), { query: "nginx", cwd: "/repo" });

    expect(response.results).toEqual([]);
  });

  it("prefers the archive record over a stale active listing for the same session", async () => {
    const archived: ArchivedSessionRecord = {
      sessionId: "session-1",
      cwd: "/repo",
      archivedAt: "2026-06-01T00:00:00.000Z",
      archivePath: "/archive/session-1.jsonl",
      created: "c",
      modified: "m",
      messageCount: 1,
      firstMessage: "old",
    };
    const reads: string[] = [];
    const response = await searchSessions(sources({
      listCandidates: () => Promise.resolve([listEntry()]),
      listArchived: () => Promise.resolve([archived]),
      readSessionFile: (path) => {
        reads.push(path);
        return Promise.resolve(simpleSessionFile("nginx history"));
      },
    }), { query: "nginx", cwd: "/repo" });

    expect(reads).toEqual(["/archive/session-1.jsonl"]);
    expect(response.results[0]?.session.archived).toBe(true);
  });

  it("skips session files removed after listing", async () => {
    const response = await searchSessions(sources({
      listCandidates: () => Promise.resolve([listEntry()]),
      readSessionFile: () => Promise.reject(Object.assign(new Error("gone"), { code: "ENOENT" })),
    }), { query: "nginx", cwd: "/repo" });

    expect(response.results).toEqual([]);
  });

  it("caps matches per session and reports the total", async () => {
    const messages = Array.from({ length: 5 }, (_, index) => ({
      type: "message",
      id: `m${String(index)}`,
      parentId: index === 0 ? null : `m${String(index - 1)}`,
      timestamp: "t",
      message: { role: "user", content: [{ type: "text", text: `nginx topic ${String(index)}` }] },
    }));
    const content = sessionFileContent([{ type: "session", version: 3, id: "session-1", timestamp: "t", cwd: "/repo" }, ...messages]);
    const response = await searchSessions(sources({
      listCandidates: () => Promise.resolve([listEntry()]),
      readSessionFile: () => Promise.resolve(content),
    }), { query: "nginx", cwd: "/repo" });

    expect(response.results[0]?.matches).toHaveLength(3);
    expect(response.results[0]?.totalMatches).toBe(5);
  });

  it("caps the number of result sessions and reports truncation", async () => {
    const sessionsList = Array.from({ length: 60 }, (_, index) => listEntry({
      id: `s${String(index)}`,
      path: `/sessions/s${String(index)}.jsonl`,
      modified: new Date(Date.UTC(2026, 0, 1, 0, index)),
    }));
    const response = await searchSessions(sources({
      listCandidates: () => Promise.resolve(sessionsList),
      readSessionFile: () => Promise.resolve(simpleSessionFile("nginx everywhere")),
    }), { query: "nginx", cwd: "/repo" });

    expect(response.results).toHaveLength(50);
    expect(response.truncated).toBe(true);
    // Newest-first ordering.
    expect(response.results[0]?.session.id).toBe("s59");
  });

  it("rejects all-project searches when the gateway cannot enumerate them", async () => {
    const withoutWorkspaceDiscovery = sources({ listCandidates: () => Promise.resolve([]) });
    delete withoutWorkspaceDiscovery.listWorkspaceCwds;
    await expect(searchSessions(withoutWorkspaceDiscovery, { query: "nginx" })).rejects.toThrow("Searching across all workspaces is not supported");
  });

  it("streams matching sessions as they are found", async () => {
    const events = [];
    for await (const event of searchSessionsStream(sources({
      listCandidates: () => Promise.resolve([
        listEntry({ id: "hit", path: "/sessions/hit.jsonl" }),
        listEntry({ id: "miss", path: "/sessions/miss.jsonl" }),
      ]),
      readSessionFile: (path) => Promise.resolve(path.endsWith("hit.jsonl") ? simpleSessionFile("deploy nginx now") : simpleSessionFile("unrelated")),
    }), { query: "nginx", cwd: "/repo" })) {
      events.push(event);
    }

    expect(events[0]).toMatchObject({ type: "result", result: { session: { id: "hit" } }, resultsCount: 1, scannedCount: 1 });
    expect(events.at(-1)).toMatchObject({ type: "done", resultsCount: 1, scannedCount: 2, truncated: false });
  });

  it("searches escaped Unicode and retains full session identity and public metadata", async () => {
    const id = "12345678-1234-4321-abcd-123456789abc";
    const response = await searchSessions(sources({
      listCandidates: () => Promise.resolve([listEntry({ id, allMessagesText: "", agentSubsession: true, metadata: { search: { label: "kept" } } })]),
      readSessionFile: () => Promise.resolve(simpleSessionFile("中文 ＡＢＣ").replace("中文", "\\u4e2d\\u6587")),
    }), { query: "中文 abc", cwd: "/repo" });
    expect(response.results[0]?.session).toMatchObject({ id, agentSubsession: true, metadata: { search: { label: "kept" } } });
  });

  it("does not hide I/O failures as empty results", async () => {
    await expect(searchSessions(sources({
      listCandidates: () => Promise.resolve([listEntry()]),
      readSessionFile: () => Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" })),
    }), { query: "nginx", cwd: "/repo" })).rejects.toThrow("denied");
  });

  it("stops scanning after cancellation during a file read", async () => {
    const controller = new AbortController();
    const reads: string[] = [];
    await expect(searchSessions(sources({
      listCandidates: () => Promise.resolve([listEntry(), listEntry({ id: "second", path: "/sessions/second.jsonl" })]),
      readSessionFile: (path, signal) => {
        expect(signal).toBe(controller.signal);
        reads.push(path);
        controller.abort();
        return Promise.resolve(simpleSessionFile("nginx"));
      },
    }), { query: "nginx", cwd: "/repo", signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(reads).toHaveLength(1);
  });

  it("flags matches on abandoned branches", async () => {
    const content = sessionFileContent([
      { type: "session", version: 3, id: "session-1", timestamp: "t", cwd: "/repo" },
      { type: "message", id: "m1", parentId: null, timestamp: "t", message: { role: "user", content: [{ type: "text", text: "nginx on branch" }] } },
      { type: "message", id: "m2", parentId: null, timestamp: "t", message: { role: "user", content: [{ type: "text", text: "current path talk" }] } },
    ]);
    const response = await searchSessions(sources({
      listCandidates: () => Promise.resolve([listEntry()]),
      readSessionFile: () => Promise.resolve(content),
    }), { query: "nginx", cwd: "/repo" });

    expect(response.results[0]?.matches[0]?.onCurrentPath).toBe(false);
  });
});
