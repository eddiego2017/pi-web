import type { AppState } from "./appState";
import { tabsApi, type AppTabDto, type AppTabsReplaceRequest, type AppTabsReplaceResponse, type AppTabsSnapshot, type SessionActivity, type SessionInfo, type SessionStatus } from "./api";
import { machineNavigationSnapshotFromState, type MachineNavigationSnapshot } from "./controllers/machineNavigationMemory";
import { PersistentValueMap, parseStoredString } from "./controllers/sessionStorageMemory";
import { LOCAL_MACHINE_ID } from "./machineKeys";
import { isSessionActive } from "../../shared/activity";
import { normalizeContributionQueryRecord, type ContributionQueryRecord } from "./namespacedQueryArgs";
import { parseMainView, type ParsedAppRoute } from "./route";

export interface AppTab extends Omit<AppTabDto, "navigation"> {
  navigation: MachineNavigationSnapshot;
}

export type AppTabLocation = Omit<AppTab, "id">;
export type AppTabSignal = "active" | "sending" | "error";

export interface AppTabsState {
  tabs: AppTab[];
  activeTabId: string;
}

export interface CloseAppTabResult extends AppTabsState {
  nextTab?: AppTab | undefined;
}

export interface AppTabsApi {
  snapshot(): Promise<AppTabsSnapshot>;
  replace(request: AppTabsReplaceRequest): Promise<AppTabsReplaceResponse>;
}

export interface AppTabStoreOptions {
  api?: AppTabsApi | undefined;
  createId?: (() => string) | undefined;
  onRemoteChange?: ((state: AppTabsState) => void) | undefined;
  onBackgroundError?: ((error: unknown) => void) | undefined;
  activeTabMemory?: Pick<PersistentValueMap<string>, "get" | "set"> | undefined;
}

const activeTabMemoryKey = "active";

type TabMutation = (tabs: readonly AppTab[]) => AppTab[];

/**
 * In-memory browser projection of the daemon-owned shared tab list.
 *
 * The daemon stores no active tab: `activeTabId` belongs to this browser
 * window. List mutations are optimistic. If another device wins the CAS race,
 * pending mutations are replayed over its authoritative snapshot.
 */
export class AppTabStore {
  private readonly api: AppTabsApi;
  private readonly createId: () => string;
  private readonly onRemoteChange: (state: AppTabsState) => void;
  private readonly onBackgroundError: (error: unknown) => void;
  private readonly activeTabMemory: Pick<PersistentValueMap<string>, "get" | "set">;
  private serverTabs: AppTab[] = [];
  private tabs: AppTab[] = [];
  private activeTabId: string | undefined;
  private epoch = "";
  private readonly retiredEpochs = new Set<string>();
  private revision = 0;
  private requestSequence = 0;
  private installedRequestSequence = 0;
  private loaded = false;
  private pending: TabMutation[] = [];
  private syncPromise: Promise<void> | undefined;
  private syncScheduled = false;
  private refreshQueued = false;

  constructor(options: AppTabStoreOptions = {}) {
    this.api = options.api ?? tabsApi;
    this.createId = options.createId ?? createAppTabId;
    this.onRemoteChange = options.onRemoteChange ?? (() => undefined);
    this.onBackgroundError = options.onBackgroundError ?? (() => undefined);
    this.activeTabMemory = options.activeTabMemory ?? new PersistentValueMap("pi-web:active-app-tab:v1", parseStoredString);
  }

  rememberedActiveTabId(): string | undefined {
    return this.activeTabMemory.get(activeTabMemoryKey);
  }

  private setActiveTabId(id: string): void {
    this.activeTabId = id;
    if (id !== "" && id !== this.rememberedActiveTabId()) this.activeTabMemory.set(activeTabMemoryKey, id);
  }

  state(): AppTabsState {
    return cloneAppTabsState(this.tabs, this.activeTabId ?? "");
  }

  async refresh(): Promise<AppTabsState> {
    if (this.syncPromise !== undefined || this.syncScheduled) {
      this.refreshQueued = true;
      return this.state();
    }
    const before = this.state();
    const requestSequence = ++this.requestSequence;
    const snapshot = await this.api.snapshot();
    this.installServerSnapshot(snapshot, requestSequence);
    this.notifyIfChanged(before);
    this.scheduleSync();
    return this.state();
  }

  create(location: AppTabLocation, options?: { activate?: boolean }): AppTabsState {
    const tab = { ...cloneAppTabLocation(location), id: this.uniqueId() };
    if (options?.activate !== false) this.setActiveTabId(tab.id);
    return this.mutate((tabs) => [...tabs, cloneAppTab(tab)]);
  }

  replaceActive(location: AppTabLocation): AppTabsState {
    const previous = this.tabs.find((tab) => tab.id === this.activeTabId);
    if (previous === undefined) return this.create(location);
    const replacement = { ...cloneAppTabLocation(location), id: previous.id };
    // A stale capture must not undo a remote retarget when it is replayed on CAS conflict.
    return this.mutate((tabs) => tabs.map((tab) => tab.id === previous.id && sameAppTabDestination(tab, previous)
      ? cloneAppTab(replacement) : cloneAppTab(tab)));
  }

  activate(tabId: string): AppTabsState {
    if (tabId === "" || this.tabs.some((tab) => tab.id === tabId)) this.setActiveTabId(tabId);
    return this.state();
  }

  close(tabId: string): CloseAppTabResult {
    const closedIndex = this.tabs.findIndex((tab) => tab.id === tabId);
    if (closedIndex < 0) return this.state();
    const wasActive = tabId === this.activeTabId;
    const remaining = this.tabs.filter((tab) => tab.id !== tabId);
    const nextTab = wasActive ? remaining[closedIndex] ?? remaining[closedIndex - 1] : undefined;
    if (wasActive) this.setActiveTabId(nextTab?.id ?? "");
    const state = this.mutate((tabs) => tabs.filter((tab) => tab.id !== tabId).map(cloneAppTab));
    return { ...state, ...(nextTab === undefined ? {} : { nextTab: cloneAppTab(nextTab) }) };
  }

  updateSession(machineId: string, sessionId: string, patch: Pick<Partial<AppTab>, "sessionName" | "sessionPath" | "firstMessage" | "archived" | "unavailable">): AppTabsState {
    return this.mutate((tabs) => tabs.map((tab) => tab.machineId === machineId && tab.sessionId === sessionId
      ? { ...cloneAppTab(tab), ...patch }
      : cloneAppTab(tab)));
  }

  replaceSession(machineId: string, previousSessionId: string, session: SessionInfo): AppTabsState {
    return this.mutate((tabs) => tabs.map((tab) => {
      if (tab.machineId !== machineId || tab.sessionId !== previousSessionId) return cloneAppTab(tab);
      return {
        ...cloneAppTab(tab),
        ...sessionInfoPatch(session),
        sessionId: session.id,
        unavailable: undefined,
        navigation: { ...cloneNavigation(tab.navigation), sessionId: session.id },
      };
    }));
  }

  reconcileWorkspaceSessions(machineId: string, workspaceId: string, sessions: readonly SessionInfo[]): AppTabsState {
    const sessionsById = new Map(sessions.map((session) => [session.id, session]));
    return this.mutate((tabs) => tabs.map((tab) => {
      if (tab.machineId !== machineId || tab.workspaceId !== workspaceId || tab.sessionId === undefined) return cloneAppTab(tab);
      const session = sessionsById.get(tab.sessionId);
      if (session === undefined) return tab.unavailable === true ? cloneAppTab(tab) : { ...cloneAppTab(tab), unavailable: true };
      return { ...cloneAppTab(tab), ...sessionInfoPatch(session), unavailable: undefined };
    }));
  }

  reconcileProjectWorkspaces(machineId: string, projectId: string, workspaces: readonly { id: string; label: string; path: string }[]): AppTabsState {
    const workspacesById = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
    return this.mutate((tabs) => tabs.map((tab) => {
      if (tab.machineId !== machineId || tab.projectId !== projectId || tab.workspaceId === undefined) return cloneAppTab(tab);
      const workspace = workspacesById.get(tab.workspaceId);
      if (workspace === undefined) return tab.unavailable === true ? cloneAppTab(tab) : { ...cloneAppTab(tab), unavailable: true };
      return {
        ...cloneAppTab(tab),
        workspaceLabel: workspace.label,
        workspacePath: workspace.path,
        unavailable: tab.sessionId === undefined ? undefined : tab.unavailable,
      };
    }));
  }

  replaceAll(location: AppTabLocation): AppTabsState {
    const tab = { ...cloneAppTabLocation(location), id: this.uniqueId() };
    this.setActiveTabId(tab.id);
    return this.mutate(() => [cloneAppTab(tab)]);
  }

  markSessionsUnavailable(machineId: string, sessionIds: ReadonlySet<string>): AppTabsState {
    return this.markUnavailable((tab) => tab.machineId === machineId && tab.sessionId !== undefined && sessionIds.has(tab.sessionId));
  }

  markProjectUnavailable(machineId: string, projectId: string): AppTabsState {
    return this.markUnavailable((tab) => tab.machineId === machineId && tab.projectId === projectId);
  }

  markWorkspaceUnavailable(machineId: string, workspaceId: string): AppTabsState {
    return this.markUnavailable((tab) => tab.machineId === machineId && tab.workspaceId === workspaceId);
  }

  markMissingMachinesUnavailable(machineIds: ReadonlySet<string>): AppTabsState {
    return this.markUnavailable((tab) => !machineIds.has(tab.machineId));
  }

  private markUnavailable(predicate: (tab: AppTab) => boolean): AppTabsState {
    return this.mutate((tabs) => tabs.map((tab) => predicate(tab) && tab.unavailable !== true
      ? { ...cloneAppTab(tab), unavailable: true }
      : cloneAppTab(tab)));
  }

  private mutate(mutation: TabMutation): AppTabsState {
    const next = mutation(this.tabs);
    if (tabsEqual(next, this.tabs)) return this.state();
    this.pending.push(mutation);
    this.tabs = next;
    this.scheduleSync();
    return this.state();
  }

  private installServerSnapshot(snapshot: AppTabsSnapshot, requestSequence: number, acknowledgedCount = 0): void {
    // Revisions order snapshots only within an epoch. Request order also keeps
    // a late read from joining an obsolete daemon after a newer read or write.
    if (requestSequence < this.installedRequestSequence || this.retiredEpochs.has(snapshot.epoch)) return;
    if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0) return;
    if (snapshot.epoch === this.epoch && snapshot.revision < this.revision) return;
    if (snapshot.epoch !== this.epoch && this.epoch !== "") this.retiredEpochs.add(this.epoch);
    this.installedRequestSequence = requestSequence;
    this.pending.splice(0, acknowledgedCount);
    this.epoch = snapshot.epoch;
    this.revision = snapshot.revision;
    this.serverTabs = snapshot.tabs.map(parseServerTab).filter((tab): tab is AppTab => tab !== undefined);
    this.tabs = this.pending.reduce((tabs, mutation) => mutation(tabs), this.serverTabs.map(cloneAppTab));
    if (this.activeTabId === undefined) {
      const rememberedId = this.rememberedActiveTabId();
      // Let the app decide whether the URL selects this tab before persisting a fallback.
      this.activeTabId = this.tabs.find((tab) => tab.id === rememberedId)?.id ?? this.tabs[0]?.id ?? "";
    } else if (this.activeTabId !== "" && !this.tabs.some((tab) => tab.id === this.activeTabId)) {
      this.setActiveTabId("");
    }
    this.loaded = true;
  }

  private scheduleSync(): void {
    if (!this.loaded || this.pending.length === 0 || this.syncPromise !== undefined || this.syncScheduled) return;
    this.syncScheduled = true;
    queueMicrotask(() => {
      this.syncScheduled = false;
      if (this.pending.length === 0 || this.syncPromise !== undefined) return;
      const sync = this.syncPending();
      this.syncPromise = sync;
      void sync.then(() => {
        if (this.syncPromise === sync) this.syncPromise = undefined;
        if (this.pending.length > 0) this.scheduleSync();
        else if (this.refreshQueued) {
          this.refreshQueued = false;
          void this.refresh().catch(this.onBackgroundError);
        }
      }).catch((error: unknown) => {
        if (this.syncPromise === sync) this.syncPromise = undefined;
        this.onBackgroundError(error);
      });
    });
  }

  private async syncPending(): Promise<void> {
    while (this.pending.length > 0) {
      const sentCount = this.pending.length;
      const requestSequence = ++this.requestSequence;
      const response = await this.api.replace({ baseEpoch: this.epoch, baseRevision: this.revision, tabs: this.tabs.map(cloneAppTab) });
      const before = this.state();
      this.installServerSnapshot(response, requestSequence, response.accepted ? sentCount : 0);
      this.notifyIfChanged(before);
    }
  }

  private notifyIfChanged(before: AppTabsState): void {
    const after = this.state();
    if (!tabsEqual(before.tabs, after.tabs) || before.activeTabId !== after.activeTabId) this.onRemoteChange(after);
  }

  private uniqueId(): string {
    let id = this.createId();
    while (id === "" || this.tabs.some((tab) => tab.id === id)) id = this.createId();
    return id;
  }
}

export function appTabLocationFromState(state: AppState, session: SessionInfo | null = state.selectedSession ?? null, contributionQuery: Readonly<ContributionQueryRecord> = {}): AppTabLocation {
  const machineId = state.selectedMachine?.id ?? LOCAL_MACHINE_ID;
  const navigation = machineNavigationSnapshotFromState(state, contributionQuery);
  navigation.sessionId = session?.id;
  return {
    machineId,
    machineName: state.selectedMachine?.name ?? "local",
    projectId: state.selectedProject?.id,
    projectName: state.selectedProject?.name,
    workspaceId: state.selectedWorkspace?.id,
    workspaceLabel: state.selectedWorkspace?.label,
    workspacePath: state.selectedWorkspace?.path,
    sessionId: session?.id,
    sessionPath: session?.path,
    sessionName: session?.name,
    firstMessage: session?.firstMessage,
    archived: session?.archived,
    navigation,
  };
}

export function blankAppTabLocationFromState(state: AppState, contributionQuery: Readonly<ContributionQueryRecord> = {}): AppTabLocation {
  const location = appTabLocationFromState(state, null, contributionQuery);
  return {
    ...location,
    navigation: { ...location.navigation, sessionId: undefined, view: "chat", surface: cloneSurface(location.navigation.surface) },
  };
}

export function appTabLabel(tab: Pick<AppTab, "sessionName" | "firstMessage" | "sessionId">): string {
  if (tab.sessionId === undefined) return "New tab";
  const name = tab.sessionName?.trim();
  if (name !== undefined && name !== "") return name;
  const firstMessage = tab.firstMessage?.trim() ?? "";
  return firstMessage === "" ? tab.sessionId.slice(0, 8) : firstMessage;
}

export function appTabContext(tab: Pick<AppTab, "machineName" | "projectName" | "workspaceLabel">, showMachine: boolean): string {
  return [showMachine ? tab.machineName : undefined, tab.projectName, tab.workspaceLabel].filter((part): part is string => part !== undefined && part !== "").join(" · ");
}

export function appTabSignal(status: SessionStatus | undefined, activity: SessionActivity | undefined, sending: boolean): AppTabSignal | undefined {
  if (sending) return "sending";
  if (activity?.phase === "error") return "error";
  return isSessionActive(status, activity) ? "active" : undefined;
}

export function sessionInfoPatch(session: SessionInfo): Pick<Partial<AppTab>, "sessionName" | "sessionPath" | "firstMessage" | "archived"> {
  return { sessionName: session.name, sessionPath: session.path, firstMessage: session.firstMessage, archived: session.archived };
}

export function navigationForAppTab(tab: AppTab): MachineNavigationSnapshot {
  return { ...cloneNavigation(tab.navigation), sessionSpecified: true, view: "chat" };
}

export function sameAppTabDestination(left: AppTabDestination, right: AppTabDestination): boolean {
  return (left.machineId ?? LOCAL_MACHINE_ID) === (right.machineId ?? LOCAL_MACHINE_ID)
    && left.projectId === right.projectId
    && left.workspaceId === right.workspaceId
    && left.sessionId === right.sessionId;
}

type AppTabDestination = Partial<Pick<ParsedAppRoute, "machineId" | "projectId" | "workspaceId" | "sessionId">>;

export function appTabForRoute(state: AppTabsState, route: AppTabDestination & Pick<ParsedAppRoute, "sessionSpecified">): AppTab | undefined {
  // Omitted session means "choose a default", not an explicit blank tab.
  if (route.sessionId === undefined && route.sessionSpecified !== true) return undefined;
  const active = state.tabs.find((tab) => tab.id === state.activeTabId);
  if (active !== undefined && sameAppTabDestination(active, route)) return active;
  return state.tabs.find((tab) => sameAppTabDestination(tab, route));
}

export function appTabLocationMatchesState(tab: AppTab, state: AppState): boolean {
  return sameAppTabDestination(tab, {
    machineId: state.selectedMachine?.id,
    projectId: state.selectedProject?.id,
    workspaceId: state.selectedWorkspace?.id,
    sessionId: state.selectedSession?.id,
  });
}

function parseServerTab(tab: AppTabDto): AppTab | undefined {
  const navigation = parseNavigation(tab.navigation);
  if (tab.id === "" || tab.machineId === "" || navigation?.machineId !== tab.machineId) return undefined;
  if (navigation.projectId !== tab.projectId || navigation.workspaceId !== tab.workspaceId || navigation.sessionId !== tab.sessionId) return undefined;
  return { ...tab, navigation };
}

function parseNavigation(value: AppTabDto["navigation"]): MachineNavigationSnapshot | undefined {
  const tool = qualifiedId(value.tool);
  const view = parseMainView(value.view);
  if (value.tool !== undefined && tool === undefined) return undefined;
  if (value.view !== undefined && view === undefined) return undefined;
  return {
    machineId: value.machineId,
    projectId: value.projectId,
    workspaceId: value.workspaceId,
    sessionId: value.sessionId,
    sessionSpecified: true,
    ...(tool === undefined ? {} : { tool }),
    ...(view === undefined ? {} : { view }),
    surface: {
      contributionQuery: normalizeContributionQueryRecord(value.surface.contributionQuery),
    },
  };
}

function cloneAppTabsState(tabs: readonly AppTab[], activeTabId: string): AppTabsState {
  return { tabs: tabs.map(cloneAppTab), activeTabId };
}

function cloneAppTab(tab: AppTab): AppTab {
  return { ...tab, navigation: cloneNavigation(tab.navigation) };
}

function cloneAppTabLocation(tab: AppTabLocation): AppTabLocation {
  return { ...tab, navigation: cloneNavigation(tab.navigation) };
}

function cloneNavigation(navigation: MachineNavigationSnapshot): MachineNavigationSnapshot {
  return { ...navigation, surface: cloneSurface(navigation.surface) };
}

function cloneSurface(surface: MachineNavigationSnapshot["surface"]): MachineNavigationSnapshot["surface"] {
  return {
    ...surface,
    ...(surface.contributionQuery === undefined ? {} : { contributionQuery: normalizeContributionQueryRecord(surface.contributionQuery) }),
  };
}

function createAppTabId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
}

function qualifiedId(value: string | undefined): MachineNavigationSnapshot["tool"] | undefined {
  if (value === undefined || !isQualifiedId(value)) return undefined;
  return value;
}

function isQualifiedId(value: string): value is NonNullable<MachineNavigationSnapshot["tool"]> {
  return /^[a-z][a-z0-9.-]*:[a-z][a-z0-9.-]*$/u.test(value);
}

function tabsEqual(left: readonly AppTab[], right: readonly AppTab[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
