import type { AppState } from "./appState";
import type { SessionActivity, SessionInfo, SessionStatus } from "./api";
import { browserSessionStorage, type KeyValueStorage } from "./controllers/sessionStorageMemory";
import { machineNavigationSnapshotFromState, type MachineNavigationSnapshot } from "./controllers/machineNavigationMemory";
import { LOCAL_MACHINE_ID } from "./machineKeys";
import { isSessionActive } from "../../shared/activity";

export interface AppTab {
  id: string;
  machineId: string;
  machineName: string;
  projectId?: string | undefined;
  projectName?: string | undefined;
  workspaceId?: string | undefined;
  workspaceLabel?: string | undefined;
  workspacePath?: string | undefined;
  sessionId?: string | undefined;
  sessionPath?: string | undefined;
  sessionName?: string | undefined;
  firstMessage?: string | undefined;
  archived?: boolean | undefined;
  unavailable?: boolean | undefined;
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

interface StoredAppTabs {
  version: 3;
  activeTabId: string;
  tabs: unknown[];
}

export const APP_TABS_STORAGE_KEY = "pi-web:tabs:v3";
const LEGACY_SESSION_TABS_STORAGE_KEY = "pi-web:session-tabs:v2";

export class AppTabStore {
  private tabs: AppTab[] = [];
  private activeTabId = "";
  private writesBlocked = false;
  private persistenceFailed = false;
  constructor(
    private readonly storage: KeyValueStorage | undefined = browserLocalStorage(),
    private readonly legacyStorage: KeyValueStorage | undefined = browserSessionStorage(),
    private readonly createId: () => string = createAppTabId,
  ) {
    this.initialize();
  }

  state(): AppTabsState {
    return cloneAppTabsState(this.tabs, this.activeTabId);
  }

  reload(): AppTabsState {
    const loaded = loadAppTabs(this.storage);
    if (loaded.kind === "unavailable") return this.state();
    if (loaded.kind === "unsupported") {
      this.writesBlocked = true;
      return this.state();
    }
    this.writesBlocked = false;
    if (loaded.kind === "missing") {
      this.tabs = [];
      this.activeTabId = "";
      return this.state();
    }
    const activeTabId = this.tabs.some((tab) => tab.id === this.activeTabId)
      && loaded.tabs.some((tab) => tab.id === this.activeTabId)
      ? this.activeTabId
      : loaded.activeTabId;
    this.tabs = loaded.tabs;
    this.activeTabId = activeTabId;
    if (loaded.needsRepair) this.persist();
    return this.state();
  }

  create(location: AppTabLocation): AppTabsState {
    this.reloadBeforeMutation();
    const tab = { ...cloneAppTabLocation(location), id: this.uniqueId() };
    this.tabs = [...this.tabs, tab];
    this.activeTabId = tab.id;
    this.persist();
    return this.state();
  }

  replaceActive(location: AppTabLocation): AppTabsState {
    this.reloadBeforeMutation();
    const index = this.tabs.findIndex((tab) => tab.id === this.activeTabId);
    if (index < 0) return this.create(location);
    const id = this.activeTabId;
    this.tabs = this.tabs.map((tab, candidateIndex) => candidateIndex === index ? { ...cloneAppTabLocation(location), id } : tab);
    this.persist();
    return this.state();
  }

  activate(tabId: string): AppTabsState {
    this.reloadBeforeMutation();
    if (!this.tabs.some((tab) => tab.id === tabId) || tabId === this.activeTabId) return this.state();
    this.activeTabId = tabId;
    this.persist();
    return this.state();
  }

  close(tabId: string): CloseAppTabResult {
    this.reloadBeforeMutation();
    const closedIndex = this.tabs.findIndex((tab) => tab.id === tabId);
    if (closedIndex < 0) return this.state();
    const wasActive = tabId === this.activeTabId;
    const remaining = this.tabs.filter((tab) => tab.id !== tabId);
    const nextTab = wasActive ? remaining[closedIndex] ?? remaining[closedIndex - 1] : undefined;
    this.tabs = remaining;
    if (wasActive) this.activeTabId = nextTab?.id ?? "";
    this.persist();
    return {
      ...this.state(),
      ...(nextTab === undefined ? {} : { nextTab: cloneAppTab(nextTab) }),
    };
  }

  updateSession(machineId: string, sessionId: string, patch: Pick<Partial<AppTab>, "sessionName" | "sessionPath" | "firstMessage" | "archived" | "unavailable">): AppTabsState {
    this.reloadBeforeMutation();
    this.tabs = this.tabs.map((tab) => {
      if (tab.machineId !== machineId || tab.sessionId !== sessionId) return tab;
      return { ...tab, ...patch, navigation: cloneNavigation(tab.navigation) };
    });
    this.persist();
    return this.state();
  }

  replaceSession(machineId: string, previousSessionId: string, session: SessionInfo): AppTabsState {
    this.reloadBeforeMutation();
    this.tabs = this.tabs.map((tab) => {
      if (tab.machineId !== machineId || tab.sessionId !== previousSessionId) return tab;
      return {
        ...tab,
        ...sessionInfoPatch(session),
        sessionId: session.id,
        unavailable: undefined,
        navigation: { ...cloneNavigation(tab.navigation), sessionId: session.id },
      };
    });
    this.persist();
    return this.state();
  }

  reconcileWorkspaceSessions(machineId: string, workspaceId: string, sessions: readonly SessionInfo[]): AppTabsState {
    this.reloadBeforeMutation();
    const sessionsById = new Map(sessions.map((session) => [session.id, session]));
    this.tabs = this.tabs.map((tab) => {
      if (tab.machineId !== machineId || tab.workspaceId !== workspaceId || tab.sessionId === undefined) return tab;
      const session = sessionsById.get(tab.sessionId);
      if (session === undefined) {
        if (tab.unavailable === true) return tab;
        return { ...tab, unavailable: true, navigation: cloneNavigation(tab.navigation) };
      }
      const patch = sessionInfoPatch(session);
      if (sessionTabInfoMatches(tab, patch) && tab.unavailable !== true) return tab;
      return { ...tab, ...patch, unavailable: undefined, navigation: cloneNavigation(tab.navigation) };
    });
    this.persist();
    return this.state();
  }

  reconcileProjectWorkspaces(machineId: string, projectId: string, workspaces: readonly { id: string; label: string; path: string }[]): AppTabsState {
    this.reloadBeforeMutation();
    const workspacesById = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
    this.tabs = this.tabs.map((tab) => {
      if (tab.machineId !== machineId || tab.projectId !== projectId || tab.workspaceId === undefined) return tab;
      const workspace = workspacesById.get(tab.workspaceId);
      if (workspace === undefined) return tab.unavailable === true ? tab : { ...tab, unavailable: true, navigation: cloneNavigation(tab.navigation) };
      const unavailable = tab.sessionId === undefined ? undefined : tab.unavailable;
      if (tab.workspaceLabel === workspace.label && tab.workspacePath === workspace.path && tab.unavailable === unavailable) return tab;
      return { ...tab, workspaceLabel: workspace.label, workspacePath: workspace.path, unavailable, navigation: cloneNavigation(tab.navigation) };
    });
    this.persist();
    return this.state();
  }

  replaceAll(location: AppTabLocation): AppTabsState {
    this.reloadBeforeMutation();
    const tab = { ...cloneAppTabLocation(location), id: this.uniqueId() };
    this.tabs = [tab];
    this.activeTabId = tab.id;
    this.persist();
    return this.state();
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

  private initialize(): void {
    const current = loadAppTabs(this.storage);
    if (current.kind === "loaded") {
      this.tabs = current.tabs;
      this.activeTabId = current.activeTabId;
      if (current.needsRepair) this.persist();
      return;
    }
    if (current.kind === "unsupported") {
      this.writesBlocked = true;
      return;
    }

    const pageScoped = loadAppTabs(this.legacyStorage);
    if (pageScoped.kind === "loaded") {
      this.tabs = pageScoped.tabs;
      this.activeTabId = pageScoped.activeTabId;
      this.persist();
      return;
    }

    const legacyTabs = loadLegacySessionTabs(this.storage);
    if (legacyTabs.length === 0) return;
    this.tabs = legacyTabs.map((location) => ({ ...location, id: this.uniqueId() }));
    this.activeTabId = this.tabs[0]?.id ?? "";
    this.persist();
  }

  private reloadBeforeMutation(): void {
    if (!this.persistenceFailed) this.reload();
  }

  private uniqueId(): string {
    let id = this.createId();
    while (id === "" || this.tabs.some((tab) => tab.id === id)) id = this.createId();
    return id;
  }

  private markUnavailable(predicate: (tab: AppTab) => boolean): AppTabsState {
    this.reloadBeforeMutation();
    this.tabs = this.tabs.map((tab) => {
      if (!predicate(tab) || tab.unavailable === true) return tab;
      return { ...tab, unavailable: true, navigation: cloneNavigation(tab.navigation) };
    });
    this.persist();
    return this.state();
  }

  private persist(): boolean {
    if (this.storage === undefined || this.writesBlocked) return false;
    try {
      if (this.tabs.length === 0) this.storage.removeItem(APP_TABS_STORAGE_KEY);
      else {
        const stored: StoredAppTabs = { version: 3, activeTabId: this.activeTabId, tabs: this.tabs };
        this.storage.setItem(APP_TABS_STORAGE_KEY, JSON.stringify(stored));
      }
      this.persistenceFailed = false;
      return true;
    } catch {
      // Persistence is best-effort; tabs remain usable in this page's memory.
      this.persistenceFailed = true;
      return false;
    }
  }
}

export function appTabLocationFromState(state: AppState, session: SessionInfo | null = state.selectedSession ?? null): AppTabLocation {
  const machineId = state.selectedMachine?.id ?? LOCAL_MACHINE_ID;
  const navigation = machineNavigationSnapshotFromState(state);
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

export function blankAppTabLocationFromState(state: AppState): AppTabLocation {
  const location = appTabLocationFromState(state, null);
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
  return {
    sessionName: session.name,
    sessionPath: session.path,
    firstMessage: session.firstMessage,
    archived: session.archived,
  };
}

export function navigationForAppTab(tab: AppTab): MachineNavigationSnapshot {
  return { ...cloneNavigation(tab.navigation), view: "chat" };
}

export function appTabLocationMatchesState(tab: AppTab, state: AppState): boolean {
  return tab.machineId === (state.selectedMachine?.id ?? LOCAL_MACHINE_ID)
    && tab.projectId === state.selectedProject?.id
    && tab.workspaceId === state.selectedWorkspace?.id
    && tab.sessionId === state.selectedSession?.id;
}

type AppTabsLoadResult =
  | { kind: "loaded"; tabs: AppTab[]; activeTabId: string; needsRepair: boolean }
  | { kind: "missing" }
  | { kind: "unavailable" }
  | { kind: "unsupported" };

function loadAppTabs(storage: KeyValueStorage | undefined): AppTabsLoadResult {
  if (storage === undefined) return { kind: "unavailable" };
  let raw: string | null;
  try {
    raw = storage.getItem(APP_TABS_STORAGE_KEY);
  } catch {
    return { kind: "unavailable" };
  }
  if (raw === null || raw === "") return { kind: "missing" };

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { kind: "unavailable" };
  }
  if (!isRecord(value)) return { kind: "unavailable" };
  const version = value["version"];
  if (version !== 3) return typeof version === "number" && version > 3 ? { kind: "unsupported" } : { kind: "unavailable" };
  if (!Array.isArray(value["tabs"])) return { kind: "unavailable" };
  const parsed = value["tabs"].map(parseAppTab).filter((tab): tab is AppTab => tab !== undefined);
  const seen = new Set<string>();
  const tabs = parsed.filter((tab) => {
    if (seen.has(tab.id)) return false;
    seen.add(tab.id);
    return true;
  });
  const storedActiveTabId = typeof value["activeTabId"] === "string" ? value["activeTabId"] : "";
  const activeTabId = tabs.some((tab) => tab.id === storedActiveTabId) ? storedActiveTabId : tabs[0]?.id ?? "";
  return {
    kind: "loaded",
    tabs,
    activeTabId,
    needsRepair: JSON.stringify(value["tabs"]) !== JSON.stringify(tabs) || storedActiveTabId !== activeTabId,
  };
}

function loadLegacySessionTabs(storage: KeyValueStorage | undefined): AppTabLocation[] {
  const value = readStoredValue(storage, LEGACY_SESSION_TABS_STORAGE_KEY);
  if (!isRecord(value) || value["version"] !== 2 || !Array.isArray(value["tabs"])) return [];
  return value["tabs"].map(parseLegacySessionTab).filter((tab): tab is AppTabLocation => tab !== undefined);
}

function readStoredValue(storage: KeyValueStorage | undefined, key: string): unknown {
  try {
    const raw = storage?.getItem(key);
    if (raw === undefined || raw === null || raw === "") return undefined;
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function parseAppTab(value: unknown): AppTab | undefined {
  if (!isRecord(value)) return undefined;
  const id = requiredString(value, "id");
  const machineId = requiredString(value, "machineId");
  const navigation = parseNavigation(value["navigation"]);
  if (id === undefined || machineId === undefined || navigation?.machineId !== machineId) return undefined;
  const projectId = optionalString(value, "projectId");
  const workspaceId = optionalString(value, "workspaceId");
  const sessionId = optionalString(value, "sessionId");
  if (navigation.projectId !== projectId || navigation.workspaceId !== workspaceId || navigation.sessionId !== sessionId) return undefined;
  return {
    id,
    machineId,
    machineName: requiredString(value, "machineName") ?? machineId,
    projectId,
    projectName: optionalString(value, "projectName"),
    workspaceId,
    workspaceLabel: optionalString(value, "workspaceLabel"),
    workspacePath: optionalString(value, "workspacePath"),
    sessionId,
    sessionPath: optionalString(value, "sessionPath"),
    sessionName: optionalString(value, "sessionName"),
    firstMessage: optionalString(value, "firstMessage"),
    archived: value["archived"] === true ? true : undefined,
    unavailable: value["unavailable"] === true ? true : undefined,
    navigation,
  };
}

function parseLegacySessionTab(value: unknown): AppTabLocation | undefined {
  if (!isRecord(value)) return undefined;
  const machineId = requiredString(value, "machineId");
  const projectId = requiredString(value, "projectId");
  const workspaceId = requiredString(value, "workspaceId");
  const sessionId = requiredString(value, "sessionId");
  const navigation = parseNavigation(value["navigation"]);
  if (machineId === undefined || projectId === undefined || workspaceId === undefined || sessionId === undefined || navigation === undefined) return undefined;
  if (navigation.machineId !== machineId || navigation.projectId !== projectId || navigation.workspaceId !== workspaceId || navigation.sessionId !== sessionId) return undefined;
  return {
    machineId,
    machineName: requiredString(value, "machineName") ?? machineId,
    projectId,
    projectName: requiredString(value, "projectName") ?? projectId,
    workspaceId,
    workspaceLabel: requiredString(value, "workspaceLabel") ?? workspaceId,
    workspacePath: optionalString(value, "workspacePath"),
    sessionId,
    sessionPath: optionalString(value, "sessionPath"),
    sessionName: optionalString(value, "sessionName"),
    firstMessage: optionalString(value, "firstMessage"),
    archived: value["archived"] === true ? true : undefined,
    navigation,
  };
}

function parseNavigation(value: unknown): MachineNavigationSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  const machineId = requiredString(value, "machineId");
  if (machineId === undefined) return undefined;
  const surfaceValue = value["surface"];
  const surface = isRecord(surfaceValue) ? {
    selectedFilePath: optionalString(surfaceValue, "selectedFilePath"),
    selectedDiffPath: optionalString(surfaceValue, "selectedDiffPath"),
    selectedTerminalId: optionalString(surfaceValue, "selectedTerminalId"),
  } : {};
  const tool = qualifiedId(value["tool"]);
  const rawView = value["view"];
  const view = rawView === "navigation" || rawView === "chat" ? rawView : qualifiedId(rawView);
  return {
    machineId,
    projectId: optionalString(value, "projectId"),
    workspaceId: optionalString(value, "workspaceId"),
    sessionId: optionalString(value, "sessionId"),
    ...(tool === undefined ? {} : { tool }),
    ...(view === undefined ? {} : { view }),
    surface,
  };
}

function sessionTabInfoMatches(tab: AppTab, patch: ReturnType<typeof sessionInfoPatch>): boolean {
  return tab.sessionName === patch.sessionName
    && tab.sessionPath === patch.sessionPath
    && tab.firstMessage === patch.firstMessage
    && tab.archived === patch.archived;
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
  return { ...surface };
}

function createAppTabId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
}

function browserLocalStorage(): KeyValueStorage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function requiredString(value: Record<string, unknown>, key: string): string | undefined {
  const candidate = value[key];
  return typeof candidate === "string" && candidate !== "" ? candidate : undefined;
}

function optionalString(value: Record<string, unknown>, key: string): string | undefined {
  const candidate = value[key];
  return typeof candidate === "string" && candidate !== "" ? candidate : undefined;
}

function qualifiedId(value: unknown): MachineNavigationSnapshot["tool"] | undefined {
  return typeof value === "string" && isQualifiedId(value) ? value : undefined;
}

function isQualifiedId(value: string): value is NonNullable<MachineNavigationSnapshot["tool"]> {
  return /^[a-z][a-z0-9.-]*:[a-z][a-z0-9.-]*$/u.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
