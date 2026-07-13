import type { AppState } from "./appState";
import type { SessionActivity, SessionInfo, SessionStatus } from "./api";
import type { MachineNavigationSnapshot } from "./controllers/machineNavigationMemory";
import { browserSessionStorage, type KeyValueStorage } from "./controllers/sessionStorageMemory";
import { machineSessionKey, LOCAL_MACHINE_ID } from "./machineKeys";
import { isSessionActive } from "../../shared/activity";

export interface OpenSessionTab {
  key: string;
  machineId: string;
  machineName: string;
  projectId: string;
  projectName: string;
  workspaceId: string;
  workspaceLabel: string;
  workspacePath: string;
  sessionId: string;
  sessionPath: string;
  sessionName?: string | undefined;
  firstMessage: string;
  archived?: boolean | undefined;
  navigation: MachineNavigationSnapshot;
}

export type OpenSessionTabSignal = "active" | "sending" | "error";

export interface CloseOpenSessionTabResult {
  tabs: OpenSessionTab[];
  nextTab?: OpenSessionTab | undefined;
}

interface StoredSessionTabs {
  version: 2;
  tabs: unknown[];
}

interface LoadedSessionTabs {
  kind: "loaded";
  tabs: OpenSessionTab[];
  needsRepair: boolean;
}

type SessionTabsLoadResult =
  | LoadedSessionTabs
  | { kind: "missing" }
  | { kind: "unavailable" }
  | { kind: "unsupported" };

export const SESSION_TABS_STORAGE_KEY = "pi-web:session-tabs:v2";
const LEGACY_OPEN_SESSION_TABS_STORAGE_KEY = "pi-web:open-session-tabs:v1";

export class OpenSessionTabStore {
  private tabs: OpenSessionTab[] = [];
  private writesBlocked = false;
  private persistenceFailed = false;

  constructor(
    private readonly storage: KeyValueStorage | undefined = browserLocalStorage(),
    private readonly legacyStorage: KeyValueStorage | undefined = browserSessionStorage(),
  ) {
    this.initialize();
  }

  list(): OpenSessionTab[] {
    return this.tabs.map(cloneOpenSessionTab);
  }

  reload(): OpenSessionTab[] {
    const result = loadSessionTabs(this.storage, SESSION_TABS_STORAGE_KEY, 2);
    if (result.kind === "unavailable") return this.list();
    if (result.kind === "unsupported") {
      this.writesBlocked = true;
      return this.list();
    }
    this.writesBlocked = false;
    this.tabs = result.kind === "loaded" ? result.tabs : [];
    if (result.kind === "loaded" && result.needsRepair) this.persist();
    return this.list();
  }

  find(key: string): OpenSessionTab | undefined {
    const tab = this.tabs.find((candidate) => candidate.key === key);
    return tab === undefined ? undefined : cloneOpenSessionTab(tab);
  }

  open(tab: OpenSessionTab): OpenSessionTab[] {
    this.reloadBeforeMutation();
    const existingIndex = this.tabs.findIndex((candidate) => candidate.key === tab.key);
    if (existingIndex < 0) this.tabs = [...this.tabs, cloneOpenSessionTab(tab)];
    else this.tabs = this.tabs.map((candidate, index) => index === existingIndex ? cloneOpenSessionTab(tab) : candidate);
    this.persist();
    return this.list();
  }

  updateSession(machineId: string, sessionId: string, patch: Pick<Partial<OpenSessionTab>, "sessionName" | "sessionPath" | "firstMessage" | "archived">): OpenSessionTab[] {
    this.reloadBeforeMutation();
    const key = machineSessionKey(machineId, sessionId);
    const index = this.tabs.findIndex((tab) => tab.key === key);
    const existing = this.tabs[index];
    if (existing === undefined) return this.list();
    this.tabs = this.tabs.map((tab, candidateIndex) => candidateIndex === index ? { ...tab, ...patch, navigation: cloneNavigation(tab.navigation) } : tab);
    this.persist();
    return this.list();
  }

  close(key: string): CloseOpenSessionTabResult {
    this.reloadBeforeMutation();
    const closedIndex = this.tabs.findIndex((tab) => tab.key === key);
    if (closedIndex < 0) return { tabs: this.list() };
    const remaining = this.tabs.filter((tab) => tab.key !== key);
    const nextTab = remaining[closedIndex] ?? remaining[closedIndex - 1];
    this.tabs = remaining;
    this.persist();
    return {
      tabs: this.list(),
      ...(nextTab === undefined ? {} : { nextTab: cloneOpenSessionTab(nextTab) }),
    };
  }

  closeAll(): OpenSessionTab[] {
    this.tabs = [];
    this.persist();
    return this.list();
  }

  retainMachines(machineIds: ReadonlySet<string>): OpenSessionTab[] {
    this.reloadBeforeMutation();
    return this.retain((tab) => machineIds.has(tab.machineId));
  }

  reconcileWorkspaceSessions(machineId: string, workspaceId: string, sessions: readonly SessionInfo[]): OpenSessionTab[] {
    this.reloadBeforeMutation();
    const sessionsById = new Map(sessions.map((session) => [session.id, session]));
    let changed = false;
    const tabs: OpenSessionTab[] = [];
    for (const tab of this.tabs) {
      if (tab.machineId !== machineId || tab.workspaceId !== workspaceId) {
        tabs.push(tab);
        continue;
      }
      const session = sessionsById.get(tab.sessionId);
      if (session === undefined) {
        changed = true;
        continue;
      }
      const patch = sessionInfoPatch(session);
      if (sessionTabInfoMatches(tab, patch)) tabs.push(tab);
      else {
        changed = true;
        tabs.push({ ...tab, ...patch, navigation: cloneNavigation(tab.navigation) });
      }
    }
    if (!changed) return this.list();
    this.tabs = tabs;
    this.persist();
    return this.list();
  }

  removeSessions(machineId: string, sessionIds: ReadonlySet<string>): OpenSessionTab[] {
    this.reloadBeforeMutation();
    return this.retain((tab) => tab.machineId !== machineId || !sessionIds.has(tab.sessionId));
  }

  removeWorkspace(machineId: string, workspaceId: string): OpenSessionTab[] {
    this.reloadBeforeMutation();
    return this.retain((tab) => tab.machineId !== machineId || tab.workspaceId !== workspaceId);
  }

  removeProject(machineId: string, projectId: string): OpenSessionTab[] {
    this.reloadBeforeMutation();
    return this.retain((tab) => tab.machineId !== machineId || tab.projectId !== projectId);
  }

  private initialize(): void {
    const current = loadSessionTabs(this.storage, SESSION_TABS_STORAGE_KEY, 2);
    if (current.kind === "loaded") {
      this.tabs = current.tabs;
      if (current.needsRepair) this.persist();
      removeStorageKey(this.legacyStorage, LEGACY_OPEN_SESSION_TABS_STORAGE_KEY);
      return;
    }
    if (current.kind === "unsupported") {
      this.writesBlocked = true;
      return;
    }

    const legacy = loadSessionTabs(this.legacyStorage, LEGACY_OPEN_SESSION_TABS_STORAGE_KEY, 1);
    if (legacy.kind !== "loaded") return;
    this.tabs = legacy.tabs;
    if (this.persist()) removeStorageKey(this.legacyStorage, LEGACY_OPEN_SESSION_TABS_STORAGE_KEY);
  }

  private reloadBeforeMutation(): void {
    if (!this.persistenceFailed) this.reload();
  }

  private retain(predicate: (tab: OpenSessionTab) => boolean): OpenSessionTab[] {
    const tabs = this.tabs.filter(predicate);
    if (tabs.length === this.tabs.length) return this.list();
    this.tabs = tabs;
    this.persist();
    return this.list();
  }

  private persist(): boolean {
    if (this.storage === undefined || this.writesBlocked) return false;
    try {
      if (this.tabs.length === 0) this.storage.removeItem(SESSION_TABS_STORAGE_KEY);
      else {
        const stored: StoredSessionTabs = { version: 2, tabs: this.tabs };
        this.storage.setItem(SESSION_TABS_STORAGE_KEY, JSON.stringify(stored));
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

export function openSessionTabFromState(state: AppState): OpenSessionTab | undefined {
  const project = state.selectedProject;
  const workspace = state.selectedWorkspace;
  const session = state.selectedSession;
  if (project === undefined || workspace === undefined || session === undefined) return undefined;
  const machineId = state.selectedMachine?.id ?? LOCAL_MACHINE_ID;
  return {
    key: machineSessionKey(machineId, session.id),
    machineId,
    machineName: state.selectedMachine?.name ?? "local",
    projectId: project.id,
    projectName: project.name,
    workspaceId: workspace.id,
    workspaceLabel: workspace.label,
    workspacePath: workspace.path,
    sessionId: session.id,
    sessionPath: session.path,
    sessionName: session.name,
    firstMessage: session.firstMessage,
    archived: session.archived,
    navigation: {
      machineId,
      projectId: project.id,
      workspaceId: workspace.id,
      sessionId: session.id,
      tool: state.workspaceTool,
      view: state.mainView,
      surface: {
        selectedFilePath: state.selectedFilePath,
        selectedDiffPath: state.selectedDiffPath,
        selectedTerminalId: state.selectedTerminalId,
      },
    },
  };
}

export function openSessionTabLabel(tab: Pick<OpenSessionTab, "sessionName" | "firstMessage" | "sessionId">): string {
  const name = tab.sessionName?.trim();
  if (name !== undefined && name !== "") return name;
  const firstMessage = tab.firstMessage.trim();
  return firstMessage === "" ? tab.sessionId.slice(0, 8) : firstMessage;
}

export function openSessionTabContext(tab: Pick<OpenSessionTab, "machineName" | "projectName" | "workspaceLabel">, showMachine: boolean): string {
  return [showMachine ? tab.machineName : undefined, tab.projectName, tab.workspaceLabel].filter((part) => part !== undefined && part !== "").join(" · ");
}

export function openSessionTabSignal(status: SessionStatus | undefined, activity: SessionActivity | undefined, sending: boolean): OpenSessionTabSignal | undefined {
  if (sending) return "sending";
  if (activity?.phase === "error") return "error";
  return isSessionActive(status, activity) ? "active" : undefined;
}

export function sessionInfoPatch(session: SessionInfo): Pick<Partial<OpenSessionTab>, "sessionName" | "sessionPath" | "firstMessage" | "archived"> {
  return {
    sessionName: session.name,
    sessionPath: session.path,
    firstMessage: session.firstMessage,
    archived: session.archived,
  };
}

function sessionTabInfoMatches(tab: OpenSessionTab, patch: ReturnType<typeof sessionInfoPatch>): boolean {
  return tab.sessionName === patch.sessionName
    && tab.sessionPath === patch.sessionPath
    && tab.firstMessage === patch.firstMessage
    && tab.archived === patch.archived;
}

export function navigationForOpenSessionTab(tab: OpenSessionTab): MachineNavigationSnapshot {
  return { ...cloneNavigation(tab.navigation), view: "chat" };
}

function browserLocalStorage(): KeyValueStorage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function loadSessionTabs(storage: KeyValueStorage | undefined, storageKey: string, version: 1 | 2): SessionTabsLoadResult {
  if (storage === undefined) return { kind: "unavailable" };
  let raw: string | null;
  try {
    raw = storage.getItem(storageKey);
  } catch {
    return { kind: "unavailable" };
  }
  if (raw === null || raw === "") return { kind: "missing" };

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return removeStorageKey(storage, storageKey) ? { kind: "missing" } : { kind: "unavailable" };
  }
  if (!isRecord(value)) return removeStorageKey(storage, storageKey) ? { kind: "missing" } : { kind: "unavailable" };
  const storedVersion = value["version"];
  if (storedVersion !== version) {
    if (typeof storedVersion === "number" && storedVersion > version) return { kind: "unsupported" };
    return removeStorageKey(storage, storageKey) ? { kind: "missing" } : { kind: "unavailable" };
  }
  if (!Array.isArray(value["tabs"])) return removeStorageKey(storage, storageKey) ? { kind: "missing" } : { kind: "unavailable" };

  const parsed = value["tabs"].map(parseOpenSessionTab).filter((tab): tab is OpenSessionTab => tab !== undefined);
  const seen = new Set<string>();
  const tabs = parsed.filter((tab) => {
    if (seen.has(tab.key)) return false;
    seen.add(tab.key);
    return true;
  });
  return {
    kind: "loaded",
    tabs,
    needsRepair: JSON.stringify(value["tabs"]) !== JSON.stringify(tabs),
  };
}

function removeStorageKey(storage: KeyValueStorage | undefined, key: string): boolean {
  try {
    storage?.removeItem(key);
    return storage !== undefined;
  } catch {
    return false;
  }
}

function parseOpenSessionTab(value: unknown): OpenSessionTab | undefined {
  if (!isRecord(value)) return undefined;
  const machineId = requiredString(value, "machineId");
  const sessionId = requiredString(value, "sessionId");
  const projectId = requiredString(value, "projectId");
  const workspaceId = requiredString(value, "workspaceId");
  const navigation = parseNavigation(value["navigation"]);
  if (machineId === undefined || sessionId === undefined || projectId === undefined || workspaceId === undefined || navigation === undefined) return undefined;
  if (navigation.machineId !== machineId || navigation.projectId !== projectId || navigation.workspaceId !== workspaceId || navigation.sessionId !== sessionId) return undefined;
  return {
    key: machineSessionKey(machineId, sessionId),
    machineId,
    machineName: requiredString(value, "machineName") ?? machineId,
    projectId,
    projectName: requiredString(value, "projectName") ?? projectId,
    workspaceId,
    workspaceLabel: requiredString(value, "workspaceLabel") ?? workspaceId,
    workspacePath: requiredString(value, "workspacePath") ?? "",
    sessionId,
    sessionPath: requiredString(value, "sessionPath") ?? "",
    sessionName: optionalString(value, "sessionName"),
    firstMessage: typeof value["firstMessage"] === "string" ? value["firstMessage"] : "",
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

function cloneOpenSessionTab(tab: OpenSessionTab): OpenSessionTab {
  return { ...tab, navigation: cloneNavigation(tab.navigation) };
}

function cloneNavigation(navigation: MachineNavigationSnapshot): MachineNavigationSnapshot {
  return { ...navigation, surface: { ...navigation.surface } };
}

function qualifiedId(value: unknown): MachineNavigationSnapshot["tool"] | undefined {
  return isQualifiedId(value) ? value : undefined;
}

function isQualifiedId(value: unknown): value is NonNullable<MachineNavigationSnapshot["tool"]> {
  return typeof value === "string" && /^[a-z][a-z0-9.-]*:[a-z][a-z0-9.-]*$/u.test(value);
}

function requiredString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  return requiredString(record, key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
