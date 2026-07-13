import { describe, expect, it } from "vitest";
import { initialAppState, type AppState } from "./appState";
import type { Machine, Project, SessionActivity, SessionInfo, SessionStatus, Workspace } from "./api";
import type { KeyValueStorage } from "./controllers/sessionStorageMemory";
import { navigationForOpenSessionTab, OpenSessionTabStore, openSessionTabContext, openSessionTabFromState, openSessionTabLabel, openSessionTabSignal, type OpenSessionTab } from "./openSessionTabs";

describe("OpenSessionTabStore", () => {
  it("opens each machine session once and refreshes its snapshot in place", () => {
    const store = new OpenSessionTabStore(memoryStorage());

    store.open(tab("one"));
    store.open({ ...tab("two"), navigation: { ...tab("two").navigation, view: "core:workspace.git" } });
    store.open({ ...tab("one"), sessionName: "Renamed" });

    expect(store.list().map((candidate) => candidate.sessionId)).toEqual(["one", "two"]);
    expect(store.list()[0]?.sessionName).toBe("Renamed");
  });

  it("persists tabs in per-browser-tab storage and ignores malformed entries", () => {
    const storage = memoryStorage();
    const store = new OpenSessionTabStore(storage);
    store.open(tab("one"));

    expect(new OpenSessionTabStore(storage).list()).toEqual([tab("one")]);

    storage.setItem("pi-web:open-session-tabs:v1", JSON.stringify({
      version: 1,
      tabs: [tab("one"), { ...tab("bad"), navigation: { ...tab("bad").navigation, sessionId: "different" } }, null],
    }));
    expect(new OpenSessionTabStore(storage).list().map((candidate) => candidate.sessionId)).toEqual(["one"]);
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

  it("retains tabs only for machines that still exist", () => {
    const store = new OpenSessionTabStore(memoryStorage());
    store.open(tab("local-session"));
    store.open(tab("remote-session", "remote"));

    expect(store.retainMachines(new Set(["local"])).map((candidate) => candidate.sessionId)).toEqual(["local-session"]);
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

  it("restores each desktop tab surface while preserving the current responsive view", () => {
    const candidate: OpenSessionTab = { ...tab("one"), navigation: { ...tab("one").navigation, tool: "core:workspace.files", view: "core:workspace.files" } };

    expect(navigationForOpenSessionTab(candidate, "chat", true)).toMatchObject({ tool: "core:workspace.files", view: "core:workspace.files" });
    expect(navigationForOpenSessionTab(candidate, "core:workspace.git", false)).toMatchObject({ tool: "core:workspace.git", view: "core:workspace.git" });
    expect(navigationForOpenSessionTab(candidate, "chat", false)).toMatchObject({ tool: "core:workspace.files", view: "chat" });
    expect(navigationForOpenSessionTab(candidate, "navigation", false)).toMatchObject({ tool: "core:workspace.files", view: "chat" });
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

function memoryStorage(): KeyValueStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
}
