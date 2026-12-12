import { describe, expect, it, vi } from "vitest";
import { initialAppState, type AppState } from "./appState";
import type { AppTabsReplaceRequest, AppTabsReplaceResponse, AppTabsSnapshot, Machine, Project, SessionActivity, SessionInfo, SessionStatus, Workspace } from "./api";
import { AppTabStore, appTabContext, appTabLabel, appTabLocationFromState, appTabSignal, blankAppTabLocationFromState, navigationForAppTab, type AppTab, type AppTabLocation, type AppTabsApi } from "./openSessionTabs";

describe("AppTabStore", () => {
  it("keeps active tab per-window and never sends it to the server", async () => {
    const api = controlledApi();
    const store = new AppTabStore({ api, createId: idSequence("tab-one", "tab-two") });
    await store.refresh();

    store.create(location("one"));
    store.create(location("two"));
    store.activate("tab-one");
    await vi.waitFor(() => { expect(api.requests).toHaveLength(1); });

    expect(api.requests[0]).toEqual({
      baseEpoch: "daemon-a",
      baseRevision: 0,
      tabs: [expect.objectContaining({ id: "tab-one" }), expect.objectContaining({ id: "tab-two" })],
    });
    expect(store.state().activeTabId).toBe("tab-one");
  });

  it("restores only this window's remembered selection after reload without a shared write", async () => {
    const api = controlledApi({ epoch: "daemon-a", revision: 3, tabs: [appTab("first", location("one")), appTab("second", location("two"))] });
    const activeTabMemory = new Map<string, string>();
    const store = new AppTabStore({ api, activeTabMemory });
    await store.refresh();
    store.activate("second");

    const reloaded = new AppTabStore({ api, activeTabMemory });
    const otherWindow = new AppTabStore({ api, activeTabMemory: new Map() });
    expect((await reloaded.refresh()).activeTabId).toBe("second");
    expect((await otherWindow.refresh()).activeTabId).toBe("first");
    expect(api.requests).toEqual([]);
  });

  it("loads an authoritative server snapshot without browser persistence", async () => {
    const api = controlledApi({ epoch: "daemon-a", revision: 3, tabs: [appTab("server-tab", location("one"))] });
    const store = new AppTabStore({ api });

    await store.refresh();

    expect(store.state()).toMatchObject({ activeTabId: "server-tab", tabs: [{ id: "server-tab", sessionId: "one" }] });
  });

  it.each([
    { epoch: "daemon-a", revision: 1 },
    { epoch: "daemon-a", revision: 9 },
    { epoch: "retired-daemon", revision: 9 },
    { epoch: "other-daemon", revision: 0 },
  ])("rejects a late older request ($epoch:$revision) without changing the window's active tab", async (stale) => {
    let finishOlder: ((snapshot: AppTabsSnapshot) => void) | undefined;
    const older = new Promise<AppTabsSnapshot>((resolve) => { finishOlder = resolve; });
    let reads = 0;
    const api: AppTabsApi = {
      snapshot: () => ++reads === 1 ? older : Promise.resolve({ epoch: "daemon-a", revision: 2, tabs: [appTab("newer", location("two"))] }),
      replace: () => Promise.reject(new Error("Unexpected mutation")),
    };
    const store = new AppTabStore({ api });
    const staleRefresh = store.refresh();
    await store.refresh();
    finishOlder?.({ ...stale, tabs: [appTab("older", location("one"))] });
    await staleRefresh;
    expect(store.state()).toMatchObject({ activeTabId: "newer", tabs: [{ id: "newer", sessionId: "two" }] });
  });

  it("ignores lower revisions within an epoch but refreshes an empty restarted daemon", async () => {
    const snapshots: AppTabsSnapshot[] = [
      { epoch: "daemon-a", revision: 8, tabs: [appTab("committed", location("one"))] },
      { epoch: "daemon-a", revision: 7, tabs: [] },
      { epoch: "daemon-b", revision: 0, tabs: [] },
    ];
    const replace = vi.fn(() => Promise.reject(new Error("Unexpected mutation")));
    const api: AppTabsApi = {
      snapshot: () => {
        const snapshot = snapshots.shift();
        if (snapshot === undefined) throw new Error("Unexpected read");
        return Promise.resolve(snapshot);
      },
      replace,
    };
    const onRemoteChange = vi.fn();
    const store = new AppTabStore({ api, onRemoteChange });
    await store.refresh();
    await store.refresh();
    expect(store.state().tabs.map((tab) => tab.id)).toEqual(["committed"]);

    await store.refresh();

    expect(store.state()).toEqual({ tabs: [], activeTabId: "" });
    expect(onRemoteChange).toHaveBeenLastCalledWith({ tabs: [], activeTabId: "" });
    expect(replace).not.toHaveBeenCalled();
  });

  it("rebases only pending changes after a daemon restart and rejects a late pre-restart read", async () => {
    let finishOlder: ((snapshot: AppTabsSnapshot) => void) | undefined;
    const older = new Promise<AppTabsSnapshot>((resolve) => { finishOlder = resolve; });
    const committed = appTab("committed", location("committed"));
    const requests: AppTabsReplaceRequest[] = [];
    let reads = 0;
    const api: AppTabsApi = {
      snapshot: () => ++reads === 1 ? Promise.resolve({ epoch: "daemon-a", revision: 8, tabs: [committed] }) : older,
      replace: (request) => {
        requests.push(request);
        // Bound the original infinite stale-CAS retry failure.
        if (requests.length > 3) return Promise.reject(new Error("CAS did not converge"));
        if (request.baseEpoch !== "daemon-b") return Promise.resolve({ accepted: false, epoch: "daemon-b", revision: 0, tabs: [] });
        return Promise.resolve({ accepted: true, epoch: "daemon-b", revision: request.baseRevision + 1, tabs: request.tabs });
      },
    };
    const onBackgroundError = vi.fn();
    const store = new AppTabStore({ api, createId: idSequence("pending", "next"), onBackgroundError });
    await store.refresh();
    const staleRefresh = store.refresh();
    store.create(location("local"));
    await vi.waitFor(() => { expect(requests).toHaveLength(2); });

    expect(requests[0]).toMatchObject({ baseEpoch: "daemon-a", baseRevision: 8, tabs: [{ id: "committed" }, { id: "pending" }] });
    expect(requests[1]).toMatchObject({ baseEpoch: "daemon-b", baseRevision: 0, tabs: [{ id: "pending" }] });
    finishOlder?.({ epoch: "daemon-a", revision: 99, tabs: [committed] });
    await staleRefresh;
    expect(store.state()).toMatchObject({ activeTabId: "pending", tabs: [{ id: "pending" }] });
    expect(store.state().tabs).toHaveLength(1);

    store.create(location("next"));
    await vi.waitFor(() => { expect(requests).toHaveLength(3); });
    expect(requests[2]).toMatchObject({ baseEpoch: "daemon-b", baseRevision: 1, tabs: [{ id: "pending" }, { id: "next" }] });
    expect(onBackgroundError).not.toHaveBeenCalled();
  });

  it("retries a mutation acknowledged by a retired daemon after a concurrent refresh discovers the restart", async () => {
    let finishRefresh: ((snapshot: AppTabsSnapshot) => void) | undefined;
    const refreshSnapshot = new Promise<AppTabsSnapshot>((resolve) => { finishRefresh = resolve; });
    let finishReplace: ((response: AppTabsReplaceResponse) => void) | undefined;
    const oldResponse = new Promise<AppTabsReplaceResponse>((resolve) => { finishReplace = resolve; });
    const committed = appTab("committed", location("committed"));
    const requests: AppTabsReplaceRequest[] = [];
    let reads = 0;
    const api: AppTabsApi = {
      snapshot: () => ++reads === 1 ? Promise.resolve({ epoch: "daemon-a", revision: 8, tabs: [committed] }) : refreshSnapshot,
      replace: (request) => {
        requests.push(request);
        if (requests.length > 2) return Promise.reject(new Error("CAS did not converge"));
        if (requests.length === 1) return oldResponse;
        return Promise.resolve({ accepted: true, epoch: "daemon-b", revision: 1, tabs: request.tabs });
      },
    };
    const onBackgroundError = vi.fn();
    const store = new AppTabStore({ api, createId: () => "pending", onBackgroundError });
    await store.refresh();
    const refresh = store.refresh();
    store.create(location("local"));
    await vi.waitFor(() => { expect(requests).toHaveLength(1); });

    finishRefresh?.({ epoch: "daemon-b", revision: 0, tabs: [] });
    await refresh;
    finishReplace?.({ accepted: true, epoch: "daemon-a", revision: 9, tabs: requests[0]?.tabs ?? [] });
    await vi.waitFor(() => { expect(requests).toHaveLength(2); });

    expect(requests[1]).toMatchObject({ baseEpoch: "daemon-b", baseRevision: 0, tabs: [{ id: "pending" }] });
    expect(requests[1]?.tabs).toHaveLength(1);
    expect(store.state()).toMatchObject({ activeTabId: "pending", tabs: [{ id: "pending" }] });
    expect(store.state().tabs).toHaveLength(1);
    expect(onBackgroundError).not.toHaveBeenCalled();
  });

  it("retains repeated contribution query values across server projection and detached reads", async () => {
    const candidate = appTab("tab", location("one"));
    candidate.navigation.surface.contributionQuery = {
      "pi-web.files.workspace.files--file": "src/main.ts",
      "pi-web.terminal.workspace.terminal--terminal": "terminal-1",
      "git.workspace.git--diff": ["one.ts", "two.ts"],
    };
    const store = new AppTabStore({ api: controlledApi({ epoch: "daemon-a", revision: 1, tabs: [candidate] }) });
    await store.refresh();
    const values = store.state().tabs[0]?.navigation.surface.contributionQuery?.["git.workspace.git--diff"];
    if (!Array.isArray(values)) throw new Error("Expected repeated query values");
    values.push("mutated.ts");
    expect(store.state().tabs[0]?.navigation.surface).toEqual(candidate.navigation.surface);
  });

  it("rebases pending local mutations after losing a compare-and-set race", async () => {
    let attempts = 0;
    const requests: AppTabsReplaceRequest[] = [];
    const api: AppTabsApi = {
      snapshot: () => Promise.resolve({ epoch: "daemon-a", revision: 1, tabs: [appTab("remote-one", location("remote-one"))] }),
      replace: (request) => {
        requests.push(request);
        attempts += 1;
        if (attempts > 2) return Promise.reject(new Error("CAS did not converge"));
        if (attempts === 1) return Promise.resolve({ accepted: false, epoch: "daemon-a", revision: 2, tabs: [appTab("remote-two", location("remote-two"))] });
        return Promise.resolve({ accepted: true, epoch: "daemon-a", revision: 3, tabs: request.tabs });
      },
    };
    const store = new AppTabStore({ api, createId: () => "local-tab" });
    await store.refresh();

    store.create(location("local"));
    await vi.waitFor(() => { expect(requests).toHaveLength(2); });

    expect(requests[0]?.baseRevision).toBe(1);
    expect(requests[1]).toMatchObject({
      baseEpoch: "daemon-a",
      baseRevision: 2,
      tabs: [{ id: "remote-two" }, { id: "local-tab" }],
    });
    expect(store.state().tabs.map((tab) => tab.id)).toEqual(["remote-two", "local-tab"]);
  });

  it("does not replay a stale location capture over a remote retarget on CAS conflict", async () => {
    const initial = appTab("shared", location("one"));
    const remote = appTab("shared", location("two"));
    const requests: AppTabsReplaceRequest[] = [];
    const store = new AppTabStore({ api: {
      snapshot: () => Promise.resolve({ epoch: "daemon-a", revision: 1, tabs: [initial] }),
      replace: (request) => {
        requests.push(request);
        return Promise.resolve({ accepted: requests.length > 1, epoch: "daemon-a", revision: 2, tabs: [remote] });
      },
    } });
    await store.refresh();
    store.replaceActive({ ...location("one"), sessionName: "Local metadata refresh" });
    await vi.waitFor(() => { expect(store.state().tabs[0]?.sessionId).toBe("two"); });
    expect(requests.slice(1).every(({ tabs }) => tabs[0]?.sessionId === "two")).toBe(true);
    expect(store.state().activeTabId).toBe("shared");
  });

  it("retains mutations made before the first server snapshot", async () => {
    let resolveSnapshot: ((snapshot: AppTabsSnapshot) => void) | undefined;
    const snapshot = new Promise<AppTabsSnapshot>((resolve) => { resolveSnapshot = resolve; });
    const requests: AppTabsReplaceRequest[] = [];
    const api: AppTabsApi = {
      snapshot: () => snapshot,
      replace: (request) => {
        requests.push(request);
        return Promise.resolve({ accepted: true, epoch: "daemon-a", revision: 1, tabs: request.tabs });
      },
    };
    const store = new AppTabStore({ api, createId: () => "local-tab" });
    const refresh = store.refresh();
    store.create(location("local"));

    resolveSnapshot?.({ epoch: "daemon-a", revision: 0, tabs: [] });
    await refresh;
    await vi.waitFor(() => { expect(requests).toHaveLength(1); });

    expect(requests[0]?.tabs).toMatchObject([{ id: "local-tab" }]);
  });

  it("selects the right neighbor, then left neighbor, when closing the active tab", async () => {
    const api = controlledApi();
    const store = new AppTabStore({ api, createId: idSequence("tab-one", "tab-two", "tab-three") });
    await store.refresh();
    store.create(location("one"));
    store.create(location("two"));
    store.create(location("three"));
    store.activate("tab-two");

    expect(store.close("tab-two").nextTab?.id).toBe("tab-three");
    expect(store.close("tab-three").nextTab?.id).toBe("tab-one");
    expect(store.close("tab-one").nextTab).toBeUndefined();
    expect(store.state()).toEqual({ tabs: [], activeTabId: "" });
  });

  it("rebinds every matching tab when a temporary session gets its permanent id", async () => {
    const store = new AppTabStore({ api: controlledApi(), createId: idSequence("tab-one", "tab-two") });
    await store.refresh();
    store.create(location("pending-session"));
    store.create(location("pending-session"));

    store.replaceSession("local", "pending-session", { ...session("real-session"), name: "New session" });

    expect(store.state().tabs.map((tab) => ({ sessionId: tab.sessionId, navigationSessionId: tab.navigation.sessionId }))).toEqual([
      { sessionId: "real-session", navigationSessionId: "real-session" },
      { sessionId: "real-session", navigationSessionId: "real-session" },
    ]);
  });

  it("keeps unavailable session tabs instead of silently removing them", async () => {
    const store = new AppTabStore({ api: controlledApi(), createId: idSequence("tab-one", "tab-two") });
    await store.refresh();
    store.create(location("one"));
    store.create(location("one"));

    store.markSessionsUnavailable("local", new Set(["one"]));
    expect(store.state().tabs.every((tab) => tab.unavailable === true)).toBe(true);

    store.reconcileWorkspaceSessions("local", "workspace", [{ ...session("one"), name: "Available again" }]);
    expect(store.state().tabs.every((tab) => tab.unavailable !== true && tab.sessionName === "Available again")).toBe(true);
  });
});

describe("app tab presentation", () => {
  it("labels blank tabs and prefers session name, first message, then id", () => {
    expect(appTabLabel({ firstMessage: "", sessionId: undefined })).toBe("New tab");
    expect(appTabLabel({ sessionName: " Named ", firstMessage: "Prompt", sessionId: "abcdefghij" })).toBe("Named");
    expect(appTabLabel({ firstMessage: "Prompt", sessionId: "abcdefghij" })).toBe("Prompt");
    expect(appTabLabel({ firstMessage: "", sessionId: "abcdefghij" })).toBe("abcdefgh");
  });

  it("adds machine context only when needed", () => {
    const candidate = appTab("tab", location("one", "remote"));
    expect(appTabContext(candidate, false)).toBe("project · main");
    expect(appTabContext(candidate, true)).toBe("Remote · project · main");
  });

  it("prioritizes sending and error signals over active status", () => {
    const status = sessionStatus("one", true);
    const error: SessionActivity = { sessionId: "one", phase: "error", label: "Failed", at: "now" };
    expect(appTabSignal(status, error, true)).toBe("sending");
    expect(appTabSignal(status, error, false)).toBe("error");
    expect(appTabSignal(status, undefined, false)).toBe("active");
    expect(appTabSignal(sessionStatus("one", false), undefined, false)).toBeUndefined();
  });

  it("opens a switched tab in chat while retaining its workspace surface", () => {
    const candidate = appTab("tab", {
      ...location("one"),
      navigation: { ...location("one").navigation, tool: "pi-web.files:workspace.files", view: "workspace", surface: { contributionQuery: { "pi-web.files.workspace.files--file": "src/main.ts" } } },
    });
    expect(navigationForAppTab(candidate)).toMatchObject({ tool: "pi-web.files:workspace.files", view: "chat", surface: { contributionQuery: { "pi-web.files.workspace.files--file": "src/main.ts" } } });
  });
});

describe("appTabLocationFromState", () => {
  it("captures the selected session and blank tabs retain workspace context", () => {
    const state: AppState = {
      ...initialAppState(),
      selectedMachine: machine("remote"),
      selectedProject: project("project"),
      selectedWorkspace: workspace("workspace", "project"),
      selectedSession: session("session"),
      mainView: "workspace",
      workspaceTool: "git:workspace.git",
    };
    expect(appTabLocationFromState(state, state.selectedSession, { "pi-web.files.workspace.files--file": "src/main.ts" })).toMatchObject({ machineId: "remote", projectId: "project", workspaceId: "workspace", sessionId: "session", navigation: { sessionId: "session", surface: { contributionQuery: { "pi-web.files.workspace.files--file": "src/main.ts" } } } });
    const query = { "pi-web.files.workspace.files--file": "src/main.ts", "pi-web.terminal.workspace.terminal--terminal": "terminal-1" };
    expect(blankAppTabLocationFromState(state, query)).toMatchObject({ machineId: "remote", projectId: "project", workspaceId: "workspace", sessionId: undefined, navigation: { sessionId: undefined, sessionSpecified: true, view: "chat", surface: { contributionQuery: query } } });
  });
});

function controlledApi(initial: AppTabsSnapshot = { epoch: "daemon-a", revision: 0, tabs: [] }) {
  let snapshot = initial;
  const requests: AppTabsReplaceRequest[] = [];
  const api: AppTabsApi & { requests: AppTabsReplaceRequest[] } = {
    requests,
    snapshot: () => Promise.resolve(snapshot),
    replace: (request): Promise<AppTabsReplaceResponse> => {
      requests.push(request);
      snapshot = { epoch: snapshot.epoch, revision: snapshot.revision + 1, tabs: request.tabs };
      return Promise.resolve({ accepted: true, ...snapshot });
    },
  };
  return api;
}

function appTab(id: string, candidate: AppTabLocation): AppTab { return { ...candidate, id }; }

function location(sessionId: string, machineId = "local"): AppTabLocation {
  return {
    machineId,
    machineName: machineId === "local" ? "local" : "Remote",
    projectId: "project",
    projectName: "project",
    workspaceId: "workspace",
    workspaceLabel: "main",
    workspacePath: "/tmp/project",
    sessionId,
    sessionPath: `/tmp/project/.pi/sessions/${sessionId}`,
    sessionName: sessionId,
    firstMessage: "",
    navigation: { machineId, projectId: "project", workspaceId: "workspace", sessionId, tool: "pi-web.files:workspace.files", view: "chat", surface: {} },
  };
}

function machine(id: string): Machine { return { id, name: id, kind: id === "local" ? "local" : "remote", createdAt: "now", updatedAt: "now" }; }
function project(id: string): Project { return { id, name: id, path: `/tmp/${id}`, createdAt: "now" }; }
function workspace(id: string, projectId: string): Workspace { return { id, projectId, path: `/tmp/${projectId}`, label: "main", isMain: true, effectiveConfig: {} }; }
function session(id: string): SessionInfo { return { id, path: `/tmp/project/.pi/sessions/${id}`, cwd: "/tmp/project", name: id, created: "now", modified: "now", messageCount: 0, firstMessage: "" }; }
function sessionStatus(sessionId: string, isStreaming: boolean): SessionStatus { return { sessionId, isStreaming, isCompacting: false, isBashRunning: false, pendingMessageCount: 0, queuedMessages: [], tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 }; }
function idSequence(...ids: string[]): () => string { let index = 0; return () => ids[index++] ?? `tab-${String(index)}`; }
