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
import { sessionListKey, WorkspaceSessionLists } from "./workspaceSessionLists";

const WORKSPACE_TOPOLOGY_REFRESH_DEBOUNCE_MS = 50;
const WORKSPACE_SELECTION_SCOPE = ["machine", "project", "workspace", "session"] as const;
const MAX_CACHED_PROJECT_RESOLUTIONS = 100;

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
  private readonly browserErrors: BrowserErrorReporter;
  private readonly topologyRefreshes: TrailingRefreshCoordinator<string>;
  private readonly workspaceListRequests = new Map<string, { machineId: string }>();
  private readonly sessionLists = new WorkspaceSessionLists();
  private readonly projectResolutions = new Map<string, { machineId: string; resolution: WorkspaceProviderResolution }>();
  private selectionSeq = 0;
  private activeSessionListKey: string | undefined;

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
    this.rememberCurrentWorkspaceSessions();
    this.selectionSeq += 1;
    this.activeSessionListKey = undefined;
    this.sessions.clearActiveSession();
    this.setState({ selectedProject: undefined, workspaceResolution: undefined, selectedWorkspace: undefined, workspaces: [], isLoadingWorkspaces: false, ...resetWorkspaceScopedState() });
    if (options?.updateUrl !== false) this.updateUrl();
  }

  forgetProject(projectId: string): void {
    const machineId = selectedMachineId(this.getState());
    this.browserErrors.discard(projectBrowserErrorScope(machineId, projectId));
    const key = machineProjectKey(machineId, projectId);
    this.workspaceSelection.forgetProject(key);
    this.sessionLists.forgetProject(machineId, projectId);
    this.projectResolutions.delete(key);
    this.workspaceListRequests.delete(key);
    if (this.getState().selectedProject?.id === projectId) {
      this.selectionSeq += 1;
      this.activeSessionListKey = undefined;
    }
    const workspacesByProjectId = Object.fromEntries(Object.entries(this.getState().workspacesByProjectId).filter(([candidate]) => candidate !== projectId));
    this.setState({ workspacesByProjectId });
  }

  forgetMachine(machineId: string): void {
    this.sessionLists.forgetMachine(machineId);
    for (const [key, entry] of this.projectResolutions) {
      if (entry.machineId !== machineId) continue;
      this.projectResolutions.delete(key);
      this.workspaceSelection.forgetProject(key);
    }
    for (const [key, request] of this.workspaceListRequests) {
      if (request.machineId === machineId) this.workspaceListRequests.delete(key);
    }
    if (selectedMachineId(this.getState()) === machineId) {
      this.selectionSeq += 1;
      this.activeSessionListKey = undefined;
    }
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
    const cachedResolution = this.projectResolutions.get(machineProjectKey(machineId, project.id))?.resolution;
    const cachedWorkspace = target?.workspaceId === undefined ? undefined
      : cachedResolution?.workspaces.find((workspace) => workspace.id === target.workspaceId);
    this.activeSessionListKey = undefined;
    this.sessions.clearActiveSession();
    this.setState({
      selectedProject: project,
      workspaceResolution: cachedWorkspace === undefined ? undefined : cachedResolution,
      selectedWorkspace: undefined,
      workspaces: cachedWorkspace === undefined ? [] : [...(cachedResolution?.workspaces ?? [])],
      isLoadingWorkspaces: cachedWorkspace === undefined,
      ...resetWorkspaceScopedState(),
    });
    const listRequestIsCurrent = this.beginWorkspaceListRequest(project.id, machineId);
    const resolutionRequest = target?.signal === undefined
      ? this.api.workspaceResolution(project.id, machineId)
      : this.api.workspaceResolution(project.id, machineId, { signal: target.signal });
    const cachedSelection = cachedWorkspace === undefined ? undefined
      : this.selectWorkspaceForSelection(cachedWorkspace, {
        ...target, navigation, isCurrent: () => listRequestIsCurrent() && workspaceMutationIsCurrent(target),
      }, machineId, selectionSeq, resolutionRequest);
    try {
      const resolution = await resolutionRequest;
      const workspaces = [...resolution.workspaces];
      if (!listRequestIsCurrent()) return;
      if (resolution.status === "degraded") this.projectResolutions.delete(machineProjectKey(machineId, project.id));
      else this.rememberProjectResolution(machineId, resolution);
      if (!this.isCurrentProjectSelection(machineId, project.id, selectionSeq)
        || !this.navigationIsCurrent(navigation) || !workspaceMutationIsCurrent(target)) return;
      this.setState({ workspaceResolution: resolution, workspaces, workspacesByProjectId: { ...this.getState().workspacesByProjectId, [project.id]: workspaces }, isLoadingWorkspaces: false });
      if (resolution.status === "degraded") {
        this.selectionSeq += 1;
        this.activeSessionListKey = undefined;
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
        // Provider authority may replace the optimistic destination; retire its consumer.
        const nextSelection = cachedWorkspace === undefined ? selectionSeq : ++this.selectionSeq;
        return await this.selectWorkspaceForSelection(workspace, { ...target, navigation }, machineId, nextSelection);
      }
      if (cachedWorkspace !== undefined || (target?.workspaceId !== undefined && target.workspaceId !== "")) {
        this.selectionSeq += 1;
        this.activeSessionListKey = undefined;
        this.sessions.clearActiveSession();
        this.setState({ selectedWorkspace: undefined, ...resetWorkspaceScopedState() });
      }
      if (target?.workspaceId !== undefined && target.workspaceId !== "") {
        const id = target.workspaceId;
        this.browserErrors.reportLocalized(errorScope, () => messages.t("workspaceNotFound", { id }));
        return () => messages.t("workspaceNotFound", { id });
      }
      if (target?.updateUrl !== false && this.navigationIsCurrent(navigation)) this.updateUrl();
    } catch (error) {
      if (this.isCurrentProjectSelection(machineId, project.id, selectionSeq)
        && this.navigationIsCurrent(navigation)
        && workspaceMutationIsCurrent(target)) this.setState({ isLoadingWorkspaces: false });
      if (listRequestIsCurrent() && target?.signal?.aborted !== true) reportProjectWorkspaceError(this.browserErrors, errorScope, error);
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

  private async selectWorkspaceForSelection(
    workspace: Workspace,
    target: WorkspaceSelectionTarget,
    machineId: string,
    selectionSeq: number,
    authority?: Promise<WorkspaceProviderResolution>,
  ): Promise<WorkspaceSelectionError | undefined> {
    const navigation = target.navigation;
    const isCurrent = () => this.isCurrentWorkspaceSelection(machineId, workspace, selectionSeq)
      && this.navigationIsCurrent(navigation) && workspaceMutationIsCurrent(target);
    if (!this.isCurrentProjectSelection(machineId, workspace.projectId, selectionSeq)) return;
    const errorScope = workspaceBrowserErrorScope(machineId, workspace.projectId, workspace.id);
    this.workspaceSelection.rememberWorkspace({ ...workspace, projectId: machineProjectKey(machineId, workspace.projectId) });
    const cachedSessions = this.sessionLists.cached(machineId, workspace);
    this.activeSessionListKey = cachedSessions === undefined ? undefined : sessionListKey(machineId, workspace);
    this.sessions.clearActiveSession();
    this.setState({ selectedWorkspace: workspace, isLoadingWorkspaces: false, ...resetWorkspaceScopedState(), sessions: cachedSessions ?? [], isLoadingSessions: cachedSessions === undefined });
    const selectionOptions = { deferChatLoading: true, updateUrl: target.updateUrl, ...(navigation === undefined ? {} : { navigation }) };
    let requestIsCurrent = () => true;
    let providerAdmitted = authority === undefined;
    try {
      const cachedSession = cachedSessions === undefined ? undefined : this.preferredSession(workspace, cachedSessions, target);
      // Publishing a fallback session URL here would retire the caller's freshness
      // token before revalidation. Restore the row now, publish once it settles.
      const cachedSelection = cachedSession === undefined ? Promise.resolve()
        : this.sessions.selectSession(cachedSession, { ...selectionOptions, updateUrl: false });
      // Join an already admitted read without starting a provisional workspace read.
      const pendingLoad = authority === undefined ? undefined : this.sessionLists.pending(machineId, workspace, target.signal);
      const pendingResult = pendingLoad?.promise.then((sessions) => ({ sessions }), (error: unknown) => ({ error }));
      if (pendingLoad !== undefined) requestIsCurrent = pendingLoad.isCurrent;
      if (authority !== undefined) {
        const resolution = await authority;
        // Cached rows are a provisional projection, never provider admission.
        if (resolution.status === "degraded" || !resolution.workspaces.some((candidate) => candidate.id === workspace.id && candidate.path === workspace.path) || !isCurrent()) return;
        providerAdmitted = true;
      }
      const load = pendingLoad ?? this.sessionLists.load(machineId, workspace,
        async () => mergeCachedNewSessions(workspace.path, await this.api.sessions(workspace.path, machineId), machineId), target.signal);
      requestIsCurrent = load.isCurrent;
      const [result] = await Promise.all([pendingResult ?? load.promise.then((sessions) => ({ sessions })), cachedSelection]);
      if ("error" in result) throw result.error instanceof Error ? result.error : new Error(String(result.error), { cause: result.error });
      const { sessions } = result;
      // Superseded reads may warm the cache, but cannot reconcile shared tabs.
      if (!load.isCurrent() || !isCurrent()) return;
      this.activeSessionListKey = sessionListKey(machineId, workspace);
      this.onWorkspaceSessionsLoaded(machineId, workspace.id, sessions);
      this.setState({ sessions, isLoadingSessions: false });
      if (cachedSession !== undefined) {
        // A deliberate session change while revalidating owns its selection.
        if (this.getState().selectedSession?.id !== cachedSession.id) return;
        const refreshed = sessions.find((session) => session.id === cachedSession.id);
        if (refreshed !== undefined) {
          if (isCurrent() && this.getState().selectedSession?.id === refreshed.id) this.setState({ selectedSession: refreshed });
          if (isCurrent() && target.updateUrl !== false) this.updateUrl();
          return;
        }
        this.sessions.clearActiveSession();
      }
      const session = this.preferredSession(workspace, sessions, target);
      if (!isCurrent()) return;
      if (session) await this.sessions.selectSession(session, selectionOptions);
      else if (target.sessionId !== undefined && target.sessionId !== "") {
        const id = target.sessionId;
        this.browserErrors.reportLocalized(errorScope, () => messages.t("sessionNotFound", { id }));
        return () => messages.t("sessionNotFound", { id });
      }
      else if (target.updateUrl !== false) this.updateUrl();
    } catch (error) {
      if (requestIsCurrent() && workspaceMutationIsCurrent(target)) reportProjectWorkspaceError(this.browserErrors, errorScope, error);
      if (providerAdmitted && requestIsCurrent() && isCurrent() && cachedSessions !== undefined && target.updateUrl !== false) this.updateUrl();
      return selectionError(error);
    } finally {
      // A newer selection owns the indicator even if this request finishes last.
      if (this.isCurrentWorkspaceSelection(machineId, workspace, selectionSeq) && this.getState().isLoadingSessions) {
        this.setState({ isLoadingSessions: false });
      }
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
      && this.getState().selectedWorkspace?.id === workspace.id
      && this.getState().selectedWorkspace?.path === workspace.path;
  }

  private rememberCurrentWorkspaceSessions(): void {
    const state = this.getState();
    const workspace = state.selectedWorkspace;
    const machineId = selectedMachineId(state);
    if (workspace === undefined || this.activeSessionListKey !== sessionListKey(machineId, workspace)
      || !this.sessionLists.has(machineId, workspace)) return;
    this.sessionLists.remember(machineId, workspace, state.sessions);
  }

  /** Refresh the selected workspace's list without resetting workspace tools or the active session. */
  async refreshSelectedWorkspaceSessions(): Promise<void> {
    const state = this.getState();
    const workspace = state.selectedWorkspace;
    const project = state.selectedProject;
    if (workspace === undefined || project?.id !== workspace.projectId) return;
    const machineId = selectedMachineId(state);
    const selectionSeq = this.selectionSeq;
    const load = this.sessionLists.load(machineId, workspace,
      async () => mergeCachedNewSessions(workspace.path, await this.api.sessions(workspace.path, machineId), machineId));
    try {
      const listedSessions = await load.promise;
      if (!load.isCurrent() || !this.isCurrentWorkspaceSelection(machineId, workspace, selectionSeq)) return;
      this.activeSessionListKey = sessionListKey(machineId, workspace);
      this.onWorkspaceSessionsLoaded(machineId, workspace.id, listedSessions);
      const selected = this.getState().selectedSession;
      const refreshedSelected = selected === undefined ? undefined : listedSessions.find((session) => session.id === selected.id);
      this.setState({ sessions: listedSessions, ...(refreshedSelected === undefined ? {} : { selectedSession: refreshedSelected }) });
    } catch (error) {
      if (load.isCurrent() && this.isCurrentWorkspaceSelection(machineId, workspace, selectionSeq)) {
        this.onBackgroundError(`Failed to refresh sessions for workspace ${workspace.id} on ${machineId}`, error);
      }
    }
  }

  private rememberProjectResolution(machineId: string, resolution: WorkspaceProviderResolution): void {
    const key = machineProjectKey(machineId, resolution.projectId);
    this.projectResolutions.delete(key);
    this.projectResolutions.set(key, { machineId, resolution });
    while (this.projectResolutions.size > MAX_CACHED_PROJECT_RESOLUTIONS) {
      const oldest = this.projectResolutions.keys().next();
      if (oldest.done === true) break;
      this.projectResolutions.delete(oldest.value);
    }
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
      this.rememberProjectResolution(machineId, resolution);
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
        this.rememberProjectResolution(machineId, resolution);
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
    // A completed run can be rediscovered after the worktree has been recreated.
    if (workspaces.some((workspace) => workspace.id === workspaceId)) return;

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

  /** Every topology writer shares this token; invalidation cannot revive an old request. */
  private beginWorkspaceListRequest(projectId: string, machineId: string): () => boolean {
    const key = machineProjectKey(machineId, projectId);
    const request = { machineId };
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

  private navigationIsCurrent(navigation: NavigationFreshness | undefined): boolean {
    return navigation === undefined || navigation.isCurrent();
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
