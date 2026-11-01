import { describe, expect, it, vi } from "vitest";
import type { Machine, Project, SessionInfo, Workspace, WorkspaceProviderResolution } from "../api";
import { initialAppState, type AppState } from "../appState";
import { browserErrorScopeKey, workspaceBrowserErrorScope } from "../browserErrors";
import type { SessionController } from "./sessionController";
import type { NavigationFreshness } from "./types";
import { WorkspaceController, type WorkspaceControllerDependencies } from "./workspaceController";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const repo: Project = { id: "p", name: "Repo", path: "/repo", createdAt: "now" };
const otherRepo: Project = { id: "other", name: "Other", path: "/other", createdAt: "now" };
function machine(id: string): Machine {
  return { id, name: id, kind: id === "local" ? "local" : "remote", createdAt: "now", updatedAt: "now" };
}
function workspace(path: string, projectId = repo.id): Workspace {
  return { id: path, projectId, path, label: path, isMain: true, effectiveConfig: {} };
}
function session(cwd: string, id = "s1"): SessionInfo {
  return { id, cwd, path: `${cwd}/.sessions/${id}`, created: "now", modified: "now", messageCount: 1, firstMessage: "hello" };
}
function resolution(selected: Workspace): WorkspaceProviderResolution {
  return { projectId: selected.projectId, status: "provider", ownerPluginId: "git", workspaces: [selected], diagnostics: [] };
}

type WorkspaceApi = NonNullable<WorkspaceControllerDependencies["api"]>;
function harness(loadSessions: WorkspaceApi["sessions"], loadResolution: WorkspaceApi["workspaceResolution"] = vi.fn<WorkspaceApi["workspaceResolution"]>()) {
  let state: AppState = { ...initialAppState(), selectedMachine: machine("local"), projects: [repo, otherRepo], selectedProject: repo };
  const setState = (patch: Partial<AppState>) => { state = { ...state, ...patch }; };
  const clearActiveSession = vi.fn(() => { setState({ selectedSession: undefined }); });
  const selectSession = vi.fn<SessionController["selectSession"]>((selected) => {
    setState({ selectedSession: selected });
    return Promise.resolve();
  });
  const updateUrl = vi.fn();
  const onProjectWorkspacesLoaded = vi.fn<NonNullable<WorkspaceControllerDependencies["onProjectWorkspacesLoaded"]>>();
  const onWorkspaceSessionsLoaded = vi.fn<NonNullable<WorkspaceControllerDependencies["onWorkspaceSessionsLoaded"]>>();
  const controller = new WorkspaceController(() => state, setState, updateUrl, {
    clearActiveSession,
    preferredSession: (_cwd, sessions, id) => id === undefined || id === "" ? sessions[0] : sessions.find((candidate) => candidate.id === id),
    selectSession,
  }, undefined, {
    api: { sessions: loadSessions, workspaces: vi.fn<WorkspaceApi["workspaces"]>(), workspaceResolution: loadResolution },
    onProjectWorkspacesLoaded, onWorkspaceSessionsLoaded,
  });
  return { controller, state: () => state, setState, clearActiveSession, selectSession, updateUrl, onProjectWorkspacesLoaded, onWorkspaceSessionsLoaded };
}

describe("WorkspaceController session-list restoration", () => {
  it("restores A → B → A before delayed revalidation and refreshes metadata without reselecting Chat", async () => {
    const a = workspace("/repo/a");
    const b = workspace("/repo/b");
    const cached = session(a.path);
    const other = session(b.path);
    const revalidation = deferred<SessionInfo[]>();
    const load = vi.fn<WorkspaceApi["sessions"]>().mockResolvedValueOnce([cached]).mockResolvedValueOnce([other]).mockReturnValueOnce(revalidation.promise);
    const test = harness(load);
    await test.controller.selectWorkspace(a);
    // Capture list changes made by the session owner while this workspace is active.
    const renamed = { ...cached, name: "Renamed while active" };
    test.setState({ sessions: [renamed], selectedSession: renamed });
    await test.controller.selectWorkspace(b);
    const revisiting = test.controller.selectWorkspace(a, { sessionId: cached.id, updateUrl: false });

    expect(test.state().sessions).toEqual([renamed]);
    expect(test.state().selectedSession).toEqual(renamed);
    expect(test.selectSession).toHaveBeenCalledTimes(3);
    expect(test.selectSession).toHaveBeenLastCalledWith(renamed, { deferChatLoading: true, updateUrl: false });
    const clears = test.clearActiveSession.mock.calls.length;
    const fresh = { ...cached, name: "Fresh name" };
    revalidation.resolve([fresh]);
    await revisiting;

    expect(test.state().sessions).toEqual([fresh]);
    expect(test.state().selectedSession).toEqual(fresh);
    expect(test.selectSession).toHaveBeenCalledTimes(3);
    expect(test.clearActiveSession).toHaveBeenCalledTimes(clears);
  });

  it("retains a cached list and selection on rejected revalidation, reports the scope, and retries", async () => {
    const a = workspace("/repo/a");
    const b = workspace("/repo/b");
    const cached = session(a.path);
    const revalidation = deferred<SessionInfo[]>();
    const load = vi.fn<WorkspaceApi["sessions"]>().mockResolvedValueOnce([cached]).mockResolvedValueOnce([])
      .mockReturnValueOnce(revalidation.promise).mockResolvedValueOnce([cached]);
    const test = harness(load);
    await test.controller.selectWorkspace(a);
    await test.controller.selectWorkspace(b);
    const revisiting = test.controller.selectWorkspace(a);
    expect(test.state().selectedSession).toEqual(cached);
    revalidation.reject(new Error("Session list unavailable"));
    expect(await revisiting).toContain("Session list unavailable");

    expect(test.state().sessions).toEqual([cached]);
    expect(test.state().selectedSession).toEqual(cached);
    const scope = workspaceBrowserErrorScope("local", repo.id, a.id);
    expect(test.state().browserErrors[browserErrorScopeKey(scope)]?.message).toContain("Session list unavailable");
    await test.controller.selectWorkspace(a);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it("does not let revalidation override a deliberately changed cached session", async () => {
    const a = workspace("/repo/a");
    const b = workspace("/repo/b");
    const first = session(a.path);
    const second = session(a.path, "s2");
    const revalidation = deferred<SessionInfo[]>();
    const load = vi.fn<WorkspaceApi["sessions"]>().mockResolvedValueOnce([first, second]).mockResolvedValueOnce([]).mockReturnValueOnce(revalidation.promise);
    const test = harness(load);
    await test.controller.selectWorkspace(a);
    await test.controller.selectWorkspace(b);
    const revisiting = test.controller.selectWorkspace(a);
    test.setState({ selectedSession: second });
    const clears = test.clearActiveSession.mock.calls.length;
    revalidation.resolve([second]);
    await revisiting;
    expect(test.state().selectedSession).toBe(second);
    expect(test.clearActiveSession).toHaveBeenCalledTimes(clears);
    expect(test.selectSession).toHaveBeenCalledTimes(2);
  });

  it("clears a cached session removed by authoritative revalidation and reports a missing explicit target", async () => {
    const a = workspace("/repo/a");
    const cached = session(a.path);
    const revalidation = deferred<SessionInfo[]>();
    const load = vi.fn<WorkspaceApi["sessions"]>().mockResolvedValueOnce([cached]).mockReturnValueOnce(revalidation.promise);
    const test = harness(load);
    await test.controller.selectWorkspace(a);
    const revisiting = test.controller.selectWorkspace(a, { sessionId: cached.id });
    revalidation.resolve([]);
    const error = await revisiting;
    expect(typeof error === "function" ? error() : error).toContain(cached.id);
    expect(test.state().sessions).toEqual([]);
    expect(test.state().selectedSession).toBeUndefined();
    expect(test.selectSession).toHaveBeenCalledTimes(2);
  });

  it("coalesces overlapping A → B → A lists and applies only the newest same-workspace session target", async () => {
    const a = workspace("/repo/a");
    const b = workspace("/repo/b");
    const aLoad = deferred<SessionInfo[]>();
    const bLoad = deferred<SessionInfo[]>();
    const first = session(a.path);
    const newest = session(a.path, "s2");
    const load = vi.fn<WorkspaceApi["sessions"]>((path) => path === a.path ? aLoad.promise : bLoad.promise);
    const test = harness(load);
    const superseded = test.controller.selectWorkspace(a, { sessionId: first.id });
    const oldSelection = test.controller.selectWorkspace(a, { sessionId: newest.id });
    const otherSelection = test.controller.selectWorkspace(b);
    const newSelection = test.controller.selectWorkspace(a, { sessionId: newest.id });
    expect(load).toHaveBeenCalledTimes(2);
    aLoad.resolve([first, newest]);
    await Promise.all([superseded, oldSelection, newSelection]);
    expect(test.state().selectedSession).toEqual(newest);
    expect(test.selectSession).toHaveBeenCalledTimes(1);
    bLoad.resolve([session(b.path)]);
    await otherSelection;
    expect(test.state().selectedWorkspace).toBe(a);
    expect(test.state().sessions).toEqual([first, newest]);
    expect(test.state().selectedSession).toEqual(newest);
  });

  it("restores the last successful list immediately when A → B → A overlaps an earlier revalidation", async () => {
    const a = workspace("/repo/a");
    const b = workspace("/repo/b");
    const cached = session(a.path);
    const newest = session(a.path, "s2");
    const pending = deferred<SessionInfo[]>();
    const load = vi.fn<WorkspaceApi["sessions"]>().mockResolvedValueOnce([cached, newest]).mockReturnValueOnce(pending.promise).mockResolvedValueOnce([]);
    const test = harness(load);
    await test.controller.selectWorkspace(a);
    const oldSelection = test.controller.selectWorkspace(a, { sessionId: cached.id });
    await test.controller.selectWorkspace(b);
    const latestSelection = test.controller.selectWorkspace(a, { sessionId: newest.id });
    expect(load).toHaveBeenCalledTimes(3);
    expect(test.state().sessions).toEqual([cached, newest]);
    expect(test.state().selectedSession).toEqual(newest);
    const selections = test.selectSession.mock.calls.length;
    pending.resolve([cached, { ...newest, name: "Fresh newest" }]);
    await Promise.all([oldSelection, latestSelection]);
    expect(test.state().selectedSession?.name).toBe("Fresh newest");
    expect(test.selectSession).toHaveBeenCalledTimes(selections);
  });

  it("keeps the newest blank tab selected when an explicit cached tab shares its pending revalidation", async () => {
    const a = workspace("/repo/a");
    const cached = session(a.path);
    const fresh = { ...cached, name: "Fresh metadata" };
    const pending = deferred<SessionInfo[]>();
    const load = vi.fn<WorkspaceApi["sessions"]>().mockResolvedValueOnce([cached]).mockReturnValueOnce(pending.promise);
    const test = harness(load);
    await test.controller.selectWorkspace(a);
    const older = test.controller.selectWorkspace(a, { sessionId: cached.id, sessionSpecified: true, updateUrl: false });
    let current = true;
    const navigation: NavigationFreshness = { generation: 3, scope: ["workspace", "session"], isCurrent: () => current };
    test.updateUrl.mockClear();
    test.updateUrl.mockImplementation(() => { current = false; });
    test.onWorkspaceSessionsLoaded.mockClear();
    const blank = test.controller.selectWorkspace(a, { sessionSpecified: true, navigation });
    const selections = test.selectSession.mock.calls.length;
    expect(test.state().sessions).toEqual([cached]);
    expect(test.state().selectedSession).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(2);
    expect(test.updateUrl).not.toHaveBeenCalled();

    pending.resolve([fresh]);
    await Promise.all([older, blank]);

    expect(test.state().sessions).toEqual([fresh]);
    expect(test.state().selectedSession).toBeUndefined();
    expect(test.selectSession).toHaveBeenCalledTimes(selections);
    expect(test.onWorkspaceSessionsLoaded).toHaveBeenCalledExactlyOnceWith("local", a.id, [fresh]);
    expect(test.updateUrl).toHaveBeenCalledOnce();
    expect(current).toBe(false);
  });

  it("caches a superseded load without publishing it and restores it on the next visit", async () => {
    const a = workspace("/repo/a");
    const b = workspace("/repo/b");
    const first = deferred<SessionInfo[]>();
    const revalidation = deferred<SessionInfo[]>();
    const cached = session(a.path);
    const load = vi.fn<WorkspaceApi["sessions"]>().mockReturnValueOnce(first.promise).mockResolvedValueOnce([]).mockReturnValueOnce(revalidation.promise);
    const test = harness(load);
    const oldSelection = test.controller.selectWorkspace(a);
    await test.controller.selectWorkspace(b);
    first.resolve([cached]);
    await oldSelection;
    expect(test.state().sessions).toEqual([]);
    expect(test.state().selectedWorkspace).toBe(b);
    const revisiting = test.controller.selectWorkspace(a);
    expect(test.state().sessions).toEqual([cached]);
    revalidation.resolve([cached]);
    await revisiting;
  });

  it.each([new Error("List failed"), "List failed"])("releases a rejected shared request so a later selection can retry (%s)", async (reason) => {
    const a = workspace("/repo/a");
    const pending = deferred<SessionInfo[]>();
    const load = vi.fn<WorkspaceApi["sessions"]>().mockReturnValueOnce(pending.promise).mockResolvedValueOnce([session(a.path)]);
    const test = harness(load);
    const first = test.controller.selectWorkspace(a, { signal: new AbortController().signal });
    const second = test.controller.selectWorkspace(a);
    expect(load).toHaveBeenCalledOnce();
    pending.reject(reason);
    const errors = await Promise.all([first, second]);
    expect(errors.every((error) => typeof error === "string" && error.includes("List failed"))).toBe(true);
    expect(test.state().sessions).toEqual([]);
    await test.controller.selectWorkspace(a);
    expect(load).toHaveBeenCalledTimes(2);
    expect(test.state().selectedSession).toEqual(session(a.path));
  });

  it("lets one consumer abort promptly without cancelling another consumer's shared transport", async () => {
    const a = workspace("/repo/a");
    const pending = deferred<SessionInfo[]>();
    const load = vi.fn<WorkspaceApi["sessions"]>().mockReturnValue(pending.promise);
    const test = harness(load);
    const abort = new AbortController();
    const first = test.controller.selectWorkspace(a, { signal: abort.signal, sessionId: "s1" });
    const second = test.controller.selectWorkspace(a, { sessionId: "s2" });
    abort.abort();
    await first;
    expect(load).toHaveBeenCalledExactlyOnceWith(a.path, "local");
    expect(test.state().browserErrors).toEqual({});
    const newest = session(a.path, "s2");
    pending.resolve([session(a.path), newest]);
    await second;
    expect(test.state().selectedSession).toEqual(newest);
    expect(test.selectSession).toHaveBeenCalledTimes(1);
  });

  it("honors NavigationFreshness for lists even if a stale operation's workspace is selected again", async () => {
    const a = workspace("/repo/a");
    const pending = deferred<SessionInfo[]>();
    const revalidation = deferred<SessionInfo[]>();
    const load = vi.fn<WorkspaceApi["sessions"]>().mockReturnValueOnce(pending.promise).mockReturnValueOnce(revalidation.promise);
    const test = harness(load);
    let current = true;
    const navigation: NavigationFreshness = { generation: 1, scope: ["workspace", "session"], isCurrent: () => current };
    const selection = test.controller.selectWorkspace(a, { navigation });
    current = false;
    pending.resolve([session(a.path)]);
    await selection;
    expect(test.state().sessions).toEqual([]);
    expect(test.selectSession).not.toHaveBeenCalled();
    const revisit = test.controller.selectWorkspace(a);
    expect(test.state().sessions).toEqual([session(a.path)]);
    revalidation.resolve([session(a.path)]);
    await revisit;
  });

  it("does not coalesce or restore another machine's identical workspace, project, path, and session ids", async () => {
    const a = workspace("/repo/a");
    const localLoad = deferred<SessionInfo[]>();
    const remoteLoad = deferred<SessionInfo[]>();
    const revalidation = deferred<SessionInfo[]>();
    const local = { ...session(a.path), name: "Local" };
    const remote = { ...session(a.path), name: "Remote" };
    const load = vi.fn<WorkspaceApi["sessions"]>().mockReturnValueOnce(localLoad.promise).mockReturnValueOnce(remoteLoad.promise).mockReturnValueOnce(revalidation.promise);
    const test = harness(load);
    const selectingLocal = test.controller.selectWorkspace(a);
    test.setState({ selectedMachine: machine("remote"), selectedWorkspace: undefined, sessions: [] });
    const selectingRemote = test.controller.selectWorkspace(a);
    expect(test.state().sessions).toEqual([]);
    expect(load).toHaveBeenNthCalledWith(1, a.path, "local");
    expect(load).toHaveBeenNthCalledWith(2, a.path, "remote");
    localLoad.resolve([local]);
    await selectingLocal;
    expect(test.state().sessions).toEqual([]);
    remoteLoad.resolve([remote]);
    await selectingRemote;
    expect(test.state().selectedSession).toEqual(remote);
    test.setState({ selectedMachine: machine("local"), selectedWorkspace: undefined, sessions: [] });
    const revisit = test.controller.selectWorkspace(a);
    expect(test.state().sessions).toEqual([local]);
    revalidation.resolve([local]);
    await revisit;
  });

  it("forgets one machine's late list without retiring another machine's cached routed tab", async () => {
    const a = workspace(repo.path);
    const local = { ...session(a.path), name: "Local" };
    const remote = { ...session(a.path), name: "Remote" };
    const localPending = deferred<SessionInfo[]>();
    const remoteProvider = deferred<WorkspaceProviderResolution>();
    const remotePending = deferred<SessionInfo[]>();
    const localProvider = deferred<WorkspaceProviderResolution>();
    const load = vi.fn<WorkspaceApi["sessions"]>().mockResolvedValueOnce([local]).mockReturnValueOnce(localPending.promise)
      .mockResolvedValueOnce([remote]).mockReturnValueOnce(remotePending.promise).mockResolvedValueOnce([]);
    const loadResolution = vi.fn<WorkspaceApi["workspaceResolution"]>().mockResolvedValueOnce(resolution(a)).mockResolvedValueOnce(resolution(a))
      .mockReturnValueOnce(remoteProvider.promise).mockReturnValueOnce(localProvider.promise);
    const test = harness(load, loadResolution);
    await test.controller.selectProject(repo, { workspaceId: a.id });
    const oldLocal = test.controller.selectWorkspace(a);
    test.setState({ selectedMachine: machine("remote"), selectedWorkspace: undefined, selectedSession: undefined, sessions: [] });
    await test.controller.selectProject(repo, { workspaceId: a.id });
    const remoteRestore = test.controller.selectProject(repo, { workspaceId: a.id, updateUrl: false });
    expect(test.state().selectedSession).toEqual(remote);
    test.onProjectWorkspacesLoaded.mockClear();
    test.onWorkspaceSessionsLoaded.mockClear();
    test.controller.forgetMachine("local");
    localPending.resolve([{ ...local, name: "Forgotten late response" }]);
    await oldLocal;
    expect(test.state().selectedSession).toEqual(remote);
    expect(test.onProjectWorkspacesLoaded).not.toHaveBeenCalled();
    expect(test.onWorkspaceSessionsLoaded).not.toHaveBeenCalled();

    remoteProvider.resolve(resolution(a));
    const freshRemote = { ...remote, name: "Fresh remote" };
    remotePending.resolve([freshRemote]);
    await remoteRestore;
    expect(test.state().selectedSession).toEqual(freshRemote);
    expect(test.onProjectWorkspacesLoaded).toHaveBeenCalledExactlyOnceWith("remote", repo.id, [a]);
    expect(test.onWorkspaceSessionsLoaded).toHaveBeenCalledExactlyOnceWith("remote", a.id, [freshRemote]);
    expect(load).toHaveBeenLastCalledWith(a.path, "remote");

    test.setState({ selectedMachine: machine("local"), selectedWorkspace: undefined, selectedSession: undefined, sessions: [] });
    const localRestore = test.controller.selectProject(repo, { workspaceId: a.id });
    expect(test.state().workspaceResolution).toBeUndefined();
    expect(test.state().selectedWorkspace).toBeUndefined();
    expect(test.state().sessions).toEqual([]);
    expect(load).toHaveBeenCalledTimes(4);
    localProvider.resolve(resolution(a));
    await localRestore;
    expect(test.state().sessions).toEqual([]);
    expect(test.state().selectedSession).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(5);
    expect(load).toHaveBeenLastCalledWith(a.path, "local");
  });

  it.each(["project", "path"] as const)("isolates snapshots and overlapping requests when the %s changes under the same workspace id", async (field) => {
    const a = workspace("/repo/a");
    const changed = { ...a, ...(field === "project" ? { projectId: otherRepo.id } : { path: "/replacement" }) };
    const old = deferred<SessionInfo[]>();
    const pending = deferred<SessionInfo[]>();
    const load = vi.fn<WorkspaceApi["sessions"]>().mockReturnValueOnce(old.promise).mockReturnValueOnce(pending.promise);
    const test = harness(load);
    const first = test.controller.selectWorkspace(a);
    if (field === "project") test.setState({ selectedProject: otherRepo });
    const second = test.controller.selectWorkspace(changed);
    expect(load).toHaveBeenCalledTimes(2);
    old.resolve([session(a.path)]);
    await first;
    expect(test.state().sessions).toEqual([]);
    pending.resolve([session(changed.path, "replacement")]);
    await second;
    expect(test.state().selectedSession?.id).toBe("replacement");
  });

  it.each(["project", "machine"] as const)("invalidates cached and pending lists when forgetting a %s, including late completion after reuse", async (scope) => {
    const a = workspace("/repo/a");
    const b = workspace("/repo/b");
    const cached = session(a.path);
    const old = deferred<SessionInfo[]>();
    const newer = deferred<SessionInfo[]>();
    const load = vi.fn<WorkspaceApi["sessions"]>().mockResolvedValueOnce([cached]).mockReturnValueOnce(old.promise).mockReturnValueOnce(newer.promise).mockResolvedValueOnce([]);
    const test = harness(load);
    await test.controller.selectWorkspace(a);
    const selectingOld = test.controller.selectWorkspace(b);
    if (scope === "project") test.controller.forgetProject(repo.id);
    else test.controller.forgetMachine("local");
    const selectingNew = test.controller.selectWorkspace(b);
    expect(load).toHaveBeenCalledTimes(3);
    old.resolve([session(b.path, "forgotten")]);
    await selectingOld;
    expect(test.state().sessions).toEqual([]);
    newer.resolve([session(b.path, "new")]);
    await selectingNew;
    expect(test.state().selectedSession?.id).toBe("new");
    const revisiting = test.controller.selectWorkspace(a);
    expect(test.state().sessions).toEqual([]);
    await revisiting;
    expect(test.state().selectedSession).toBeUndefined();
  });

  it("evicts the least recently used snapshot at 100 entries", async () => {
    const load = vi.fn<WorkspaceApi["sessions"]>((path) => Promise.resolve([session(path)]));
    const test = harness(load);
    const first = workspace("/repo/0");
    for (let index = 0; index < 100; index += 1) await test.controller.selectWorkspace(workspace(`/repo/${String(index)}`));
    // Touch the oldest entry so the second, not the first, must be evicted.
    await test.controller.selectWorkspace(first);
    await test.controller.selectWorkspace(workspace("/repo/100"));
    const pending = deferred<SessionInfo[]>();
    load.mockReturnValueOnce(pending.promise);
    const evicted = test.controller.selectWorkspace(workspace("/repo/1"));
    expect(test.state().sessions).toEqual([]);
    pending.resolve([]);
    await evicted;
    const revalidation = deferred<SessionInfo[]>();
    load.mockReturnValueOnce(revalidation.promise);
    const retained = test.controller.selectWorkspace(first);
    expect(test.state().sessions).toEqual([session(first.path)]);
    revalidation.resolve([session(first.path)]);
    await retained;
  });

  it("restores a cross-project routed cache immediately but still revalidates provider authority", async () => {
    const a = workspace(repo.path);
    const b = workspace(otherRepo.path, otherRepo.id);
    const cached = session(a.path);
    const sessionRevalidation = deferred<SessionInfo[]>();
    const providerRevalidation = deferred<WorkspaceProviderResolution>();
    const load = vi.fn<WorkspaceApi["sessions"]>().mockResolvedValueOnce([cached]).mockResolvedValueOnce([session(b.path)]).mockReturnValueOnce(sessionRevalidation.promise);
    const loadResolution = vi.fn<WorkspaceApi["workspaceResolution"]>().mockResolvedValueOnce(resolution(a)).mockResolvedValueOnce(resolution(b)).mockReturnValueOnce(providerRevalidation.promise);
    const test = harness(load, loadResolution);
    await test.controller.selectProject(repo, { workspaceId: a.id });
    await test.controller.selectProject(otherRepo, { workspaceId: b.id });
    const revisit = test.controller.selectProject(repo, { workspaceId: a.id, sessionId: cached.id, updateUrl: false });
    expect(test.state().selectedWorkspace).toBe(a);
    expect(test.state().sessions).toEqual([cached]);
    expect(test.state().selectedSession).toEqual(cached);
    expect(loadResolution).toHaveBeenCalledTimes(3);
    const providerSnapshot = resolution({ ...a, label: "New provider label" });
    providerRevalidation.resolve(providerSnapshot);
    const fresh = { ...cached, name: "Fresh" };
    sessionRevalidation.resolve([fresh]);
    await revisit;
    expect(test.state().workspaceResolution).toBe(providerSnapshot);
    expect(test.state().selectedWorkspace?.label).toBe("New provider label");
    expect(test.state().selectedSession).toEqual(fresh);
    expect(test.selectSession).toHaveBeenCalledTimes(3);
  });

  it("defers cached URL publication until revalidation so it cannot stale its own NavigationFreshness", async () => {
    const a = workspace("/repo/a");
    const cached = session(a.path);
    const revalidation = deferred<SessionInfo[]>();
    const load = vi.fn<WorkspaceApi["sessions"]>().mockResolvedValueOnce([cached]).mockReturnValueOnce(revalidation.promise);
    const test = harness(load);
    await test.controller.selectWorkspace(a);
    let current = true;
    test.updateUrl.mockImplementation(() => { current = false; });
    const navigation: NavigationFreshness = { generation: 2, scope: ["session"], isCurrent: () => current };
    const revisit = test.controller.selectWorkspace(a, { navigation });
    expect(current).toBe(true);
    expect(test.selectSession).toHaveBeenLastCalledWith(cached, { navigation, deferChatLoading: true, updateUrl: false });
    const fresh = { ...cached, name: "Fresh" };
    revalidation.resolve([fresh]);
    await revisit;
    expect(test.state().selectedSession).toEqual(fresh);
    expect(current).toBe(false);
  });

  it.each(["removed", "degraded", "moved"] as const)("respects %s provider authority over an optimistic routed snapshot", async (change) => {
    const a = workspace(repo.path);
    const b = workspace(otherRepo.path, otherRepo.id);
    const provider = deferred<WorkspaceProviderResolution>();
    const load = vi.fn<WorkspaceApi["sessions"]>().mockResolvedValueOnce([session(a.path)]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([session("/moved", "new")]);
    const loadResolution = vi.fn<WorkspaceApi["workspaceResolution"]>().mockResolvedValueOnce(resolution(a)).mockResolvedValueOnce(resolution(b)).mockReturnValueOnce(provider.promise);
    const test = harness(load, loadResolution);
    await test.controller.selectProject(repo, { workspaceId: a.id });
    await test.controller.selectProject(otherRepo, { workspaceId: b.id });
    test.onProjectWorkspacesLoaded.mockClear();
    test.onWorkspaceSessionsLoaded.mockClear();
    const revisiting = test.controller.selectProject(repo, { workspaceId: a.id });
    expect(test.state().selectedSession?.id).toBe("s1");
    expect(load).toHaveBeenCalledTimes(2);
    expect(test.onProjectWorkspacesLoaded).not.toHaveBeenCalled();
    expect(test.onWorkspaceSessionsLoaded).not.toHaveBeenCalled();
    const updated: WorkspaceProviderResolution = change === "moved"
      ? resolution({ ...a, path: "/moved" })
      : { projectId: repo.id, status: change === "degraded" ? "degraded" : "provider", workspaces: [], diagnostics: [] };
    provider.resolve(updated);
    await revisiting;
    expect(test.state().workspaceResolution).toBe(updated);
    if (change === "moved") {
      expect(test.state().selectedWorkspace?.path).toBe("/moved");
      expect(test.state().selectedSession?.id).toBe("new");
      expect(load).toHaveBeenCalledTimes(3);
      expect(load).toHaveBeenLastCalledWith("/moved", "local");
      expect(test.onWorkspaceSessionsLoaded).toHaveBeenCalledExactlyOnceWith("local", a.id, [session("/moved", "new")]);
    } else {
      expect(test.state().selectedWorkspace).toBeUndefined();
      expect(test.state().selectedSession).toBeUndefined();
      expect(load).toHaveBeenCalledTimes(2);
      expect(test.onWorkspaceSessionsLoaded).not.toHaveBeenCalled();
    }
    if (change === "degraded") expect(test.onProjectWorkspacesLoaded).not.toHaveBeenCalled();
    else expect(test.onProjectWorkspacesLoaded).toHaveBeenCalledExactlyOnceWith("local", repo.id, updated.workspaces);
  });

  it("does not reconcile a shared session read after the newest provider retracts its cached workspace", async () => {
    const a = workspace(repo.path);
    const cached = session(a.path);
    const pending = deferred<SessionInfo[]>();
    const provider = deferred<WorkspaceProviderResolution>();
    const load = vi.fn<WorkspaceApi["sessions"]>().mockResolvedValueOnce([cached]).mockReturnValueOnce(pending.promise);
    const loadResolution = vi.fn<WorkspaceApi["workspaceResolution"]>().mockResolvedValueOnce(resolution(a)).mockReturnValueOnce(provider.promise);
    const test = harness(load, loadResolution);
    await test.controller.selectProject(repo, { workspaceId: a.id });
    const older = test.controller.selectWorkspace(a, { sessionId: cached.id, updateUrl: false });
    test.onProjectWorkspacesLoaded.mockClear();
    test.onWorkspaceSessionsLoaded.mockClear();
    test.updateUrl.mockClear();
    const newest = test.controller.selectProject(repo, { workspaceId: a.id, sessionSpecified: true, updateUrl: false });
    expect(test.state().sessions).toEqual([cached]);
    expect(test.state().selectedSession).toBeUndefined();
    pending.resolve([{ ...cached, name: "Late old authority" }]);
    await older;
    expect(test.state().sessions).toEqual([cached]);
    expect(test.onWorkspaceSessionsLoaded).not.toHaveBeenCalled();
    provider.resolve({ ...resolution(a), workspaces: [] });
    await newest;

    expect(load).toHaveBeenCalledTimes(2);
    expect(test.state().selectedWorkspace).toBeUndefined();
    expect(test.state().selectedSession).toBeUndefined();
    expect(test.state().sessions).toEqual([]);
    expect(test.onProjectWorkspacesLoaded).toHaveBeenCalledExactlyOnceWith("local", repo.id, []);
    expect(test.onWorkspaceSessionsLoaded).not.toHaveBeenCalled();
    expect(test.updateUrl).not.toHaveBeenCalled();
  });

  it.each(["project", "machine"] as const)("forgets routed provider snapshots and retires their pending resolution on %s invalidation", async (scope) => {
    const a = workspace(repo.path);
    const oldResolution = deferred<WorkspaceProviderResolution>();
    const newResolution = deferred<WorkspaceProviderResolution>();
    const loadResolution = vi.fn<WorkspaceApi["workspaceResolution"]>().mockResolvedValueOnce(resolution(a))
      .mockReturnValueOnce(oldResolution.promise).mockReturnValueOnce(newResolution.promise);
    const load = vi.fn<WorkspaceApi["sessions"]>().mockResolvedValue([session(a.path)]);
    const test = harness(load, loadResolution);
    await test.controller.selectProject(repo, { workspaceId: a.id });
    const older = test.controller.selectProject(repo, { workspaceId: a.id });
    if (scope === "project") test.controller.forgetProject(repo.id);
    else test.controller.forgetMachine("local");
    const newer = test.controller.selectProject(repo, { workspaceId: a.id });
    expect(test.state().selectedWorkspace).toBeUndefined();
    oldResolution.resolve(resolution(a));
    await older;
    expect(test.state().selectedWorkspace).toBeUndefined();
    const fresh = resolution({ ...a, label: "New authority" });
    newResolution.resolve(fresh);
    await newer;
    expect(test.state().workspaceResolution).toBe(fresh);
    expect(test.state().selectedWorkspace?.label).toBe("New authority");
  });

  it("does not use a project-only AppState cache as another machine's provider authority", async () => {
    const a = workspace(repo.path);
    const pending = deferred<WorkspaceProviderResolution>();
    const loadResolution = vi.fn<WorkspaceApi["workspaceResolution"]>().mockReturnValue(pending.promise);
    const test = harness(vi.fn<WorkspaceApi["sessions"]>().mockResolvedValue([]), loadResolution);
    test.setState({ selectedMachine: machine("remote"), workspacesByProjectId: { [repo.id]: [a] } });
    const selecting = test.controller.selectProject(repo, { workspaceId: a.id });
    expect(test.state().selectedWorkspace).toBeUndefined();
    expect(test.state().workspaceResolution).toBeUndefined();
    pending.resolve(resolution(a));
    await selecting;
    expect(loadResolution).toHaveBeenCalledExactlyOnceWith(repo.id, "remote");
  });
});
