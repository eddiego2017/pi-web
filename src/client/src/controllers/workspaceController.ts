import { api as defaultApi, type Project, type SessionInfo, type Workspace, type WorkspaceProviderResolution } from "../api";
import { resetWorkspaceScopedState, type AppState } from "../appState";
import { BrowserErrorReporter, projectBrowserErrorScope, workspaceBrowserErrorScope } from "../browserErrors";
import { mergeCachedNewSessions } from "../cachedNewSessions";
import { machineProjectKey } from "../machineKeys";
import { projectWorkspaceMessages as messages, ProjectWorkspaceError, reportProjectWorkspaceError } from "./projectWorkspaceMessages";
import { selectedMachineId, type GetState, type NavigationDestinationOptions, type NavigationFreshness, type NavigationScope, type NavigationSelection, type RouteTarget, type SetState, type UpdateUrl } from "./types";
import type { SessionController } from "./sessionController";
import { TrailingRefreshCoordinator } from "./trailingRefreshCoordinator";
import { InMemoryWorkspaceSelectionMemory, selectPreferredWorkspace, type WorkspaceSelectionMemory } from "./workspaceSelection";

const WORKSPACE_TOPOLOGY_REFRESH_DEBOUNCE_MS = 50;
const MAX_CACHED_WORKSPACE_SESSION_LISTS = 100;
const WORKSPACE_SELECTION_SCOPE = ["machine", "project", "workspace", "session"] as const;

export interface WorkspaceControllerDependencies {
  api?: Pick<typeof defaultApi, "sessions" | "workspaces" | "workspaceResolution">;
  navigateToWorkspace?: (workspace: Workspace | undefined, options?: NavigationDestinationOptions) => Promise<boolean>;
  captureNavigation?: () => NavigationSelection;
  beginNavigationOperation?: (scope: readonly NavigationScope[]) => NavigationFreshness;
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

interface WorkspaceMutationGuard {
  signal?: AbortSignal | undefined;
  isCurrent?: (() => boolean) | undefined;
}

type WorkspaceSelectionTarget = RouteTarget & WorkspaceMutationGuard;

/** Raw provider diagnostics or render-time browser-authored feedback. */
export type WorkspaceSelectionError = string | (() => string);

export class WorkspaceController {
  private readonly api: Pick<typeof defaultApi, "sessions" | "workspaces" | "workspaceResolution">;
  private readonly navigateToWorkspace: WorkspaceControllerDependencies["navigateToWorkspace"];
  private readonly captureNavigation: WorkspaceControllerDependencies["captureNavigation"];
  private readonly beginNavigationOperation: WorkspaceControllerDependencies["beginNavigationOperation"];
  private readonly onBackgroundError: (message: string, error: unknown) => void;
  private readonly onProjectWorkspacesLoaded: NonNullable<WorkspaceControllerDependencies["onProjectWorkspacesLoaded"]>;
  private readonly onWorkspaceSessionsLoaded: NonNullable<WorkspaceControllerDependencies["onWorkspaceSessionsLoaded"]>;
  private readonly workspaceSessionCache = new Map<string, WorkspaceSessionCacheEntry>();
  private readonly workspaceResolutions = new Map<string, WorkspaceProviderResolution>();
  private readonly sessionLoads = new Map<string, Promise<SessionInfo[]>>();
  private selectionSeq = 0;
  private readonly browserErrors: BrowserErrorReporter;
  private readonly topologyRefreshes: TrailingRefreshCoordinator<string>;
  private readonly workspaceListRequests = new Map<string, number>();

  constructor(
    private readonly getState: GetState,
    private readonly setState: SetState,
    private readonly updateUrl: UpdateUrl,
    private readonly sessions: Pick<SessionController, "clearActiveSession" | "preferredSession" | "selectSession">,
    private readonly workspaceSelection: WorkspaceSelectionMemory = new InMemoryWorkspaceSelectionMemory(),
    deps: WorkspaceControllerDependencies = {},
  ) {
    this.api = deps.api ?? defaultApi;
    this.navigateToWorkspace = deps.navigateToWorkspace;
    this.captureNavigation = deps.captureNavigation;
    this.beginNavigationOperation = deps.beginNavigationOperation;
    this.onBackgroundError = deps.onBackgroundError ?? ((message, error) => { console.warn(message, error); });
    this.onProjectWorkspacesLoaded = deps.onProjectWorkspacesLoaded ?? (() => undefined);
    this.onWorkspaceSessionsLoaded = deps.onWorkspaceSessionsLoaded ?? (() => undefined);
    this.browserErrors = new BrowserErrorReporter(getState, setState);
    this.topologyRefreshes = new TrailingRefreshCoordinator(
      deps.topologyRefreshDebounceMs ?? WORKSPACE_TOPOLOGY_REFRESH_DEBOUNCE_MS,
    );
  }

  clearSelection(options?: { updateUrl?: boolean | undefined }) {
    this.selectionSeq += 1;
    this.rememberCurrentWorkspaceSessions();
    this.sessions.clearActiveSession();
    this.setState({ selectedProject: undefined, workspaceResolution: undefined, selectedWorkspace: undefined, workspaces: [], isLoadingWorkspaces: false, ...resetWorkspaceScopedState() });
    if (options?.updateUrl !== false) this.updateUrl();
  }

  forgetProject(projectId: string): void {
    const machineId = selectedMachineId(this.getState());
    this.browserErrors.discard(projectBrowserErrorScope(machineId, projectId));
    this.workspaceSelection.forgetProject(machineProjectKey(machineId, projectId));
    this.workspaceResolutions.delete(machineProjectKey(machineId, projectId));
    const workspacesByProjectId = Object.fromEntries(Object.entries(this.getState().workspacesByProjectId).filter(([candidate]) => candidate !== projectId));
    for (const [key, entry] of this.workspaceSessionCache) {
      if (entry.machineId === machineId && entry.projectId === projectId) this.workspaceSessionCache.delete(key);
    }
    this.setState({ workspacesByProjectId });
  }

  async selectProject(project: Project, target?: WorkspaceSelectionTarget): Promise<WorkspaceSelectionError | undefined> {
    const navigation = target?.navigation ?? this.beginNavigationOperation?.(WORKSPACE_SELECTION_SCOPE);
    if (!this.navigationIsCurrent(navigation) || !workspaceMutationIsCurrent(target)) return;
    this.rememberCurrentWorkspaceSessions();
    const selectionSeq = ++this.selectionSeq;
    const machineId = selectedMachineId(this.getState());
    const errorScope = projectBrowserErrorScope(machineId, project.id);
    // Only a healthy provider resolution may warm navigation. A bare list is
    // not authority and must never hide a failed or changed provider claim.
    const cachedResolution = this.workspaceResolutions.get(machineProjectKey(machineId, project.id));
    const cachedWorkspace = target?.workspaceId === undefined ? undefined
      : cachedResolution?.workspaces.find((workspace) => workspace.id === target.workspaceId);
    this.sessions.clearActiveSession();
    this.setState({ selectedProject: project, workspaceResolution: cachedResolution, selectedWorkspace: undefined, workspaces: cachedWorkspace === undefined ? [] : [...(cachedResolution?.workspaces ?? [])], isLoadingWorkspaces: cachedWorkspace === undefined, ...resetWorkspaceScopedState() });
    const listRequestIsCurrent = this.beginWorkspaceListRequest(project.id, machineId);
    const resolutionRequest = this.api.workspaceResolution(project.id, machineId, target?.signal === undefined ? undefined : { signal: target.signal });
    const cachedSelection = cachedWorkspace === undefined ? undefined
      : this.selectWorkspaceForSelection(cachedWorkspace, { ...target, navigation }, machineId, selectionSeq, resolutionRequest);
    try {
      const resolution = await resolutionRequest;
      const workspaces = [...resolution.workspaces];
      if (!listRequestIsCurrent()) return;
      if (resolution.status !== "degraded") this.rememberWorkspaceResolution(machineId, resolution);
      if (!this.isCurrentProjectSelection(machineId, project.id, selectionSeq)
        || !this.navigationIsCurrent(navigation) || !workspaceMutationIsCurrent(target)) return;
      this.setState({ workspaceResolution: resolution, workspaces, workspacesByProjectId: { ...this.getState().workspacesByProjectId, [project.id]: workspaces }, isLoadingWorkspaces: false });
      if (resolution.status === "degraded") {
        this.workspaceResolutions.delete(machineProjectKey(machineId, project.id));
        this.selectionSeq += 1;
        this.sessions.clearActiveSession();
        this.setState({ selectedWorkspace: undefined, ...resetWorkspaceScopedState() });
        throw workspaceResolutionError(resolution.diagnostics);
      }
      this.onProjectWorkspacesLoaded(machineId, project.id, workspaces);
      const workspace = selectPreferredWorkspace(workspaces, { targetWorkspaceId: target?.workspaceId, latestWorkspaceId: this.workspaceSelection.latestWorkspaceId(machineProjectKey(machineId, project.id)) });
      if (workspace) {
        if (cachedWorkspace?.id === workspace.id && cachedWorkspace.path === workspace.path) {
          if (!sameWorkspaceSnapshot(cachedWorkspace, workspace)) this.setState({ selectedWorkspace: workspace });
          return await cachedSelection;
        }
        return await this.selectWorkspaceForSelection(workspace, { ...target, navigation }, machineId, selectionSeq);
      }
      if (target?.workspaceId !== undefined && target.workspaceId !== "") {
        this.selectionSeq += 1;
        this.sessions.clearActiveSession();
        this.setState({ selectedWorkspace: undefined, ...resetWorkspaceScopedState() });
        const id = target.workspaceId;
        this.browserErrors.reportLocalized(errorScope, () => messages.t("workspaceNotFound", { id }));
        return () => messages.t("workspaceNotFound", { id });
      }
      if (target?.updateUrl !== false && this.navigationIsCurrent(navigation)) this.updateUrl();
    } catch (error) {
      if (this.navigationIsCurrent(navigation)
        && workspaceMutationIsCurrent(target)
        && selectedMachineId(this.getState()) === machineId
        && this.getState().selectedProject?.id === project.id) this.setState({ isLoadingWorkspaces: false });
      if (target?.signal?.aborted !== true) reportProjectWorkspaceError(this.browserErrors, errorScope, error);
      return selectionError(error);
    }
    return undefined;
  }

  async selectWorkspace(workspace: Workspace, target?: WorkspaceSelectionTarget): Promise<WorkspaceSelectionError | undefined> {
    const navigation = target?.navigation ?? this.beginNavigationOperation?.(WORKSPACE_SELECTION_SCOPE);
    if (!this.navigationIsCurrent(navigation) || !workspaceMutationIsCurrent(target)) return;
    this.rememberCurrentWorkspaceSessions();
    return this.selectWorkspaceForSelection(workspace, { ...target, navigation }, selectedMachineId(this.getState()), ++this.selectionSeq);
  }

  private async selectWorkspaceForSelection(workspace: Workspace, target: WorkspaceSelectionTarget, machineId: string, selectionSeq: number, authority?: Promise<WorkspaceProviderResolution>): Promise<WorkspaceSelectionError | undefined> {
    const navigation = target.navigation;
    const isCurrent = () => this.isCurrentWorkspaceSelection(machineId, workspace, selectionSeq)
      && this.navigationIsCurrent(navigation) && workspaceMutationIsCurrent(target);
    if (!this.isCurrentProjectSelection(machineId, workspace.projectId, selectionSeq)) return;
    const errorScope = workspaceBrowserErrorScope(machineId, workspace.projectId, workspace.id);
    this.workspaceSelection.rememberWorkspace({ ...workspace, projectId: machineProjectKey(machineId, workspace.projectId) });
    this.sessions.clearActiveSession();
    const cachedSessions = this.cachedWorkspaceSessions(machineId, workspace);
    this.setState({ selectedWorkspace: workspace, isLoadingWorkspaces: false, ...resetWorkspaceScopedState(), sessions: cachedSessions ?? [] });

    const cachedSession = cachedSessions === undefined ? undefined : this.preferredSession(workspace, cachedSessions, target);
    const cachedSelection = cachedSession === undefined
      ? Promise.resolve()
      : this.sessions.selectSession(cachedSession, { deferChatLoading: authority !== undefined || target.sessionId === undefined, updateUrl: false, navigation });

    try {
      if (authority !== undefined) {
        const resolution = await authority;
        // Cached rows are a provisional projection, never provider admission.
        if (resolution.status === "degraded" || !resolution.workspaces.some((candidate) => candidate.id === workspace.id && candidate.path === workspace.path) || !isCurrent()) return;
      }
      const loadedSessions = target.signal === undefined
        ? await this.loadWorkspaceSessions(workspace, machineId)
        : await this.api.sessions(workspace.path, machineId, { signal: target.signal });
      const sessions = mergeCachedNewSessions(workspace.path, loadedSessions, machineId);
      if (target.signal?.aborted !== true) this.rememberWorkspaceSessions(machineId, workspace, sessions);
      // Superseded reads may warm the cache, but cannot reconcile shared tabs.
      if (!isCurrent()) return;
      this.onWorkspaceSessionsLoaded(machineId, workspace.id, sessions);
      this.setState({ sessions });
      const session = this.preferredSession(workspace, sessions, target);
      if (cachedSession !== undefined && session?.id === cachedSession.id) {
        await cachedSelection;
        if (authority !== undefined && isCurrent()) await this.sessions.selectSession(session, { deferChatLoading: target.sessionId === undefined, updateUrl: false, navigation });
        if (isCurrent() && this.getState().selectedSession?.id === session.id) this.setState({ selectedSession: session });
        if (isCurrent() && target.updateUrl !== false) this.updateUrl();
        return;
      }
      if (cachedSession !== undefined) this.sessions.clearActiveSession();
      if (!isCurrent()) return;
      if (session) await this.sessions.selectSession(session, { deferChatLoading: target.sessionId === undefined, updateUrl: target.updateUrl, navigation });
      else if (target.sessionId !== undefined && target.sessionId !== "") {
        const id = target.sessionId;
        this.browserErrors.reportLocalized(errorScope, () => messages.t("sessionNotFound", { id }));
        return () => messages.t("sessionNotFound", { id });
      }
      else if (target.updateUrl !== false) this.updateUrl();
    } catch (error) {
      if (target.signal?.aborted !== true) reportProjectWorkspaceError(this.browserErrors, errorScope, error);
      return selectionError(error);
    }
    return undefined;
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
    const selectionSeq = this.selectionSeq;
    try {
      const listedSessions = mergeCachedNewSessions(workspace.path, await this.loadWorkspaceSessions(workspace, machineId), machineId);
      this.rememberWorkspaceSessions(machineId, workspace, listedSessions);
      const current = this.getState();
      if (selectionSeq !== this.selectionSeq || selectedMachineId(current) !== machineId || current.selectedProject?.id !== project.id || current.selectedWorkspace?.id !== workspace.id) return;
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

  private rememberWorkspaceResolution(machineId: string, resolution: WorkspaceProviderResolution): void {
    const key = machineProjectKey(machineId, resolution.projectId);
    this.workspaceResolutions.delete(key);
    this.workspaceResolutions.set(key, resolution);
    while (this.workspaceResolutions.size > MAX_CACHED_WORKSPACE_SESSION_LISTS) {
      const oldest = this.workspaceResolutions.keys().next();
      if (oldest.done === true) return;
      this.workspaceResolutions.delete(oldest.value);
    }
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

  async refreshProjectWorkspaces(
    projectId: string,
    machineId = selectedMachineId(this.getState()),
    options?: WorkspaceMutationGuard,
  ): Promise<Workspace[]> {
    return (await this.refreshProjectWorkspaceList(projectId, machineId, options)).workspaces;
  }

  private async refreshProjectWorkspaceList(
    projectId: string,
    machineId: string,
    options?: WorkspaceMutationGuard,
  ): Promise<{ workspaces: Workspace[]; isCurrent: () => boolean }> {
    if (!workspaceMutationIsCurrent(options)) return { workspaces: [], isCurrent: () => false };
    const project = this.getState().projects.find((candidate) => candidate.id === projectId);
    if (project === undefined) throw new ProjectWorkspaceError(() => messages.t("projectNotFound"));
    const isCurrent = this.beginWorkspaceListRequest(projectId, machineId);
    const resolution = options?.signal === undefined
      ? await this.api.workspaceResolution(project.id, machineId)
      : await this.api.workspaceResolution(project.id, machineId, { signal: options.signal });
    const workspaces = [...resolution.workspaces];
    if (isCurrent() && workspaceMutationIsCurrent(options) && selectedMachineId(this.getState()) === machineId) {
      if (this.getState().selectedProject?.id === project.id) this.setState({ workspaceResolution: resolution });
      if (resolution.status === "degraded") throw workspaceResolutionError(resolution.diagnostics);
      this.rememberWorkspaceResolution(machineId, resolution);
      this.applyProjectWorkspaces(project.id, workspaces);
    }
    return { workspaces, isCurrent };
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
    // Explicit project navigation already loads topology and owns selection.
    if (project === undefined || state.isLoadingWorkspaces) return;
    const machineId = selectedMachineId(state);
    // Browser resume and plugin refresh are independent callers. Serializing them keeps
    // an older response from landing last and hiding a newly created worktree.
    await this.topologyRefreshes.request(machineProjectKey(machineId, project.id), async () => {
      if (this.getState().isLoadingWorkspaces) return;
      const listRequestIsCurrent = this.beginWorkspaceListRequest(project.id, machineId);
      try {
        const resolution = await this.api.workspaceResolution(project.id, machineId);
        const current = this.getState();
        if (!listRequestIsCurrent() || selectedMachineId(current) !== machineId || current.selectedProject?.id !== project.id) return;
        this.setState({ workspaceResolution: resolution });
        // A provider outage is not evidence of removal. Automatic hints and
        // reconnects must not replace a previously healthy topology with fallback.
        if (resolution.status === "degraded") {
          throw workspaceResolutionError(resolution.diagnostics);
        }
        this.rememberWorkspaceResolution(machineId, resolution);
        this.applyProjectWorkspaces(project.id, [...resolution.workspaces]);
      } catch (error) {
        this.onBackgroundError(`Failed to refresh workspaces for project ${project.id} on ${machineId}`, error);
      }
    });
  }

  async refreshAfterWorkspaceDeleted(
    projectId: string,
    workspaceId: string,
    machineId = selectedMachineId(this.getState()),
    options?: WorkspaceMutationGuard,
  ): Promise<void> {
    if (!workspaceMutationIsCurrent(options)) return;
    const navigation = this.beginNavigationOperation?.(WORKSPACE_SELECTION_SCOPE);
    const { workspaces, isCurrent } = await this.refreshProjectWorkspaceList(projectId, machineId, options);
    if (!isCurrent() || !this.navigationIsCurrent(navigation) || !workspaceMutationIsCurrent(options)) return;
    const state = this.getState();
    if (selectedMachineId(state) !== machineId || state.selectedProject?.id !== projectId || state.selectedWorkspace?.id !== workspaceId) return;

    const expected = navigationSelection(this.getState(), this.captureNavigation);
    const fallback = selectFallbackWorkspace(workspaces);
    if (this.navigateToWorkspace !== undefined) {
      await this.navigateToWorkspace(fallback, { expected });
    } else if (fallback !== undefined) {
      await this.selectWorkspace(fallback, { ...options, ...(navigation === undefined ? {} : { navigation }) });
    } else if (this.navigationIsCurrent(navigation) && workspaceMutationIsCurrent(options)) {
      this.clearSelection();
    }
  }

  /** Every list writer shares this counter: only the newest request may publish. */
  private beginWorkspaceListRequest(projectId: string, machineId: string): () => boolean {
    const key = machineProjectKey(machineId, projectId);
    const request = (this.workspaceListRequests.get(key) ?? 0) + 1;
    this.workspaceListRequests.set(key, request);
    return () => this.workspaceListRequests.get(key) === request;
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
  private navigationIsCurrent(navigation: NavigationFreshness | undefined): boolean {
    return navigation === undefined || navigation.isCurrent();
  }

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

function navigationSelection(state: ReturnType<GetState>, captureNavigation?: () => NavigationSelection): NavigationSelection {
  return captureNavigation?.() ?? {
    machineId: selectedMachineId(state),
    projectId: state.selectedProject?.id,
    workspaceId: state.selectedWorkspace?.id,
    ...(state.selectedSession === undefined || Reflect.get(state.selectedSession, "clientPendingStart") !== true ? { sessionId: state.selectedSession?.id } : {}),
  };
}

function selectionError(error: unknown): WorkspaceSelectionError {
  return error instanceof ProjectWorkspaceError ? () => String(error) : String(error);
}

function workspaceResolutionError(diagnostics: readonly { message: string }[]): Error {
  const detail = diagnostics.map(({ message }) => message).join("; ");
  return detail ? new Error(detail) : new ProjectWorkspaceError(() => messages.t("degraded"));
}

function workspaceMutationIsCurrent(options: WorkspaceMutationGuard | undefined): boolean {
  return options?.signal?.aborted !== true && options?.isCurrent?.() !== false;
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
