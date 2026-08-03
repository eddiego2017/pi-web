import { describe, expect, it } from "vitest";
import { initialAppState, type AppState } from "./appState";
import type { Machine, Project, SessionActivity, SessionInfo, SessionStatus, Workspace } from "./api";
import type { KeyValueStorage } from "./controllers/sessionStorageMemory";
import { APP_TABS_STORAGE_KEY, AppTabStore, appTabContext, appTabLabel, appTabLocationFromState, appTabSignal, blankAppTabLocationFromState, navigationForAppTab, type AppTab, type AppTabLocation } from "./openSessionTabs";

const LEGACY_SESSION_TABS_STORAGE_KEY = "pi-web:session-tabs:v2";

describe("AppTabStore", () => {
  it("uses stable tab identities and allows the same session in multiple tabs", () => {
    const store = new AppTabStore(memoryStorage(), undefined, idSequence("tab-one", "tab-two"));

    store.create(location("one"));
    store.create(location("one"));

    expect(store.state().tabs.map((tab) => ({ id: tab.id, sessionId: tab.sessionId }))).toEqual([
      { id: "tab-one", sessionId: "one" },
      { id: "tab-two", sessionId: "one" },
    ]);
    expect(store.state().activeTabId).toBe("tab-two");
  });

  it("replaces only the active tab when navigation changes", () => {
    const store = new AppTabStore(memoryStorage(), undefined, idSequence("tab-one", "tab-two"));
    store.create(location("one"));
    store.create(location("two"));

    store.replaceActive(location("three"));

    expect(store.state().tabs.map((tab) => [tab.id, tab.sessionId])).toEqual([
      ["tab-one", "one"],
      ["tab-two", "three"],
    ]);
  });

  it("persists tab order and the active tab in browser-shared storage", () => {
    const storage = memoryStorage();
    const first = new AppTabStore(storage, undefined, idSequence("tab-one", "tab-two"));
    first.create(location("one"));
    first.create(location("two"));
    first.activate("tab-one");

    expect(JSON.parse(storage.getItem(APP_TABS_STORAGE_KEY) ?? "{}")).toMatchObject({
      version: 3,
      activeTabId: "tab-one",
      tabs: [{ id: "tab-one" }, { id: "tab-two" }],
    });
    expect(new AppTabStore(storage, undefined).state()).toMatchObject({
      activeTabId: "tab-one",
      tabs: [
        { id: "tab-one", sessionId: "one" },
        { id: "tab-two", sessionId: "two" },
      ],
    });
  });

  it("migrates page-scoped v3 tabs into browser-shared storage", () => {
    const shared = memoryStorage();
    const pageScoped = memoryStorage({
      [APP_TABS_STORAGE_KEY]: JSON.stringify({ version: 3, activeTabId: "tab-one", tabs: [appTab("tab-one", location("one"))] }),
    });

    const store = new AppTabStore(shared, pageScoped);

    expect(store.state()).toMatchObject({ activeTabId: "tab-one", tabs: [{ id: "tab-one", sessionId: "one" }] });
    expect(JSON.parse(shared.getItem(APP_TABS_STORAGE_KEY) ?? "{}")).toMatchObject({ activeTabId: "tab-one" });
  });

  it("copies legacy local-storage session tabs without disrupting older windows", () => {
    const storage = memoryStorage({
      [LEGACY_SESSION_TABS_STORAGE_KEY]: JSON.stringify({ version: 2, tabs: [legacyTab("one"), legacyTab("two")] }),
    });
    const store = new AppTabStore(storage, undefined, idSequence("tab-one", "tab-two"));

    expect(store.state().tabs.map((tab) => [tab.id, tab.sessionId])).toEqual([
      ["tab-one", "one"],
      ["tab-two", "two"],
    ]);
    expect(storage.getItem(LEGACY_SESSION_TABS_STORAGE_KEY)).not.toBeNull();
  });

  it("merges browser-window mutations by reloading shared storage first", () => {
    const storage = memoryStorage();
    const first = new AppTabStore(storage, undefined, idSequence("tab-one", "tab-three"));
    const second = new AppTabStore(storage, undefined, idSequence("tab-two"));

    first.create(location("one"));
    second.create(location("two"));
    first.create(location("three"));

    expect(second.reload().tabs.map((tab) => [tab.id, tab.sessionId])).toEqual([
      ["tab-one", "one"],
      ["tab-two", "two"],
      ["tab-three", "three"],
    ]);
  });

  it("preserves in-memory tabs when shared persistence is unavailable", () => {
    const store = new AppTabStore(throwingStorage(), undefined, idSequence("tab-one", "tab-two"));

    store.create(location("one"));
    store.create(location("two"));

    expect(store.state().tabs.map((tab) => tab.sessionId)).toEqual(["one", "two"]);
  });

  it("does not overwrite tabs written by a future app version", () => {
    const futureValue = JSON.stringify({ version: 4, activeTabId: "future", tabs: [appTab("future", location("future"))] });
    const storage = memoryStorage({ [APP_TABS_STORAGE_KEY]: futureValue });
    const store = new AppTabStore(storage, undefined, idSequence("tab-one"));

    store.create(location("one"));

    expect(store.state().tabs.map((tab) => tab.sessionId)).toEqual(["one"]);
    expect(storage.getItem(APP_TABS_STORAGE_KEY)).toBe(futureValue);
    expect(store.reload().tabs.map((tab) => tab.sessionId)).toEqual(["one"]);
  });

  it("replaces the shared tab set atomically", () => {
    const store = new AppTabStore(memoryStorage(), undefined, idSequence("tab-one", "tab-blank"));
    store.create(location("one"));

    const state = store.replaceAll(blankLocation());

    expect(state).toMatchObject({ activeTabId: "tab-blank", tabs: [{ id: "tab-blank", sessionId: undefined }] });
  });

  it("selects the right neighbor, then the left neighbor, when closing active tabs", () => {
    const store = new AppTabStore(memoryStorage(), undefined, idSequence("tab-one", "tab-two", "tab-three"));
    store.create(location("one"));
    store.create(location("two"));
    store.create(location("three"));
    store.activate("tab-two");

    expect(store.close("tab-two").nextTab?.id).toBe("tab-three");
    expect(store.close("tab-three").nextTab?.id).toBe("tab-one");
    expect(store.close("tab-one").nextTab).toBeUndefined();
    expect(store.state()).toEqual({ tabs: [], activeTabId: "" });
  });

  it("rebinds every matching tab when a temporary session gets its permanent id", () => {
    const store = new AppTabStore(memoryStorage(), undefined, idSequence("tab-one", "tab-two"));
    store.create(location("pending-session"));
    store.create(location("pending-session"));

    store.replaceSession("local", "pending-session", { ...session("real-session"), name: "New session" });

    expect(store.state().tabs.map((tab) => ({ sessionId: tab.sessionId, navigationSessionId: tab.navigation.sessionId }))).toEqual([
      { sessionId: "real-session", navigationSessionId: "real-session" },
      { sessionId: "real-session", navigationSessionId: "real-session" },
    ]);
  });

  it("keeps unavailable session tabs instead of silently removing them", () => {
    const store = new AppTabStore(memoryStorage(), undefined, idSequence("tab-one", "tab-two"));
    store.create(location("one"));
    store.create(location("one"));

    store.markSessionsUnavailable("local", new Set(["one"]));
    expect(store.state().tabs.every((tab) => tab.unavailable === true)).toBe(true);

    store.reconcileWorkspaceSessions("local", "workspace", [{ ...session("one"), name: "Available again" }]);
    expect(store.state().tabs.every((tab) => tab.unavailable !== true && tab.sessionName === "Available again")).toBe(true);
  });

  it("marks only missing workspace sessions unavailable during reconciliation", () => {
    const store = new AppTabStore(memoryStorage(), undefined, idSequence("tab-one", "tab-two", "tab-blank"));
    store.create(location("one"));
    store.create(location("two"));
    store.create(blankLocation());

    store.reconcileWorkspaceSessions("local", "workspace", [{ ...session("one"), name: "Refreshed" }]);

    expect(store.state().tabs.map((tab) => ({ sessionId: tab.sessionId, name: tab.sessionName, unavailable: tab.unavailable }))).toEqual([
      { sessionId: "one", name: "Refreshed", unavailable: undefined },
      { sessionId: "two", name: "two", unavailable: true },
      { sessionId: undefined, name: undefined, unavailable: undefined },
    ]);
  });

  it("refreshes workspace metadata and marks tabs for removed workspaces unavailable", () => {
    const store = new AppTabStore(memoryStorage(), undefined, idSequence("tab-one", "tab-blank"));
    store.create(location("one"));
    store.create(blankLocation());

    store.reconcileProjectWorkspaces("local", "project", [{ id: "workspace", label: "feature", path: "/tmp/project-feature" }]);
    expect(store.state().tabs.map((tab) => ({ label: tab.workspaceLabel, path: tab.workspacePath, unavailable: tab.unavailable }))).toEqual([
      { label: "feature", path: "/tmp/project-feature", unavailable: undefined },
      { label: "feature", path: "/tmp/project-feature", unavailable: undefined },
    ]);

    store.reconcileProjectWorkspaces("local", "project", []);
    expect(store.state().tabs.every((tab) => tab.unavailable === true)).toBe(true);

    store.reconcileProjectWorkspaces("local", "project", [{ id: "workspace", label: "feature", path: "/tmp/project-feature" }]);
    expect(store.state().tabs.map((tab) => tab.unavailable)).toEqual([true, undefined]);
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
      navigation: { ...location("one").navigation, tool: "core:workspace.files", view: "core:workspace.files", surface: { selectedFilePath: "src/main.ts" } },
    });

    expect(navigationForAppTab(candidate)).toMatchObject({
      tool: "core:workspace.files",
      view: "chat",
      surface: { selectedFilePath: "src/main.ts" },
    });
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
      mainView: "core:workspace.git",
      workspaceTool: "core:workspace.git",
      selectedDiffPath: "src/main.ts",
    };

    expect(appTabLocationFromState(state)).toMatchObject({
      machineId: "remote",
      projectId: "project",
      workspaceId: "workspace",
      sessionId: "session",
      navigation: { sessionId: "session", surface: { selectedDiffPath: "src/main.ts" } },
    });
    expect(blankAppTabLocationFromState(state)).toMatchObject({
      machineId: "remote",
      projectId: "project",
      workspaceId: "workspace",
      sessionId: undefined,
      navigation: { sessionId: undefined, view: "chat" },
    });
  });
});

function appTab(id: string, candidate: AppTabLocation): AppTab {
  return { ...candidate, id };
}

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
    navigation: {
      machineId,
      projectId: "project",
      workspaceId: "workspace",
      sessionId,
      tool: "core:workspace.files",
      view: "chat",
      surface: {},
    },
  };
}

function blankLocation(): AppTabLocation {
  const candidate = location("unused");
  return { ...candidate, sessionId: undefined, sessionPath: undefined, sessionName: undefined, navigation: { ...candidate.navigation, sessionId: undefined } };
}

function legacyTab(sessionId: string) {
  return { key: `local:${sessionId}`, ...location(sessionId) };
}

function machine(id: string): Machine {
  return { id, name: id, kind: id === "local" ? "local" : "remote", createdAt: "now", updatedAt: "now" };
}

function project(id: string): Project {
  return { id, name: id, path: `/tmp/${id}`, createdAt: "now" };
}

function workspace(id: string, projectId: string): Workspace {
  return { id, projectId, path: `/tmp/${projectId}`, label: "main", isMain: true, isGitRepo: true, isGitWorktree: false, effectiveConfig: {} };
}

function session(id: string): SessionInfo {
  return { id, path: `/tmp/project/.pi/sessions/${id}`, cwd: "/tmp/project", name: id, created: "now", modified: "now", messageCount: 0, firstMessage: "" };
}

function sessionStatus(sessionId: string, isStreaming: boolean): SessionStatus {
  return {
    sessionId,
    isStreaming,
    isCompacting: false,
    isBashRunning: false,
    pendingMessageCount: 0,
    queuedMessages: [],
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
  };
}

function idSequence(...ids: string[]): () => string {
  let index = 0;
  return () => ids[index++] ?? `tab-${String(index)}`;
}

function throwingStorage(): KeyValueStorage {
  return {
    getItem: () => { throw new Error("storage unavailable"); },
    setItem: () => { throw new Error("storage unavailable"); },
    removeItem: () => { throw new Error("storage unavailable"); },
  };
}

function memoryStorage(initial: Record<string, string> = {}): KeyValueStorage {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
}
