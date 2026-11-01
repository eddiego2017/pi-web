import { describe, expect, it } from "vitest";
import type { Project, SessionInfo, SessionSearchResponse, Workspace } from "./api";
import { loadSessionTitleSearch, type SessionTitleSearchLoaderInput } from "./sessionTitleSearchLoader";

const projects: Project[] = [
  { id: "p1", name: "One", path: "/one", createdAt: "2026-07-01T00:00:00.000Z" },
  { id: "p2", name: "Two", path: "/two", createdAt: "2026-07-01T00:00:00.000Z" },
];
const firstWorkspace: Workspace = { id: "w1", projectId: "p1", path: "/one", label: "one", isMain: true, effectiveConfig: {} };
const secondWorkspace: Workspace = { id: "w2", projectId: "p2", path: "/two", label: "two", isMain: true, effectiveConfig: {} };

function session(id: string, cwd: string, name: string): SessionInfo {
  return {
    id,
    path: `${cwd}/${id}.jsonl`,
    cwd,
    name,
    created: "2026-07-01T00:00:00.000Z",
    modified: "2026-07-02T00:00:00.000Z",
    messageCount: 1,
    firstMessage: name,
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => { setTimeout(resolve, 0); });
  }
  throw new Error("Timed out waiting for update");
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolvePromise: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => { resolvePromise = resolve; });
  return {
    promise,
    resolve(value) {
      if (resolvePromise === undefined) throw new Error("Deferred promise was not initialized");
      resolvePromise(value);
    },
  };
}

describe("loadSessionTitleSearch", () => {
  it("emits cached sessions immediately, then updates after each workspace finishes", async () => {
    const first = deferred<readonly SessionInfo[]>();
    const second = deferred<readonly SessionInfo[]>();
    const updates: { response: SessionSearchResponse; scannedCount: number }[] = [];
    const controller = new AbortController();
    const load = loadSessionTitleSearch({
      query: "",
      scope: "all",
      projects,
      workspacesByProjectId: { p1: [firstWorkspace], p2: [secondWorkspace] },
      selectedWorkspace: firstWorkspace,
      selectedSessions: [session("cached", "/one", "Cached session")],
      signal: controller.signal,
      listProjectWorkspaces: () => Promise.resolve([]),
      listSessions: (cwd) => cwd === "/one" ? first.promise : second.promise,
      onUpdate: (response, scannedCount) => { updates.push({ response, scannedCount }); },
    });

    expect(updates.map((update) => update.response.results.map((result) => result.session.id))).toEqual([["cached"]]);
    expect(updates.at(-1)?.scannedCount).toBe(0);

    second.resolve([session("two", "/two", "Second workspace")]);
    await waitFor(() => updates.at(-1)?.response.results.some((result) => result.session.id === "two") === true);
    expect(updates.at(-1)?.response.results.map((result) => result.session.id)).toEqual(expect.arrayContaining(["cached", "two"]));
    expect(updates.at(-1)?.scannedCount).toBe(1);

    first.resolve([session("one-a", "/one", "First workspace A"), session("one-b", "/one", "First workspace B")]);
    await load;
    expect(updates.at(-1)?.response.results.map((result) => result.session.id)).toEqual(expect.arrayContaining(["one-a", "one-b", "two"]));
    expect(updates.at(-1)?.response.results.map((result) => result.session.id)).not.toContain("cached");
    expect(updates.at(-1)?.scannedCount).toBe(3);
  });

  it("starts cached project workspaces before waiting for uncached project discovery", async () => {
    const undiscoveredProject = deferred<readonly Workspace[]>();
    const firstSessions = deferred<readonly SessionInfo[]>();
    const updates: SessionSearchResponse[] = [];
    const load = loadSessionTitleSearch({
      query: "",
      scope: "all",
      projects,
      workspacesByProjectId: { p1: [firstWorkspace] },
      selectedSessions: [],
      signal: new AbortController().signal,
      listProjectWorkspaces: () => undiscoveredProject.promise,
      listSessions: (cwd) => cwd === "/one" ? firstSessions.promise : Promise.resolve([]),
      onUpdate: (response) => { updates.push(response); },
    });

    firstSessions.resolve([session("one", "/one", "First workspace")]);
    await waitFor(() => updates.length > 0);
    expect(updates.at(-1)?.results.map((result) => result.session.id)).toEqual(["one"]);

    undiscoveredProject.resolve([secondWorkspace]);
    await load;
  });

  it("reuses cached workspace results when refreshing the selected workspace fails", async () => {
    const updates: SessionSearchResponse[] = [];
    await loadSessionTitleSearch({
      query: "cache",
      scope: "workspace",
      projects,
      workspacesByProjectId: {},
      selectedWorkspace: firstWorkspace,
      selectedSessions: [session("cached", "/one", "Cached session")],
      signal: new AbortController().signal,
      listProjectWorkspaces: () => Promise.resolve([]),
      listSessions: () => Promise.reject(new Error("offline")),
      onUpdate: (response) => { updates.push(response); },
    });

    expect(updates.at(-1)?.results.map((result) => result.session.id)).toEqual(["cached"]);
  });

  it("re-ranks cached workspace titles without fetching every transcript list again", async () => {
    const cache = new Map<string, readonly SessionInfo[]>();
    let reads = 0;
    const updates: SessionSearchResponse[] = [];
    const input: SessionTitleSearchLoaderInput = {
      query: "", scope: "all", projects,
      workspacesByProjectId: { p1: [firstWorkspace], p2: [secondWorkspace] },
      selectedSessions: [], sessionCache: cache, signal: new AbortController().signal,
      listProjectWorkspaces: () => Promise.resolve([]),
      listSessions: (cwd: string) => { reads += 1; return Promise.resolve([session(cwd, cwd, cwd === "/one" ? "Alpha" : "Beta")]); },
      onUpdate: (response: SessionSearchResponse) => { updates.push(response); },
    };
    await loadSessionTitleSearch(input);
    expect(reads).toBe(2);
    await loadSessionTitleSearch({ ...input, query: "beta" });
    expect(reads).toBe(2);
    expect(updates.at(-1)?.results.map((result) => result.session.name)).toEqual(["Beta"]);
  });

  it("does not emit updates after cancellation", async () => {
    const pending = deferred<readonly SessionInfo[]>();
    const updates: SessionSearchResponse[] = [];
    const controller = new AbortController();
    const load = loadSessionTitleSearch({
      query: "",
      scope: "workspace",
      projects,
      workspacesByProjectId: {},
      selectedWorkspace: firstWorkspace,
      selectedSessions: [],
      signal: controller.signal,
      listProjectWorkspaces: () => Promise.resolve([]),
      listSessions: () => pending.promise,
      onUpdate: (response) => { updates.push(response); },
    });

    controller.abort();
    pending.resolve([session("late", "/one", "Late session")]);
    await expect(load).rejects.toMatchObject({ name: "AbortError" });
    expect(updates).toEqual([]);
  });
});
