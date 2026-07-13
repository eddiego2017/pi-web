import { describe, expect, it } from "vitest";
import { initialAppState, type AppState } from "./appState";
import type { Machine, Project, SessionActivity, SessionInfo, SessionStatus, Workspace } from "./api";
import type { KeyValueStorage } from "./controllers/sessionStorageMemory";
import { navigationForOpenSessionTab, OpenSessionTabStore, openSessionTabContext, openSessionTabFromState, openSessionTabLabel, openSessionTabSignal, SESSION_TABS_STORAGE_KEY, type OpenSessionTab } from "./openSessionTabs";

const LEGACY_SESSION_TABS_STORAGE_KEY = "pi-web:open-session-tabs:v1";

describe("OpenSessionTabStore", () => {
  it("opens each machine session once and refreshes its snapshot in place", () => {
    const store = new OpenSessionTabStore(memoryStorage());

    store.open(tab("one"));
    store.open({ ...tab("two"), navigation: { ...tab("two").navigation, view: "core:workspace.git" } });
    store.open({ ...tab("one"), sessionName: "Renamed" });

    expect(store.list().map((candidate) => candidate.sessionId)).toEqual(["one", "two"]);
    expect(store.list()[0]?.sessionName).toBe("Renamed");
  });

  it("persists tabs in shared versioned storage and repairs malformed entries", () => {
    const storage = memoryStorage();
    const store = new OpenSessionTabStore(storage, undefined);
    store.open(tab("one"));

    expect(JSON.parse(storage.getItem(SESSION_TABS_STORAGE_KEY) ?? "{}")).toMatchObject({ version: 2, tabs: [tab("one")] });
    expect(new OpenSessionTabStore(storage, undefined).list()).toEqual([tab("one")]);

    storage.setItem(SESSION_TABS_STORAGE_KEY, JSON.stringify({
      version: 2,
      tabs: [tab("one"), { ...tab("bad"), navigation: { ...tab("bad").navigation, sessionId: "different" } }, tab("one"), null],
    }));
    expect(new OpenSessionTabStore(storage, undefined).list().map((candidate) => candidate.sessionId)).toEqual(["one"]);
    const repaired: unknown = JSON.parse(storage.getItem(SESSION_TABS_STORAGE_KEY) ?? "{}");
    expect(repaired).toMatchObject({ tabs: [tab("one")] });
  });

  it("migrates the current browser tab's legacy session storage only after local storage succeeds", () => {
    const storage = memoryStorage();
    const legacyStorage = memoryStorage({
      [LEGACY_SESSION_TABS_STORAGE_KEY]: JSON.stringify({ version: 1, tabs: [tab("one")] }),
    });

    expect(new OpenSessionTabStore(storage, legacyStorage).list()).toEqual([tab("one")]);
    expect(JSON.parse(storage.getItem(SESSION_TABS_STORAGE_KEY) ?? "{}")).toMatchObject({ version: 2, tabs: [tab("one")] });
    expect(legacyStorage.getItem(LEGACY_SESSION_TABS_STORAGE_KEY)).toBeNull();

    const unavailableStorage = throwingStorage();
    const retainedLegacyStorage = memoryStorage({
      [LEGACY_SESSION_TABS_STORAGE_KEY]: JSON.stringify({ version: 1, tabs: [tab("two")] }),
    });
    expect(new OpenSessionTabStore(unavailableStorage, retainedLegacyStorage).list()).toEqual([tab("two")]);
    expect(retainedLegacyStorage.getItem(LEGACY_SESSION_TABS_STORAGE_KEY)).not.toBeNull();
  });

  it("drops corrupted storage, ignores unsupported future versions, and falls back to memory", () => {
    const corrupted = memoryStorage({ [SESSION_TABS_STORAGE_KEY]: "{broken" });
    expect(new OpenSessionTabStore(corrupted, undefined).list()).toEqual([]);
    expect(corrupted.getItem(SESSION_TABS_STORAGE_KEY)).toBeNull();

    const futureValue = JSON.stringify({ version: 3, tabs: [tab("future")] });
    const future = memoryStorage({ [SESSION_TABS_STORAGE_KEY]: futureValue });
    const futureStore = new OpenSessionTabStore(future, undefined);
    futureStore.open(tab("current"));
    expect(futureStore.list()).toEqual([tab("current")]);
    expect(future.getItem(SESSION_TABS_STORAGE_KEY)).toBe(futureValue);
    expect(futureStore.reload()).toEqual([tab("current")]);

    const unavailableStore = new OpenSessionTabStore(throwingStorage(), undefined);
    unavailableStore.open(tab("memory"));
    unavailableStore.open(tab("also-memory"));
    expect(unavailableStore.list()).toEqual([tab("memory"), tab("also-memory")]);
  });

  it("reloads shared storage before mutations and when another window changes it", () => {
    const storage = memoryStorage();
    const first = new OpenSessionTabStore(storage, undefined);
    const second = new OpenSessionTabStore(storage, undefined);

    first.open(tab("one"));
    second.open(tab("two"));
    expect(first.reload().map((candidate) => candidate.sessionId)).toEqual(["one", "two"]);

    first.close("local:one");
    expect(second.reload().map((candidate) => candidate.sessionId)).toEqual(["two"]);
  });

  it("selects the right neighbor, then the left neighbor, when closing tabs", () => {
    const store = new OpenSessionTabStore(memoryStorage());
    store.open(tab("one"));
    store.open(tab("two"));
    store.open(tab("three"));

    expect(store.close("local:two").nextTab?.sessionId).toBe("three");
    expect(store.close("local:three").nextTab?.sessionId).toBe("one");
    expect(store.close("local:one").nextTab).toBeUndefined();
  });

  it("closes all tabs without affecting session data", () => {
    const storage = memoryStorage();
    const store = new OpenSessionTabStore(storage);
    store.open(tab("one"));
    store.open(tab("two"));

    expect(store.closeAll()).toEqual([]);
    expect(new OpenSessionTabStore(storage).list()).toEqual([]);
  });

  it("retains tabs only for machines and workspace sessions that still exist", () => {
    const store = new OpenSessionTabStore(memoryStorage(), undefined);
    store.open(tab("local-session"));
    store.open(tab("remote-session", "remote"));

    expect(store.retainMachines(new Set(["local"])).map((candidate) => candidate.sessionId)).toEqual(["local-session"]);

    store.open(tab("stale"));
    const refreshedSession = { ...session("local-session"), name: "Refreshed" };
    expect(store.reconcileWorkspaceSessions("local", "workspace", [refreshedSession]).map((candidate) => candidate.sessionId)).toEqual(["local-session"]);
    expect(store.list()[0]?.sessionName).toBe("Refreshed");

    store.open(tab("project-session"));
    expect(store.removeProject("local", "project")).toEqual([]);
  });
});

describe("open session tab presentation", () => {
  it("prefers the session name, then first message, then id for labels", () => {
    expect(openSessionTabLabel({ sessionName: " Named ", firstMessage: "Prompt", sessionId: "abcdefghij" })).toBe("Named");
    expect(openSessionTabLabel({ firstMessage: "Prompt", sessionId: "abcdefghij" })).toBe("Prompt");
    expect(openSessionTabLabel({ firstMessage: "", sessionId: "abcdefghij" })).toBe("abcdefgh");
  });

  it("adds machine context only when needed", () => {
    const candidate = tab("one", "remote");
    expect(openSessionTabContext(candidate, false)).toBe("project · main");
    expect(openSessionTabContext(candidate, true)).toBe("Remote · project · main");
  });

  it("prioritizes sending and error signals over active status", () => {
    const status = sessionStatus("one", true);
    const error: SessionActivity = { sessionId: "one", phase: "error", label: "Failed", at: "now" };
    expect(openSessionTabSignal(status, error, true)).toBe("sending");
    expect(openSessionTabSignal(status, error, false)).toBe("error");
    expect(openSessionTabSignal(status, undefined, false)).toBe("active");
    expect(openSessionTabSignal(sessionStatus("one", false), undefined, false)).toBeUndefined();
  });

  it("always opens a switched session in chat while retaining its workspace surface", () => {
    const candidate: OpenSessionTab = { ...tab("one"), navigation: { ...tab("one").navigation, tool: "core:workspace.files", view: "core:workspace.files", surface: { selectedFilePath: "src/main.ts" } } };

    expect(navigationForOpenSessionTab(candidate)).toMatchObject({
      tool: "core:workspace.files",
      view: "chat",
      surface: { selectedFilePath: "src/main.ts" },
    });
  });
});

describe("openSessionTabFromState", () => {
  it("captures the selected session and its current workspace surface", () => {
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

    expect(openSessionTabFromState(state)).toMatchObject({
      key: "remote:session",
      machineId: "remote",
      projectId: "project",
      workspaceId: "workspace",
      sessionId: "session",
      navigation: {
        machineId: "remote",
        projectId: "project",
        workspaceId: "workspace",
        sessionId: "session",
        view: "core:workspace.git",
        tool: "core:workspace.git",
        surface: { selectedDiffPath: "src/main.ts" },
      },
    });
  });

  it("does not create a tab without a complete selected context", () => {
    expect(openSessionTabFromState({ ...initialAppState(), selectedSession: session("session") })).toBeUndefined();
  });
});

function tab(sessionId: string, machineId = "local"): OpenSessionTab {
  return {
    key: `${machineId}:${sessionId}`,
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

function machine(id: string): Machine {
  return { id, name: id, kind: id === "local" ? "local" : "remote", createdAt: "now", updatedAt: "now" };
}

function project(id: string): Project {
  return { id, name: id, path: `/tmp/${id}`, createdAt: "now" };
}

function workspace(id: string, projectId: string): Workspace {
  return { id, projectId, path: `/tmp/${projectId}`, label: "main", isMain: true, isGitRepo: true, isGitWorktree: false };
}

function session(id: string): SessionInfo {
  return { id, path: `/tmp/project/.pi/sessions/${id}`, cwd: "/tmp/project", name: "Session", created: "now", modified: "now", messageCount: 0, firstMessage: "" };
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

function memoryStorage(initial: Record<string, string> = {}): KeyValueStorage {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
}

function throwingStorage(): KeyValueStorage {
  return {
    getItem: () => { throw new DOMException("Storage unavailable", "SecurityError"); },
    setItem: () => { throw new DOMException("Storage unavailable", "SecurityError"); },
    removeItem: () => { throw new DOMException("Storage unavailable", "SecurityError"); },
  };
}
