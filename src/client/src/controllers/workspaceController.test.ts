import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppState } from "../appState";
import { initialAppState } from "../appState";
import type { Machine, Project, SessionInfo, Workspace } from "../api";
import type { SessionController } from "./sessionController";
import { WorkspaceController } from "./workspaceController";

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(reason: unknown): void } {
  let resolvePromise: ((value: T) => void) | undefined;
  let rejectPromise: ((reason: unknown) => void) | undefined;
  const promise = new Promise<T>((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject; });
  if (resolvePromise === undefined || rejectPromise === undefined) throw new Error("Deferred promise was not initialized");
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function machine(id: string): Machine {
  return { id, name: id, kind: id === "local" ? "local" : "remote", createdAt: "now", updatedAt: "now" };
}

function project(id: string, path: string): Project {
  return { id, name: id, path, createdAt: "now" };
}

function workspace(projectId: string, path: string, options: Partial<Workspace> = {}): Workspace {
  return {
    id: path,
    projectId,
    path,
    label: path,
    isMain: false,
    effectiveConfig: {},
    ...options,
  };
}

function session(cwd: string, id = "s1"): SessionInfo {
  return { id, cwd, path: `${cwd}/.sessions/${id}`, created: "now", modified: "now", messageCount: 1, firstMessage: "hello" };
}

function requireWorkspaceProvider(workspace: Workspace): NonNullable<Workspace["provider"]> {
  if (workspace.provider === undefined) throw new Error("Expected workspace provider");
  return workspace.provider;
}

type LoadWorkspaces = (projectId: string, machineId?: string) => Promise<Workspace[]>;

interface Harness {
  controller: WorkspaceController;
  state: () => AppState;
  clearActiveSession: ReturnType<typeof vi.fn>;
  selectSession: ReturnType<typeof vi.fn>;
  updateUrl: ReturnType<typeof vi.fn>;
  backgroundErrors: { message: string; error: unknown }[];
  projectWorkspacesLoaded: { machineId: string; projectId: string; workspaces: readonly Workspace[] }[];
  workspaceSessionsLoaded: { machineId: string; workspaceId: string; sessions: readonly SessionInfo[] }[];
  setState: (patch: Partial<AppState>) => void;
}

function harness(
  initial: Partial<AppState>,
  loadWorkspaces: LoadWorkspaces,
  loadSessionsOrOptions: ((path: string, machineId?: string) => Promise<SessionInfo[]>) | { topologyRefreshDebounceMs?: number } = () => Promise.resolve([]),
  options: { topologyRefreshDebounceMs?: number } = {},
): Harness {
  const loadSessions = typeof loadSessionsOrOptions === "function" ? loadSessionsOrOptions : () => Promise.resolve<SessionInfo[]>([]);
  const resolvedOptions = typeof loadSessionsOrOptions === "function" ? options : loadSessionsOrOptions;
  let state: AppState = { ...initialAppState(), ...initial };
  const setState = (patch: Partial<AppState>) => { state = { ...state, ...patch }; };
  const clearActiveSession = vi.fn(() => { setState({ selectedSession: undefined }); });
  const selectSession = vi.fn((selected: SessionInfo) => {
    setState({ selectedSession: selected });
    return Promise.resolve();
  });
  const sessions: Pick<SessionController, "clearActiveSession" | "preferredSession" | "selectSession"> = {
    clearActiveSession,
    preferredSession: vi.fn((_cwd: string, listed: SessionInfo[], targetId: string | undefined) => listed.find((candidate) => candidate.id === targetId) ?? listed[0]),
    selectSession,
  };
  const updateUrl = vi.fn();
  const backgroundErrors: { message: string; error: unknown }[] = [];
  const projectWorkspacesLoaded: { machineId: string; projectId: string; workspaces: readonly Workspace[] }[] = [];
  const workspaceSessionsLoaded: { machineId: string; workspaceId: string; sessions: readonly SessionInfo[] }[] = [];
  const controller = new WorkspaceController(
    () => state,
    setState,
    updateUrl,
    sessions,
    undefined,
    {
      api: { workspaces: loadWorkspaces, sessions: loadSessions },
      onBackgroundError: (message, error) => { backgroundErrors.push({ message, error }); },
      topologyRefreshDebounceMs: resolvedOptions.topologyRefreshDebounceMs ?? 0,
      onProjectWorkspacesLoaded: (machineId, projectId, workspaces) => { projectWorkspacesLoaded.push({ machineId, projectId, workspaces }); },
      onWorkspaceSessionsLoaded: (machineId, workspaceId, sessions) => { workspaceSessionsLoaded.push({ machineId, workspaceId, sessions }); },
    },
  );
  return { controller, state: () => state, clearActiveSession, selectSession, updateUrl, backgroundErrors, projectWorkspacesLoaded, workspaceSessionsLoaded, setState };
}

function navigationHarness(initial: Partial<AppState>, loadSessions: (cwd: string, machineId?: string) => Promise<SessionInfo[]>) {
  let state: AppState = { ...initialAppState(), ...initial };
  const setState = (patch: Partial<AppState>) => { state = { ...state, ...patch }; };
  const selectSession = vi.fn((selected: SessionInfo) => {
    setState({ selectedSession: selected });
    return Promise.resolve();
  });
  const loadWorkspaces = vi.fn<(projectId: string, machineId?: string) => Promise<Workspace[]>>().mockResolvedValue([]);
  const workspaceSessionsLoaded: { machineId: string; workspaceId: string; sessions: readonly SessionInfo[] }[] = [];
  const controller = new WorkspaceController(
    () => state,
    setState,
    vi.fn(),
    {
      clearActiveSession: vi.fn(() => { setState({ selectedSession: undefined }); }),
      preferredSession: vi.fn((_cwd: string, sessions: SessionInfo[], targetId: string | undefined) => sessions.find((candidate) => candidate.id === targetId) ?? sessions[0]),
      selectSession,
    },
    undefined,
    {
      api: { workspaces: loadWorkspaces, sessions: loadSessions },
      onWorkspaceSessionsLoaded: (machineId, workspaceId, sessions) => { workspaceSessionsLoaded.push({ machineId, workspaceId, sessions }); },
    },
  );
  return { controller, state: () => state, setState, selectSession, loadWorkspaces, workspaceSessionsLoaded };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("WorkspaceController session-list snapshots", () => {
  it("restores a cross-project tab immediately from bounded workspace caches while revalidating", async () => {
    const firstProject = project("p1", "/repo");
    const secondProject = project("p2", "/other");
    const firstWorkspace = workspace(firstProject.id, firstProject.path, { isMain: true });
    const secondWorkspace = workspace(secondProject.id, secondProject.path, { isMain: true });
    const firstSession = session(firstWorkspace.path, "s1");
    const secondSession = session(secondWorkspace.path, "s2");
    const revalidation = deferred<SessionInfo[]>();
    const loadSessions = vi.fn((cwd: string) => {
      if (cwd === firstWorkspace.path && loadSessions.mock.calls.length === 1) return Promise.resolve([firstSession]);
      if (cwd === secondWorkspace.path) return Promise.resolve([secondSession]);
      return revalidation.promise;
    });
    const test = navigationHarness({
      selectedProject: firstProject,
      workspacesByProjectId: {
        [firstProject.id]: [firstWorkspace],
        [secondProject.id]: [secondWorkspace],
      },
    }, loadSessions);

    await test.controller.selectWorkspace(firstWorkspace, { sessionId: firstSession.id, sessionSpecified: true });
    test.setState({ selectedProject: secondProject });
    await test.controller.selectWorkspace(secondWorkspace, { sessionId: secondSession.id, sessionSpecified: true });

    const selectionsBeforeRestore = test.selectSession.mock.calls.length;
    const restoring = test.controller.selectProject(firstProject, {
      workspaceId: firstWorkspace.id,
      sessionId: firstSession.id,
      sessionSpecified: true,
    });

    expect(test.state().selectedWorkspace).toBe(firstWorkspace);
    expect(test.state().sessions).toEqual([firstSession]);
    expect(test.selectSession).toHaveBeenCalledTimes(selectionsBeforeRestore + 1);
    expect(test.selectSession).toHaveBeenLastCalledWith(firstSession, { updateUrl: undefined });
    expect(test.loadWorkspaces).not.toHaveBeenCalled();

    const refreshed = { ...firstSession, name: "Fresh name" };
    revalidation.resolve([refreshed]);
    await restoring;

    expect(test.state().sessions).toEqual([refreshed]);
    expect(test.selectSession).toHaveBeenCalledTimes(selectionsBeforeRestore + 1);
  });

  it("caches a superseded session list without updating the active workspace", async () => {
    const repo = project("p1", "/repo");
    const firstWorkspace = workspace(repo.id, "/repo-first");
    const secondWorkspace = workspace(repo.id, "/repo-second");
    const firstSession = session(firstWorkspace.path, "s1");
    const secondSession = session(secondWorkspace.path, "s2");
    const firstLoad = deferred<SessionInfo[]>();
    const secondLoad = deferred<SessionInfo[]>();
    const firstRevalidation = deferred<SessionInfo[]>();
    let firstWorkspaceLoads = 0;
    const loadSessions = vi.fn((cwd: string) => {
      if (cwd === firstWorkspace.path) {
        firstWorkspaceLoads += 1;
        return firstWorkspaceLoads === 1 ? firstLoad.promise : firstRevalidation.promise;
      }
      return secondLoad.promise;
    });
    const test = navigationHarness({ selectedProject: repo }, loadSessions);

    const selectingFirst = test.controller.selectWorkspace(firstWorkspace);
    const selectingSecond = test.controller.selectWorkspace(secondWorkspace);
    firstLoad.resolve([firstSession]);
    await selectingFirst;

    expect(test.state().selectedWorkspace).toBe(secondWorkspace);
    expect(test.state().sessions).toEqual([]);
    expect(test.state().selectedSession).toBeUndefined();
    expect(test.workspaceSessionsLoaded).toEqual([]);

    const selectionsBeforeRevisit = test.selectSession.mock.calls.length;
    const revisitingFirst = test.controller.selectWorkspace(firstWorkspace, {
      sessionId: firstSession.id,
      sessionSpecified: true,
    });

    expect(test.state().sessions).toEqual([firstSession]);
    expect(test.selectSession).toHaveBeenCalledTimes(selectionsBeforeRevisit + 1);
    expect(test.selectSession).toHaveBeenLastCalledWith(firstSession, { updateUrl: undefined });

    firstRevalidation.resolve([firstSession]);
    await revisitingFirst;
    secondLoad.resolve([secondSession]);
    await selectingSecond;

    expect(loadSessions).toHaveBeenCalledTimes(3);
    expect(test.state().selectedWorkspace).toBe(firstWorkspace);
    expect(test.state().sessions).toEqual([firstSession]);
  });

  it("coalesces same-workspace requests while only the latest selection may reconcile", async () => {
    const repo = project("p1", "/repo");
    const selectedWorkspace = workspace(repo.id, repo.path, { isMain: true });
    const listedSessions = deferred<SessionInfo[]>();
    const firstSession = session(selectedWorkspace.path, "s1");
    const secondSession = session(selectedWorkspace.path, "s2");
    const loadSessions = vi.fn(() => listedSessions.promise);
    const test = navigationHarness({ selectedProject: repo }, loadSessions);

    const firstSelection = test.controller.selectWorkspace(selectedWorkspace, {
      sessionId: firstSession.id,
      sessionSpecified: true,
    });
    const secondSelection = test.controller.selectWorkspace(selectedWorkspace, {
      sessionId: secondSession.id,
      sessionSpecified: true,
    });

    listedSessions.resolve([firstSession, secondSession]);
    await Promise.all([firstSelection, secondSelection]);

    expect(loadSessions).toHaveBeenCalledTimes(1);
    expect(test.state().sessions).toEqual([firstSession, secondSession]);
    expect(test.state().selectedSession).toEqual(secondSession);
    expect(test.selectSession).toHaveBeenCalledTimes(1);
    expect(test.workspaceSessionsLoaded).toEqual([{ machineId: "local", workspaceId: selectedWorkspace.id, sessions: [firstSession, secondSession] }]);
  });

  it("keeps an explicitly blank tab blank while cached and fresh session lists load", async () => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const other = workspace(repo.id, "/other");
    const listed = session(main.path);
    const revalidation = deferred<SessionInfo[]>();
    let mainLoads = 0;
    const test = navigationHarness({ selectedProject: repo }, (cwd) => {
      if (cwd === main.path && ++mainLoads === 1) return Promise.resolve([listed]);
      if (cwd === other.path) return Promise.resolve([]);
      return revalidation.promise;
    });

    await test.controller.selectWorkspace(main);
    await test.controller.selectWorkspace(other);
    const selectionsBeforeBlankRestore = test.selectSession.mock.calls.length;
    const restoringBlank = test.controller.selectWorkspace(main, { sessionSpecified: true, updateUrl: false });

    expect(test.state().sessions).toEqual([listed]);
    expect(test.state().selectedSession).toBeUndefined();
    expect(test.selectSession).toHaveBeenCalledTimes(selectionsBeforeBlankRestore);

    revalidation.resolve([listed]);
    await restoringBlank;
    expect(test.state().selectedSession).toBeUndefined();
    expect(test.selectSession).toHaveBeenCalledTimes(selectionsBeforeBlankRestore);
  });

  it("evicts the least recently used workspace session snapshot after 100 entries", async () => {
    const repo = project("p1", "/repo");
    const workspaces = Array.from({ length: 101 }, (_, index) => workspace(repo.id, `/repo-${String(index)}`));
    const initialSessions = new Map(workspaces.map((candidate, index) => [candidate.path, session(candidate.path, `s${String(index)}`)]));
    const firstWorkspace = workspaces[0];
    if (firstWorkspace === undefined) throw new Error("Expected at least one workspace");
    const firstSession = initialSessions.get(firstWorkspace.path);
    if (firstSession === undefined) throw new Error("Expected the first workspace session");
    const evictedReload = deferred<SessionInfo[]>();
    let reloadEvicted = false;
    const loadSessions = vi.fn((cwd: string) => {
      if (reloadEvicted && cwd === firstWorkspace.path) return evictedReload.promise;
      const listedSession = initialSessions.get(cwd);
      if (listedSession === undefined) throw new Error(`No session for ${cwd}`);
      return Promise.resolve([listedSession]);
    });
    const test = navigationHarness({ selectedProject: repo }, loadSessions);

    for (const candidate of workspaces) await test.controller.selectWorkspace(candidate);
    reloadEvicted = true;
    const selectionsBeforeRevisit = test.selectSession.mock.calls.length;
    const revisiting = test.controller.selectWorkspace(firstWorkspace);

    expect(test.state().sessions).toEqual([]);
    expect(test.selectSession).toHaveBeenCalledTimes(selectionsBeforeRevisit);

    evictedReload.resolve([firstSession]);
    await revisiting;
  });
});

describe("WorkspaceController selection recovery", () => {
  it("restores a cached workspace session list immediately while revalidating it", async () => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const other = workspace(repo.id, "/repo-other");
    const cachedSession = session(main.path);
    const otherSession = session(other.path, "s2");
    let mainLoads = 0;
    const revalidation = deferred<SessionInfo[]>();
    const loadSessions = vi.fn((cwd: string) => {
      if (cwd === main.path && ++mainLoads === 1) return Promise.resolve([cachedSession]);
      if (cwd === other.path) return Promise.resolve([otherSession]);
      return revalidation.promise;
    });
    const test = harness({ selectedMachine: machine("local"), selectedProject: repo, projects: [repo] }, () => Promise.resolve([main, other]), loadSessions);

    await test.controller.selectWorkspace(main);
    await test.controller.selectWorkspace(other);
    const revisiting = test.controller.selectWorkspace(main, { sessionId: cachedSession.id, updateUrl: false });

    expect(test.state().sessions).toEqual([cachedSession]);
    expect(test.state().selectedSession?.id).toBe(cachedSession.id);
    revalidation.resolve([{ ...cachedSession, name: "Fresh name" }]);
    await revisiting;
    expect(test.state().sessions[0]?.name).toBe("Fresh name");
  });

  it("caches a session list that resolves after its selection was superseded", async () => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const other = workspace(repo.id, "/other");
    const first = deferred<SessionInfo[]>();
    const cachedSession = session(main.path);
    const loadSessions = vi.fn((cwd: string) => cwd === main.path ? first.promise : Promise.resolve([]));
    const test = harness({ selectedMachine: machine("local"), selectedProject: repo, projects: [repo] }, () => Promise.resolve([main, other]), loadSessions);

    const selectingMain = test.controller.selectWorkspace(main);
    await test.controller.selectWorkspace(other);
    first.resolve([cachedSession]);
    await selectingMain;
    const revisiting = test.controller.selectWorkspace(main, { sessionId: cachedSession.id, updateUrl: false });

    expect(loadSessions).toHaveBeenCalledTimes(3);
    expect(loadSessions.mock.calls.filter(([cwd]) => cwd === main.path)).toHaveLength(2);
    expect(test.state().sessions).toEqual([cachedSession]);
    expect(test.state().selectedSession?.id).toBe(cachedSession.id);
    await revisiting;
  });

  it("coalesces an in-flight A → B → A session list and applies only the latest selection", async () => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const other = workspace(repo.id, "/other");
    const mainRequest = deferred<SessionInfo[]>();
    const otherRequest = deferred<SessionInfo[]>();
    const mainSession = session(main.path);
    const otherSession = session(other.path, "s2");
    const loadSessions = vi.fn((cwd: string) => cwd === main.path ? mainRequest.promise : otherRequest.promise);
    const test = harness({ selectedMachine: machine("local"), selectedProject: repo, projects: [repo] }, () => Promise.resolve([main, other]), loadSessions);

    const firstMain = test.controller.selectWorkspace(main);
    const selectingOther = test.controller.selectWorkspace(other);
    const latestMain = test.controller.selectWorkspace(main);

    expect(loadSessions).toHaveBeenCalledTimes(2);
    mainRequest.resolve([mainSession]);
    await Promise.all([firstMain, latestMain]);
    expect(test.state().selectedWorkspace).toBe(main);
    expect(test.state().sessions).toEqual([mainSession]);
    expect(test.selectSession).toHaveBeenCalledTimes(1);

    otherRequest.resolve([otherSession]);
    await selectingOther;
    expect(test.state().selectedWorkspace).toBe(main);
    expect(test.state().sessions).toEqual([mainSession]);
  });

  it("removes a cached selection when revalidation no longer lists it", async () => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const other = workspace(repo.id, "/other");
    const cachedSession = session(main.path);
    const revalidation = deferred<SessionInfo[]>();
    let mainLoads = 0;
    const loadSessions = vi.fn((cwd: string) => {
      if (cwd === main.path && ++mainLoads === 1) return Promise.resolve([cachedSession]);
      if (cwd === other.path) return Promise.resolve([]);
      return revalidation.promise;
    });
    const test = harness({ selectedMachine: machine("local"), selectedProject: repo, projects: [repo] }, () => Promise.resolve([main, other]), loadSessions);

    await test.controller.selectWorkspace(main);
    await test.controller.selectWorkspace(other);
    const revisiting = test.controller.selectWorkspace(main, { sessionId: cachedSession.id, updateUrl: false });
    const clearsBeforeFreshList = test.clearActiveSession.mock.calls.length;
    revalidation.resolve([]);
    await revisiting;

    expect(test.state().sessions).toEqual([]);
    expect(test.state().selectedSession).toBeUndefined();
    expect(test.clearActiveSession.mock.calls.length).toBe(clearsBeforeFreshList + 1);
  });

  it("uses cached project workspaces to restore a routed selection without another workspace request", async () => {
    const repo = project("p1", "/repo");
    const otherRepo = project("p2", "/other");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const cachedSession = session(main.path);
    const loadWorkspaces = vi.fn().mockResolvedValue([main]);
    const sessionsRequest = deferred<SessionInfo[]>();
    const test = harness({
      selectedMachine: machine("local"),
      selectedProject: otherRepo,
      projects: [repo, otherRepo],
      workspacesByProjectId: { [repo.id]: [main] },
    }, loadWorkspaces, () => sessionsRequest.promise);

    const selecting = test.controller.selectProject(repo, { workspaceId: main.id, sessionId: cachedSession.id, updateUrl: false });

    expect(test.state().selectedWorkspace).toBe(main);
    expect(test.state().isLoadingWorkspaces).toBe(false);
    expect(loadWorkspaces).not.toHaveBeenCalled();
    sessionsRequest.resolve([cachedSession]);
    await selecting;
    expect(test.state().selectedSession?.id).toBe(cachedSession.id);
  });

  it("caches a superseded session list and clears a failed request for retry", async () => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const other = workspace(repo.id, "/other");
    const first = deferred<SessionInfo[]>();
    const retry = vi.fn<() => Promise<SessionInfo[]>>().mockResolvedValue([session(main.path)]);
    let mainLoads = 0;
    const loadSessions = vi.fn((cwd: string) => {
      if (cwd === other.path) return Promise.resolve([]);
      mainLoads += 1;
      return mainLoads === 1 ? first.promise : retry();
    });
    const test = harness({ selectedMachine: machine("local"), selectedProject: repo, projects: [repo] }, () => Promise.resolve([main, other]), loadSessions);

    const selectingMain = test.controller.selectWorkspace(main);
    await test.controller.selectWorkspace(other);
    first.reject(new Error("Request timed out after 30 seconds"));
    await selectingMain;
    await test.controller.selectWorkspace(main);

    expect(retry).toHaveBeenCalledTimes(1);
    expect(test.state().sessions).toEqual([session(main.path)]);
  });

  it("refreshes the selected session list without clearing the active session", async () => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const selected = session(main.path);
    const refreshed = { ...selected, name: "Fresh name" };
    const test = harness({
      selectedMachine: machine("local"),
      selectedProject: repo,
      selectedWorkspace: main,
      projects: [repo],
      sessions: [selected],
      selectedSession: selected,
    }, () => Promise.resolve([main]), () => Promise.resolve([refreshed]));

    await test.controller.refreshSelectedWorkspaceSessions();

    expect(test.state().sessions).toEqual([refreshed]);
    expect(test.state().selectedSession).toEqual(refreshed);
    expect(test.clearActiveSession).not.toHaveBeenCalled();
    expect(test.selectSession).not.toHaveBeenCalled();
  });
});

describe("WorkspaceController.refreshSelectedProjectTopology", () => {
  it("surfaces a worktree created outside PI WEB in both the selected list and the per-project cache", async () => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const created = workspace(repo.id, "/repo-feature");
    const loadWorkspaces = vi.fn().mockResolvedValue([main, created]);
    const test = harness(
      {
        selectedMachine: machine("local"),
        projects: [repo],
        selectedProject: repo,
        selectedWorkspace: main,
        workspaces: [main],
        workspacesByProjectId: { [repo.id]: [main] },
      },
      loadWorkspaces,
    );

    await test.controller.refreshSelectedProjectTopology();

    expect(loadWorkspaces).toHaveBeenCalledWith(repo.id, "local");
    expect(test.state().workspaces).toEqual([main, created]);
    expect(test.state().workspacesByProjectId[repo.id]).toEqual([main, created]);
  });

  it("preserves the selection and workspace-scoped state when the selected workspace still exists", async () => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const selected = workspace(repo.id, "/repo-feature");
    const loadWorkspaces = vi.fn().mockResolvedValue([main, selected, workspace(repo.id, "/repo-other")]);
    const test = harness(
      {
        selectedMachine: machine("local"),
        projects: [repo],
        selectedProject: repo,
        selectedWorkspace: selected,
        workspaces: [main, selected],
        workspacesByProjectId: { [repo.id]: [main, selected] },
        selectedSession: session(selected.path),
        sessions: [session(selected.path)],
        selectedFilePath: "src/index.ts",
        expandedDirs: { src: [] },
        selectedTerminalId: "t1",
      },
      loadWorkspaces,
    );
    const before = test.state();

    await test.controller.refreshSelectedProjectTopology();

    const after = test.state();
    expect(after.selectedWorkspace).toBe(selected);
    expect(after.selectedSession).toBe(before.selectedSession);
    expect(after.sessions).toBe(before.sessions);
    expect(after.selectedFilePath).toBe("src/index.ts");
    expect(after.expandedDirs).toBe(before.expandedDirs);
    expect(after.selectedTerminalId).toBe("t1");
    expect(test.clearActiveSession).not.toHaveBeenCalled();
    expect(test.updateUrl).not.toHaveBeenCalled();
  });

  it("leaves the selection alone when the selected workspace disappeared", async () => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const removed = workspace(repo.id, "/repo-gone");
    const loadWorkspaces = vi.fn().mockResolvedValue([main]);
    const test = harness(
      {
        selectedMachine: machine("local"),
        projects: [repo],
        selectedProject: repo,
        selectedWorkspace: removed,
        workspaces: [main, removed],
        workspacesByProjectId: { [repo.id]: [main, removed] },
      },
      loadWorkspaces,
    );

    await test.controller.refreshSelectedProjectTopology();

    expect(test.state().selectedWorkspace).toBe(removed);
    expect(test.state().workspaces).toEqual([main]);
    expect(test.clearActiveSession).not.toHaveBeenCalled();
  });

  it("discards a response for a project the user has since left", async () => {
    const repo = project("p1", "/repo");
    const other = project("p2", "/other");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const created = workspace(repo.id, "/repo-feature");
    let resolveWorkspaces: ((workspaces: Workspace[]) => void) | undefined;
    const loadWorkspaces = vi.fn().mockReturnValue(new Promise<Workspace[]>((resolve) => { resolveWorkspaces = resolve; }));
    const test = harness(
      {
        selectedMachine: machine("local"),
        projects: [repo, other],
        selectedProject: repo,
        selectedWorkspace: main,
        workspaces: [main],
        workspacesByProjectId: { [repo.id]: [main] },
      },
      loadWorkspaces,
    );

    const pending = test.controller.refreshSelectedProjectTopology();
    test.setState({ selectedProject: other, selectedWorkspace: undefined, workspaces: [] });
    resolveWorkspaces?.([main, created]);
    await pending;

    expect(test.state().workspaces).toEqual([]);
    expect(test.state().workspacesByProjectId[repo.id]).toEqual([main]);
  });

  it("discards a response after the selected machine changed", async () => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    let resolveWorkspaces: ((workspaces: Workspace[]) => void) | undefined;
    const loadWorkspaces = vi.fn().mockReturnValue(new Promise<Workspace[]>((resolve) => { resolveWorkspaces = resolve; }));
    const test = harness(
      {
        selectedMachine: machine("local"),
        projects: [repo],
        selectedProject: repo,
        selectedWorkspace: main,
        workspaces: [main],
        workspacesByProjectId: { [repo.id]: [main] },
      },
      loadWorkspaces,
    );

    const pending = test.controller.refreshSelectedProjectTopology();
    test.setState({ selectedMachine: machine("remote") });
    resolveWorkspaces?.([main, workspace(repo.id, "/repo-feature")]);
    await pending;

    expect(test.state().workspaces).toEqual([main]);
    expect(test.state().workspacesByProjectId[repo.id]).toEqual([main]);
  });

  it("reports a failed refresh to the background error sink without painting an error banner", async () => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const failure = new Error("git worktree list failed");
    const loadWorkspaces = vi.fn().mockRejectedValue(failure);
    const test = harness(
      {
        selectedMachine: machine("local"),
        projects: [repo],
        selectedProject: repo,
        selectedWorkspace: main,
        workspaces: [main],
        workspacesByProjectId: { [repo.id]: [main] },
      },
      loadWorkspaces,
    );

    await test.controller.refreshSelectedProjectTopology();

    expect(test.state().error).toBe("");
    expect(test.state().workspaces).toEqual([main]);
    expect(test.backgroundErrors).toEqual([{ message: `Failed to refresh workspaces for project ${repo.id} on local`, error: failure }]);
  });

  it("re-points the selected workspace at refreshed metadata when its branch changed outside PI WEB", async () => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const selected = { ...workspace(repo.id, "/repo-feature"), label: "feature-a", branch: "feature-a" };
    const switched = { ...selected, label: "feature-b", branch: "feature-b" };
    const loadWorkspaces = vi.fn().mockResolvedValue([main, switched]);
    const test = harness(
      {
        selectedMachine: machine("local"),
        projects: [repo],
        selectedProject: repo,
        selectedWorkspace: selected,
        workspaces: [main, selected],
        workspacesByProjectId: { [repo.id]: [main, selected] },
        selectedSession: session(selected.path),
      },
      loadWorkspaces,
    );

    await test.controller.refreshSelectedProjectTopology();

    // Same workspace (same id/path), so the session must survive; only the stale label moves.
    expect(test.state().selectedWorkspace).toEqual(switched);
    expect(test.state().selectedWorkspace?.id).toBe(selected.id);
    expect(test.state().selectedSession).toBeDefined();
    expect(test.clearActiveSession).not.toHaveBeenCalled();
  });

  it.each([
    {
      field: "provider id",
      refresh: (selected: Workspace): Workspace => ({
        ...selected,
        provider: { ...requireWorkspaceProvider(selected), pluginId: "replacement" },
      }),
    },
    {
      field: "provider request capability",
      refresh: (selected: Workspace): Workspace => ({
        ...selected,
        provider: {
          ...requireWorkspaceProvider(selected),
          capabilities: { ...requireWorkspaceProvider(selected).capabilities, request: true },
        },
      }),
    },
    {
      field: "provider remove capability",
      refresh: (selected: Workspace): Workspace => ({
        ...selected,
        provider: {
          ...requireWorkspaceProvider(selected),
          capabilities: { ...requireWorkspaceProvider(selected).capabilities, remove: true },
        },
      }),
    },
    {
      field: "provider public metadata",
      refresh: (selected: Workspace): Workspace => ({
        ...selected,
        provider: {
          ...requireWorkspaceProvider(selected),
          metadata: { nested: { marker: "current" }, list: [1, true] },
        },
      }),
    },
    {
      field: "effective config",
      refresh: (selected: Workspace): Workspace => ({
        ...selected,
        effectiveConfig: { uploads: { defaultFolder: "current-uploads" } },
      }),
    },
  ])("refreshes changed $field without resetting the selected session", async ({ refresh }) => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const selected = workspace(repo.id, "/repo-feature", {
      provider: {
        pluginId: "owner",
        capabilities: { request: false, remove: false },
        metadata: { nested: { marker: "old" }, list: [1, true] },
      },
      effectiveConfig: { uploads: { defaultFolder: "old-uploads" } },
    });
    const refreshed = refresh(selected);
    const test = harness(
      {
        selectedMachine: machine("local"),
        projects: [repo],
        selectedProject: repo,
        selectedWorkspace: selected,
        workspaces: [main, selected],
        workspacesByProjectId: { [repo.id]: [main, selected] },
        selectedSession: session(selected.path),
      },
      vi.fn().mockResolvedValue([main, refreshed]),
    );

    await test.controller.refreshSelectedProjectTopology();

    expect(test.state().selectedWorkspace).toBe(refreshed);
    expect(test.state().selectedSession).toBeDefined();
    expect(test.clearActiveSession).not.toHaveBeenCalled();
  });

  it("refreshes a changed removal precondition without resetting the selected session", async () => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const selected = workspace(repo.id, "/repo-feature", {
      removal: { actionLabel: "Disconnect", confirmation: "Disconnect old view?", precondition: "old-removal" },
    });
    const refreshed = {
      ...selected,
      removal: { actionLabel: "Disconnect", confirmation: "Disconnect old view?", precondition: "current-removal" },
    };
    const test = harness(
      {
        selectedMachine: machine("local"),
        projects: [repo],
        selectedProject: repo,
        selectedWorkspace: selected,
        workspaces: [main, selected],
        workspacesByProjectId: { [repo.id]: [main, selected] },
        selectedSession: session(selected.path),
      },
      vi.fn().mockResolvedValue([main, refreshed]),
    );

    await test.controller.refreshSelectedProjectTopology();

    expect(test.state().selectedWorkspace).toEqual(refreshed);
    expect(test.state().selectedSession).toBeDefined();
    expect(test.clearActiveSession).not.toHaveBeenCalled();
  });

  it("leaves the selected workspace object untouched when the refresh returns an identical snapshot", async () => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const selected = workspace(repo.id, "/repo-feature", {
      provider: {
        pluginId: "owner",
        capabilities: { request: true, remove: true },
        metadata: { nested: [1, { ready: true }] },
      },
      removal: { actionLabel: "Disconnect", confirmation: "Disconnect?", precondition: "v1.current" },
      effectiveConfig: { uploads: { defaultFolder: "uploads" } },
    });
    // Fresh, deeply equal objects, exactly what a real HTTP response produces every resume.
    const equalSelected = workspace(repo.id, "/repo-feature", {
      provider: {
        pluginId: "owner",
        capabilities: { request: true, remove: true },
        metadata: { nested: [1, { ready: true }] },
      },
      removal: { actionLabel: "Disconnect", confirmation: "Disconnect?", precondition: "v1.current" },
      effectiveConfig: { uploads: { defaultFolder: "uploads" } },
    });
    const loadWorkspaces = vi.fn().mockResolvedValue([{ ...main }, equalSelected]);
    const test = harness(
      {
        selectedMachine: machine("local"),
        projects: [repo],
        selectedProject: repo,
        selectedWorkspace: selected,
        workspaces: [main, selected],
        workspacesByProjectId: { [repo.id]: [main, selected] },
      },
      loadWorkspaces,
    );

    await test.controller.refreshSelectedProjectTopology();

    // Identity preserved: an unchanged resume must not churn selected-workspace identity
    // into state, or every focus would re-render surfaces keyed on this object.
    expect(test.state().selectedWorkspace).toBe(selected);
  });

  it("debounces rapid topology refresh bursts before opening a request", async () => {
    vi.useFakeTimers();
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const loadWorkspaces = vi.fn().mockResolvedValue([main]);
    const test = harness(
      {
        selectedMachine: machine("local"),
        projects: [repo],
        selectedProject: repo,
        selectedWorkspace: main,
        workspaces: [main],
        workspacesByProjectId: { [repo.id]: [main] },
      },
      loadWorkspaces,
      { topologyRefreshDebounceMs: 25 },
    );

    const resumeRefresh = test.controller.refreshSelectedProjectTopology();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(20);
    const appDataRefresh = test.controller.refreshSelectedProjectTopology();
    await vi.advanceTimersByTimeAsync(24);

    expect(loadWorkspaces).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([resumeRefresh, appDataRefresh]);

    expect(loadWorkspaces).toHaveBeenCalledOnce();
  });

  it("serializes overlapping refreshes so an earlier response cannot overwrite a newer list", async () => {
    const repo = project("p1", "/repo");
    const main = workspace(repo.id, repo.path, { isMain: true });
    const created = workspace(repo.id, "/repo-feature");
    const gates: ((workspaces: Workspace[]) => void)[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const loadWorkspaces = vi.fn(() => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise<Workspace[]>((resolve) => {
        gates.push((workspaces) => { inFlight -= 1; resolve(workspaces); });
      });
    });
    const test = harness(
      {
        selectedMachine: machine("local"),
        projects: [repo],
        selectedProject: repo,
        selectedWorkspace: main,
        workspaces: [main],
        workspacesByProjectId: { [repo.id]: [main] },
      },
      loadWorkspaces,
    );

    const resumeRefresh = test.controller.refreshSelectedProjectTopology();
    await Promise.resolve();
    const appDataRefresh = test.controller.refreshSelectedProjectTopology();
    await Promise.resolve();

    // The second caller does not open its own request while the first is in flight; it gets
    // one trailing pass afterwards. Without this, two responses race and the slower-but-older
    // one can land last, making a just-created worktree disappear again.
    expect(maxInFlight).toBe(1);
    gates[0]?.([main]);
    await vi.waitFor(() => { expect(gates).toHaveLength(2); });
    gates[1]?.([main, created]);
    await Promise.all([resumeRefresh, appDataRefresh]);

    // The last response wins, so the newly created worktree stays visible.
    expect(test.state().workspaces).toEqual([main, created]);
  });

  it("does not request anything when no project is selected", async () => {
    const loadWorkspaces = vi.fn();
    const test = harness({ selectedMachine: machine("local") }, loadWorkspaces);

    await test.controller.refreshSelectedProjectTopology();

    expect(loadWorkspaces).not.toHaveBeenCalled();
  });
});
