import { api as defaultApi, type Project, type SessionInfo, type Workspace } from "../api";
import { resetWorkspaceScopedState, type AppState } from "../appState";
import { mergeCachedNewSessions } from "../cachedNewSessions";
import { machineProjectKey } from "../machineKeys";
import { selectedMachineId, type GetState, type RouteTarget, type SetState, type UpdateUrl } from "./types";
import type { SessionController } from "./sessionController";
import { TrailingRefreshCoordinator } from "./trailingRefreshCoordinator";
import { InMemoryWorkspaceSelectionMemory, selectPreferredWorkspace, type WorkspaceSelectionMemory } from "./workspaceSelection";

const WORKSPACE_TOPOLOGY_REFRESH_DEBOUNCE_MS = 50;
const MAX_CACHED_WORKSPACE_SESSION_LISTS = 100;

export interface WorkspaceControllerDependencies {
  api?: Pick<typeof defaultApi, "sessions" | "workspaces">;
  onBackgroundError?: (message: string, error: unknown) => void;
  topologyRefreshDebounceMs?: number;
  onProjectWorkspacesLoaded?: (machineId: string, projectId: string, workspaces: readonly Workspace[]) => void;
  onWorkspaceSessionsLoaded?: (machineId: string, workspaceId: string, sessions: readonly SessionInfo[]) => void;
}

interface WorkspaceSessionCacheEntry {
  machineId: string;
  projectId: string;
  sessions: SessionInfo[];
}

interface WorkspaceSelectionTarget {
  sessionId?: string | undefined;
  sessionSpecified?: boolean | undefined;
  updateUrl?: boolean | undefined;
}

export class WorkspaceController {
  private readonly api: Pick<typeof defaultApi, "sessions" | "workspaces">;
  private readonly onBackgroundError: (message: string, error: unknown) => void;
  private readonly onProjectWorkspacesLoaded: NonNullable<WorkspaceControllerDependencies["onProjectWorkspacesLoaded"]>;
  private readonly onWorkspaceSessionsLoaded: NonNullable<WorkspaceControllerDependencies["onWorkspaceSessionsLoaded"]>;
  private readonly topologyRefreshes: TrailingRefreshCoordinator<string>;
  private readonly workspaceSessionCache = new Map<string, WorkspaceSessionCacheEntry>();
  private readonly workspaceLoads = new Map<string, Promise<Workspace[]>>();
  private readonly sessionLoads = new Map<string, Promise<SessionInfo[]>>();
  private selectionSeq = 0;

  constructor(
    private readonly getState: GetState,
    private readonly setState: SetState,
    private readonly updateUrl: UpdateUrl,
    private readonly sessions: Pick<SessionController, "clearActiveSession" | "preferredSession" | "selectSession">,
    private readonly workspaceSelection: WorkspaceSelectionMemory = new InMemoryWorkspaceSelectionMemory(),
    deps: WorkspaceControllerDependencies = {},
  ) {
    this.api = deps.api ?? defaultApi;
    this.onBackgroundError = deps.onBackgroundError ?? ((message, error) => { console.warn(message, error); });
    this.onProjectWorkspacesLoaded = deps.onProjectWorkspacesLoaded ?? (() => undefined);
    this.onWorkspaceSessionsLoaded = deps.onWorkspaceSessionsLoaded ?? (() => undefined);
    this.topologyRefreshes = new TrailingRefreshCoordinator(
      deps.topologyRefreshDebounceMs ?? WORKSPACE_TOPOLOGY_REFRESH_DEBOUNCE_MS,
    );
  }

  clearSelection(options?: { updateUrl?: boolean | undefined }) {
    this.selectionSeq += 1;
    this.rememberCurrentWorkspaceSessions();
    this.sessions.clearActiveSession();
    this.setState({ selectedProject: undefined, selectedWorkspace: undefined, workspaces: [], isLoadingWorkspaces: false, ...resetWorkspaceScopedState() });
    if (options?.updateUrl !== false) this.updateUrl();
  }

  forgetProject(projectId: string): void {
    const machineId = selectedMachineId(this.getState());
    this.workspaceSelection.forgetProject(machineProjectKey(machineId, projectId));
    const workspacesByProjectId = Object.fromEntries(Object.entries(this.getState().workspacesByProjectId).filter(([candidate]) => candidate !== projectId));
    for (const [key, entry] of this.workspaceSessionCache) {
      if (entry.machineId === machineId && entry.projectId === projectId) this.workspaceSessionCache.delete(key);
    }
    this.setState({ workspacesByProjectId });
  }

  async selectProject(project: Project, target?: RouteTarget) {
    this.rememberCurrentWorkspaceSessions();
    const selectionSeq = ++this.selectionSeq;
    const machineId = selectedMachineId(this.getState());
    const cachedWorkspaces = this.getState().workspacesByProjectId[project.id];
    const cachedTargetWorkspace = target?.workspaceId === undefined
      ? undefined
      : cachedWorkspaces?.find((workspace) => workspace.id === target.workspaceId);
    this.sessions.clearActiveSession();
    this.setState({
      selectedProject: project,
      selectedWorkspace: undefined,
      workspaces: cachedTargetWorkspace === undefined ? [] : cachedWorkspaces ?? [],
      isLoadingWorkspaces: cachedTargetWorkspace === undefined,
      ...resetWorkspaceScopedState(),
    });

    if (cachedTargetWorkspace !== undefined) {
      await this.selectWorkspaceForSelection(cachedTargetWorkspace, target, machineId, selectionSeq);
      return;
    }

    try {
      const workspaces = await this.loadProjectWorkspaces(project.id, machineId);
      if (!this.isCurrentProjectSelection(machineId, project.id, selectionSeq)) return;
      this.onProjectWorkspacesLoaded(machineId, project.id, workspaces);
      this.setState({ workspaces, workspacesByProjectId: { ...this.getState().workspacesByProjectId, [project.id]: workspaces }, isLoadingWorkspaces: false });
      const workspace = selectPreferredWorkspace(workspaces, { targetWorkspaceId: target?.workspaceId, latestWorkspaceId: this.workspaceSelection.latestWorkspaceId(machineProjectKey(machineId, project.id)) });
      if (workspace) await this.selectWorkspaceForSelection(workspace, target, machineId, selectionSeq);
      else if (target?.updateUrl !== false) this.updateUrl();
    } catch (error) {
      if (this.isCurrentProjectSelection(machineId, project.id, selectionSeq)) this.setState({ error: String(error), isLoadingWorkspaces: false });
    }
  }

  async selectWorkspace(workspace: Workspace, target?: WorkspaceSelectionTarget) {
    this.rememberCurrentWorkspaceSessions();
    const machineId = selectedMachineId(this.getState());
    await this.selectWorkspaceForSelection(workspace, target, machineId, ++this.selectionSeq);
  }

  private async selectWorkspaceForSelection(workspace: Workspace, target: WorkspaceSelectionTarget | undefined, machineId: string, selectionSeq: number): Promise<void> {
    if (!this.isCurrentProjectSelection(machineId, workspace.projectId, selectionSeq)) return;
    this.workspaceSelection.rememberWorkspace({ ...workspace, projectId: machineProjectKey(machineId, workspace.projectId) });
    this.sessions.clearActiveSession();
    const cachedSessions = this.cachedWorkspaceSessions(machineId, workspace);
    this.setState({ selectedWorkspace: workspace, isLoadingWorkspaces: false, ...resetWorkspaceScopedState(), sessions: cachedSessions ?? [] });

    const cachedSession = cachedSessions === undefined ? undefined : this.preferredSession(workspace, cachedSessions, target);
    const cachedSelection = cachedSession === undefined
      ? Promise.resolve()
      : this.sessions.selectSession(cachedSession, { updateUrl: target?.updateUrl });

    try {
      const listedSessions = mergeCachedNewSessions(workspace.path, await this.loadWorkspaceSessions(workspace, machineId), machineId);
      // A request that finishes after navigation is still useful on the next visit.
      this.rememberWorkspaceSessions(machineId, workspace, listedSessions);
      // Superseded responses warm only the authoritative cache. They must not
      // reconcile shared tabs or select a session for obsolete navigation.
      if (!this.isCurrentWorkspaceSelection(machineId, workspace, selectionSeq)) return;
      this.onWorkspaceSessionsLoaded(machineId, workspace.id, listedSessions);

      const freshSession = this.preferredSession(workspace, listedSessions, target);
      const refreshedCachedSession = cachedSession === undefined ? undefined : listedSessions.find((session) => session.id === cachedSession.id);
      if (refreshedCachedSession !== undefined) {
        this.setState({ sessions: listedSessions });
        await cachedSelection;
        if (this.isCurrentWorkspaceSelection(machineId, workspace, selectionSeq) && this.getState().selectedSession?.id === refreshedCachedSession.id) {
          this.setState({ selectedSession: refreshedCachedSession });
        }
      } else {
        if (cachedSession !== undefined) this.sessions.clearActiveSession();
        this.setState({ sessions: listedSessions });
        if (freshSession !== undefined) await this.sessions.selectSession(freshSession, { updateUrl: target?.updateUrl });
        else if (target?.updateUrl !== false) this.updateUrl();
      }
    } catch (error) {
      if (!this.isCurrentWorkspaceSelection(machineId, workspace, selectionSeq)) return;
      if (cachedSessions === undefined) this.setState({ error: String(error) });
    }
  }

  private preferredSession(workspace: Workspace, sessions: SessionInfo[], target: WorkspaceSelectionTarget | undefined): SessionInfo | undefined {
    if (target?.sessionSpecified === true && target.sessionId === undefined) return undefined;
    return this.sessions.preferredSession(workspace.path, sessions, target?.sessionId);
  }

  private isCurrentProjectSelection(machineId: string, projectId: string, selectionSeq: number): boolean {
    const state = this.getState();
    return selectionSeq === this.selectionSeq
      && selectedMachineId(state) === machineId
      && state.selectedProject?.id === projectId;
  }

  private isCurrentWorkspaceSelection(machineId: string, workspace: Workspace, selectionSeq: number): boolean {
    return this.isCurrentProjectSelection(machineId, workspace.projectId, selectionSeq)
      && this.getState().selectedWorkspace?.id === workspace.id;
  }

  private rememberCurrentWorkspaceSessions(): void {
    const state = this.getState();
    const workspace = state.selectedWorkspace;
    if (workspace === undefined || !this.workspaceSessionCache.has(workspaceSessionKey(selectedMachineId(state), workspace))) return;
    this.rememberWorkspaceSessions(selectedMachineId(state), workspace, state.sessions);
  }

  private rememberWorkspaceSessions(machineId: string, workspace: Workspace, sessions: readonly SessionInfo[]): void {
    const key = workspaceSessionKey(machineId, workspace);
    this.workspaceSessionCache.delete(key);
    this.workspaceSessionCache.set(key, { machineId, projectId: workspace.projectId, sessions: [...sessions] });
    while (this.workspaceSessionCache.size > MAX_CACHED_WORKSPACE_SESSION_LISTS) {
      const oldest = this.workspaceSessionCache.keys().next();
      if (oldest.done === true) return;
      this.workspaceSessionCache.delete(oldest.value);
    }
  }

  private cachedWorkspaceSessions(machineId: string, workspace: Workspace): SessionInfo[] | undefined {
    const key = workspaceSessionKey(machineId, workspace);
    const cached = this.workspaceSessionCache.get(key);
    if (cached === undefined) return undefined;
    this.workspaceSessionCache.delete(key);
    this.workspaceSessionCache.set(key, cached);
    return [...cached.sessions];
  }

  /** Refresh the selected workspace's list without resetting workspace tools or the active session. */
  async refreshSelectedWorkspaceSessions(): Promise<void> {
    const state = this.getState();
    const workspace = state.selectedWorkspace;
    const project = state.selectedProject;
    if (workspace === undefined || project?.id !== workspace.projectId) return;
    const machineId = selectedMachineId(state);
    try {
      const listedSessions = mergeCachedNewSessions(workspace.path, await this.loadWorkspaceSessions(workspace, machineId), machineId);
      this.rememberWorkspaceSessions(machineId, workspace, listedSessions);
      const current = this.getState();
      if (selectedMachineId(current) !== machineId || current.selectedProject?.id !== project.id || current.selectedWorkspace?.id !== workspace.id) return;
      this.onWorkspaceSessionsLoaded(machineId, workspace.id, listedSessions);
      const selected = current.selectedSession;
      const refreshedSelected = selected === undefined ? undefined : listedSessions.find((session) => session.id === selected.id);
      this.setState({ sessions: listedSessions, ...(refreshedSelected === undefined ? {} : { selectedSession: refreshedSelected }) });
    } catch (error) {
      const current = this.getState();
      if (selectedMachineId(current) === machineId && current.selectedWorkspace?.id === workspace.id) {
        this.onBackgroundError(`Failed to refresh sessions for workspace ${workspace.id} on ${machineId}`, error);
      }
    }
  }

  private loadProjectWorkspaces(projectId: string, machineId: string): Promise<Workspace[]> {
    const key = machineProjectKey(machineId, projectId);
    const existing = this.workspaceLoads.get(key);
    if (existing !== undefined) return existing;
    const request = this.api.workspaces(projectId, machineId);
    this.workspaceLoads.set(key, request);
    void request.finally(() => { this.clearSettledRequest(this.workspaceLoads, key, request); }).catch(() => undefined);
    return request;
  }

  private loadWorkspaceSessions(workspace: Workspace, machineId: string): Promise<SessionInfo[]> {
    const key = workspaceSessionKey(machineId, workspace);
    const existing = this.sessionLoads.get(key);
    if (existing !== undefined) return existing;
    const request = this.api.sessions(workspace.path, machineId);
    this.sessionLoads.set(key, request);
    void request.finally(() => { this.clearSettledRequest(this.sessionLoads, key, request); }).catch(() => undefined);
    return request;
  }

  private clearSettledRequest<T>(requests: Map<string, Promise<T>>, key: string, request: Promise<T>): void {
    if (requests.get(key) === request) requests.delete(key);
  }

  async refreshProjectWorkspaces(projectId: string): Promise<Workspace[]> {
    const project = this.getState().projects.find((candidate) => candidate.id === projectId);
    if (project === undefined) throw new Error("Project not found");
    const workspaces = await this.api.workspaces(project.id, selectedMachineId(this.getState()));
    this.applyProjectWorkspaces(project.id, workspaces);
    return workspaces;
  }

  /**
   * Re-lists the selected project's workspaces so worktrees created or removed outside
   * PI WEB become visible, without disturbing the current selection.
   *
   * Deliberately never routes through `selectWorkspace`: re-picking the same workspace
   * would close the session socket and reset chat, plugin panels, and terminal state.
   * If the selected workspace disappeared, the existing deletion path owns recovery.
   */
  async refreshSelectedProjectTopology(): Promise<void> {
    const state = this.getState();
    const project = state.selectedProject;
    if (project === undefined) return;
    const machineId = selectedMachineId(state);
    // Browser resume and plugin refresh are independent callers. Serializing them keeps
    // an older response from landing last and hiding a newly created worktree.
    await this.topologyRefreshes.request(machineProjectKey(machineId, project.id), async () => {
      try {
        const workspaces = await this.api.workspaces(project.id, machineId);
        const current = this.getState();
        if (selectedMachineId(current) !== machineId || current.selectedProject?.id !== project.id) return;
        this.applyProjectWorkspaces(project.id, workspaces);
      } catch (error) {
        this.onBackgroundError(`Failed to refresh workspaces for project ${project.id} on ${machineId}`, error);
      }
    });
  }

  async refreshAfterWorkspaceDeleted(projectId: string, workspaceId: string): Promise<void> {
    const workspaces = await this.refreshProjectWorkspaces(projectId);
    const state = this.getState();
    if (state.selectedProject?.id !== projectId || state.selectedWorkspace?.id !== workspaceId) return;
    const fallback = selectFallbackWorkspace(workspaces);
    if (fallback !== undefined) await this.selectWorkspace(fallback);
    else this.clearSelection();
  }

  private applyProjectWorkspaces(projectId: string, workspaces: Workspace[]): void {
    const state = this.getState();
    this.onProjectWorkspacesLoaded(selectedMachineId(state), projectId, workspaces);
    const workspacesByProjectId = { ...state.workspacesByProjectId, [projectId]: workspaces };
    if (state.selectedProject?.id !== projectId) {
      this.setState({ workspacesByProjectId });
      return;
    }
    this.setState({ workspaces, workspacesByProjectId, ...this.refreshedSelection(state.selectedWorkspace, workspaces) });
  }

  /**
   * Re-points the selected workspace at its refreshed provider-backed snapshot without
   * changing workspace identity or tearing down its session. Unchanged snapshots preserve
   * object identity so reconnect/resume refreshes do not churn workspace-owned surfaces.
   */
  private refreshedSelection(selected: Workspace | undefined, workspaces: Workspace[]): Pick<AppState, "selectedWorkspace"> | undefined {
    if (selected === undefined) return undefined;
    const refreshed = workspaces.find((candidate) => candidate.id === selected.id);
    if (refreshed === undefined || sameWorkspaceSnapshot(selected, refreshed)) return undefined;
    return { selectedWorkspace: refreshed };
  }
}

function workspaceSessionKey(machineId: string, workspace: Pick<Workspace, "id" | "path">): string {
  return JSON.stringify([machineId, workspace.id, workspace.path]);
}

function selectFallbackWorkspace(workspaces: Workspace[]): Workspace | undefined {
  return workspaces.find((workspace) => workspace.isMain) ?? workspaces[0];
}

function sameWorkspaceSnapshot(left: Workspace, right: Workspace): boolean {
  return sameBrowserObservableValue(left, right);
}

/** Compare the complete parsed workspace payload, including future additive fields. */
function sameBrowserObservableValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left)
      && Array.isArray(right)
      && left.length === right.length
      && left.every((value, index) => sameBrowserObservableValue(value, right[index]));
  }
  if (!isBrowserObservableRecord(left) || !isBrowserObservableRecord(right)) return false;

  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key) => Object.hasOwn(right, key)
      && sameBrowserObservableValue(left[key], right[key]));
}

function isBrowserObservableRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
