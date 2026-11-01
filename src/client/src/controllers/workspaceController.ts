import { api as defaultApi, type Project, type Workspace, type WorkspaceProviderResolution } from "../api";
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
    const cachedSelection = cachedWorkspace === undefined ? undefined
      : this.selectWorkspaceForSelection(cachedWorkspace, { ...target, updateUrl: false }, machineId, selectionSeq, navigation);
    const listRequestIsCurrent = this.beginWorkspaceListRequest(project.id, machineId);
    try {
      const resolution = target?.signal === undefined
        ? await this.api.workspaceResolution(project.id, machineId)
        : await this.api.workspaceResolution(project.id, machineId, { signal: target.signal });
      const workspaces = [...resolution.workspaces];
      if (!listRequestIsCurrent()
        || selectionSeq !== this.selectionSeq
        || !this.navigationIsCurrent(navigation)
        || !workspaceMutationIsCurrent(target)
        || selectedMachineId(this.getState()) !== machineId
        || this.getState().selectedProject?.id !== project.id) return await cachedSelection;
      this.setState({ workspaceResolution: resolution, workspaces, workspacesByProjectId: { ...this.getState().workspacesByProjectId, [project.id]: workspaces }, isLoadingWorkspaces: false });
      if (resolution.status === "degraded") {
        this.projectResolutions.delete(machineProjectKey(machineId, project.id));
        if (cachedWorkspace !== undefined) {
          this.selectionSeq += 1;
          this.activeSessionListKey = undefined;
          this.sessions.clearActiveSession();
          this.setState({ selectedWorkspace: undefined, ...resetWorkspaceScopedState() });
        }
        throw workspaceResolutionError(resolution.diagnostics);
      }
      this.rememberProjectResolution(machineId, resolution);
      const workspace = selectPreferredWorkspace(workspaces, { targetWorkspaceId: target?.workspaceId, latestWorkspaceId: this.workspaceSelection.latestWorkspaceId(machineProjectKey(machineId, project.id)) });
      if (workspace) {
        if (cachedWorkspace?.id === workspace.id && cachedWorkspace.path === workspace.path) {
          this.setState({ selectedWorkspace: workspace });
          const error = await cachedSelection;
          if (selectionSeq === this.selectionSeq && this.navigationIsCurrent(navigation)
            && workspaceMutationIsCurrent(target) && target?.updateUrl !== false) this.updateUrl();
          return error;
        }
        // Provider authority may replace the optimistic destination; retire its consumer.
        const nextSelection = cachedWorkspace === undefined ? selectionSeq : ++this.selectionSeq;
        return await this.selectWorkspaceForSelection(workspace, target, machineId, nextSelection, navigation);
      }
      if (cachedWorkspace !== undefined) {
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
      if (selectionSeq === this.selectionSeq
        && this.navigationIsCurrent(navigation)
        && workspaceMutationIsCurrent(target)
        && selectedMachineId(this.getState()) === machineId
        && this.getState().selectedProject?.id === project.id) this.setState({ isLoadingWorkspaces: false });
      if (listRequestIsCurrent() && target?.signal?.aborted !== true) reportProjectWorkspaceError(this.browserErrors, errorScope, error);
      return selectionError(error);
    }
    return undefined;
  }

  async selectWorkspace(workspace: Workspace, target?: WorkspaceSelectionTarget): Promise<WorkspaceSelectionError | undefined> {
    const navigation = target?.navigation ?? this.beginNavigationOperation?.(WORKSPACE_SELECTION_SCOPE);
    if (!this.navigationIsCurrent(navigation) || !workspaceMutationIsCurrent(target)) return;
    this.rememberCurrentWorkspaceSessions();
    return this.selectWorkspaceForSelection(workspace, target, selectedMachineId(this.getState()), ++this.selectionSeq, navigation);
  }

  private async selectWorkspaceForSelection(
    workspace: Workspace,
    target: WorkspaceSelectionTarget | undefined,
    machineId: string,
    selectionSeq: number,
    navigation: NavigationFreshness | undefined,
  ): Promise<WorkspaceSelectionError | undefined> {
    const errorScope = workspaceBrowserErrorScope(machineId, workspace.projectId, workspace.id);
    this.workspaceSelection.rememberWorkspace({ ...workspace, projectId: machineProjectKey(machineId, workspace.projectId) });
    const cachedSessions = this.sessionLists.cached(machineId, workspace);
    this.activeSessionListKey = cachedSessions === undefined ? undefined : sessionListKey(machineId, workspace);
    this.sessions.clearActiveSession();
    this.setState({ selectedWorkspace: workspace, isLoadingWorkspaces: false, ...resetWorkspaceScopedState(), sessions: cachedSessions ?? [] });
    const isCurrent = () => selectionSeq === this.selectionSeq
      && this.navigationIsCurrent(navigation)
      && workspaceMutationIsCurrent(target)
      && selectedMachineId(this.getState()) === machineId
      && this.getState().selectedProject?.id === workspace.projectId
      && this.getState().selectedWorkspace?.id === workspace.id
      && this.getState().selectedWorkspace?.path === workspace.path;
    const selectionOptions = { deferChatLoading: true, updateUrl: target?.updateUrl, ...(navigation === undefined ? {} : { navigation }) };
    let requestIsCurrent = () => true;
    try {
      const cachedSession = cachedSessions === undefined ? undefined
        : this.sessions.preferredSession(workspace.path, cachedSessions, target?.sessionId);
      // Publishing a fallback session URL here would retire the caller's freshness
      // token before revalidation. Restore the row now, publish once it settles.
      const cachedSelection = cachedSession === undefined ? Promise.resolve()
        : this.sessions.selectSession(cachedSession, { ...selectionOptions, updateUrl: false });
      const load = this.sessionLists.load(machineId, workspace,
        async () => mergeCachedNewSessions(workspace.path, await this.api.sessions(workspace.path, machineId), machineId), target?.signal);
      requestIsCurrent = load.isCurrent;
      const [sessions] = await Promise.all([load.promise, cachedSelection]);
      if (!load.isCurrent() || !isCurrent()) return;
      this.activeSessionListKey = sessionListKey(machineId, workspace);
      this.setState({ sessions });
      if (cachedSession !== undefined) {
        const refreshed = sessions.find((session) => session.id === cachedSession.id);
        if (refreshed !== undefined) {
          if (this.getState().selectedSession?.id === refreshed.id) this.setState({ selectedSession: refreshed });
          if (target?.updateUrl !== false) this.updateUrl();
          return;
        }
        // A deliberate session change while revalidating owns its selection.
        if (this.getState().selectedSession?.id !== cachedSession.id) return;
        this.sessions.clearActiveSession();
      }
      const session = this.sessions.preferredSession(workspace.path, sessions, target?.sessionId);
      if (!isCurrent()) return;
      if (session) await this.sessions.selectSession(session, selectionOptions);
      else if (target?.sessionId !== undefined && target.sessionId !== "") {
        const id = target.sessionId;
        this.browserErrors.reportLocalized(errorScope, () => messages.t("sessionNotFound", { id }));
        return () => messages.t("sessionNotFound", { id });
      }
      else if (target?.updateUrl !== false) this.updateUrl();
    } catch (error) {
      if (requestIsCurrent() && target?.signal?.aborted !== true) reportProjectWorkspaceError(this.browserErrors, errorScope, error);
      if (requestIsCurrent() && isCurrent() && cachedSessions !== undefined && target?.updateUrl !== false) this.updateUrl();
      return selectionError(error);
    }
    return undefined;
  }

  private rememberCurrentWorkspaceSessions(): void {
    const state = this.getState();
    const workspace = state.selectedWorkspace;
    const machineId = selectedMachineId(state);
    if (workspace === undefined || this.activeSessionListKey !== sessionListKey(machineId, workspace)
      || !this.sessionLists.has(machineId, workspace)) return;
    this.sessionLists.remember(machineId, workspace, state.sessions);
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
   * Deliberately never routes through `selectWorkspace`: that has no already-selected
   * guard, so re-picking the same workspace would still call `clearActiveSession()` and
   * `resetWorkspaceScopedState()`, closing the session socket and blanking chat, file
   * tree, plugin-owned panel state, and terminal selection. Callers run this on every browser resume,
   * so applying the list through `applyProjectWorkspaces` alone is the invariant.
   *
   * If the selected workspace disappeared, the selection is left alone: the user is
   * working there and the existing deletion path owns recovery.
   */
  async refreshSelectedProjectTopology(): Promise<void> {
    const state = this.getState();
    const project = state.selectedProject;
    // Explicit project navigation already loads topology and owns selection.
    if (project === undefined || state.isLoadingWorkspaces) return;
    const machineId = selectedMachineId(state);
    // Callers are independent (browser resume and the plugin-facing app refresh), so two
    // refreshes for the same machine+project can overlap. Sharing one request keeps a slow
    // earlier response from landing last and overwriting a newer list, which would make a
    // just-created worktree disappear again.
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
    const workspacesByProjectId = { ...state.workspacesByProjectId, [projectId]: workspaces };
    if (state.selectedProject?.id !== projectId) {
      this.setState({ workspacesByProjectId });
      return;
    }
    this.setState({ workspaces, workspacesByProjectId, ...this.refreshedSelection(state.selectedWorkspace, workspaces) });
  }

  /**
   * Re-points `selectedWorkspace` at its refreshed entry when any browser-visible field changed
   * outside PI WEB (owner metadata, effective config, a branch switch, and so on), so the
   * workspace list and surfaces reading the selection cannot disagree. Keyed by id, so
   * this never changes *which* workspace is selected and never triggers the session/terminal
   * teardown in `handleWorkspaceChange`. Returns nothing when the entry is gone or unchanged,
   * so an unchanged refresh does not churn object identity into state.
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

