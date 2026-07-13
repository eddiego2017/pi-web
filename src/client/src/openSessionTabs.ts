import type { AppState } from "./appState";
import type { SessionActivity, SessionInfo, SessionStatus } from "./api";
import type { MachineNavigationSnapshot } from "./controllers/machineNavigationMemory";
import type { KeyValueStorage } from "./controllers/sessionStorageMemory";
import { browserSessionStorage } from "./controllers/sessionStorageMemory";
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

interface StoredOpenSessionTabs {
  version: 1;
  tabs: unknown[];
}

const OPEN_SESSION_TABS_STORAGE_KEY = "pi-web:open-session-tabs:v1";

export class OpenSessionTabStore {
  private tabs: OpenSessionTab[];

  constructor(private readonly storage: KeyValueStorage | undefined = browserSessionStorage()) {
    this.tabs = loadOpenSessionTabs(storage);
  }

  list(): OpenSessionTab[] {
    return this.tabs.map(cloneOpenSessionTab);
  }

  find(key: string): OpenSessionTab | undefined {
    const tab = this.tabs.find((candidate) => candidate.key === key);
    return tab === undefined ? undefined : cloneOpenSessionTab(tab);
  }

  open(tab: OpenSessionTab): OpenSessionTab[] {
    const existingIndex = this.tabs.findIndex((candidate) => candidate.key === tab.key);
    if (existingIndex < 0) this.tabs = [...this.tabs, cloneOpenSessionTab(tab)];
    else this.tabs = this.tabs.map((candidate, index) => index === existingIndex ? cloneOpenSessionTab(tab) : candidate);
    this.save();
    return this.list();
  }

  updateSession(machineId: string, sessionId: string, patch: Pick<Partial<OpenSessionTab>, "sessionName" | "sessionPath" | "firstMessage" | "archived">): OpenSessionTab[] {
    const key = machineSessionKey(machineId, sessionId);
    const index = this.tabs.findIndex((tab) => tab.key === key);
    const existing = this.tabs[index];
    if (existing === undefined) return this.list();
    this.tabs = this.tabs.map((tab, candidateIndex) => candidateIndex === index ? { ...tab, ...patch, navigation: cloneNavigation(tab.navigation) } : tab);
    this.save();
    return this.list();
  }

  close(key: string): CloseOpenSessionTabResult {
    const closedIndex = this.tabs.findIndex((tab) => tab.key === key);
    if (closedIndex < 0) return { tabs: this.list() };
    const remaining = this.tabs.filter((tab) => tab.key !== key);
    const nextTab = remaining[closedIndex] ?? remaining[closedIndex - 1];
    this.tabs = remaining;
    this.save();
    return {
      tabs: this.list(),
      ...(nextTab === undefined ? {} : { nextTab: cloneOpenSessionTab(nextTab) }),
    };
  }

  closeAll(): OpenSessionTab[] {
    this.tabs = [];
    this.save();
    return this.list();
  }

  retainMachines(machineIds: ReadonlySet<string>): OpenSessionTab[] {
    const tabs = this.tabs.filter((tab) => machineIds.has(tab.machineId));
    if (tabs.length === this.tabs.length) return this.list();
    this.tabs = tabs;
    this.save();
    return this.list();
  }

  private save(): void {
    try {
      if (this.tabs.length === 0) {
        this.storage?.removeItem(OPEN_SESSION_TABS_STORAGE_KEY);
        return;
      }
      const stored: StoredOpenSessionTabs = { version: 1, tabs: this.tabs };
      this.storage?.setItem(OPEN_SESSION_TABS_STORAGE_KEY, JSON.stringify(stored));
    } catch {
      // Keep in-memory tabs available when sessionStorage is unavailable or full.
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

export function navigationForOpenSessionTab(tab: OpenSessionTab, currentView: AppState["mainView"], desktopSideBySide: boolean): MachineNavigationSnapshot {
  if (desktopSideBySide) return cloneNavigation(tab.navigation);
  const targetView = currentView === "navigation" ? "chat" : currentView;
  return {
    ...cloneNavigation(tab.navigation),
    view: targetView,
    tool: targetView === "chat" ? tab.navigation.tool : targetView,
  };
}

function loadOpenSessionTabs(storage: KeyValueStorage | undefined): OpenSessionTab[] {
  try {
    const raw = storage?.getItem(OPEN_SESSION_TABS_STORAGE_KEY);
    if (raw === undefined || raw === null || raw === "") return [];
    const value: unknown = JSON.parse(raw);
    if (!isStoredOpenSessionTabs(value)) return [];
    const tabs = value.tabs.map(parseOpenSessionTab).filter((tab): tab is OpenSessionTab => tab !== undefined);
    const seen = new Set<string>();
    return tabs.filter((tab) => {
      if (seen.has(tab.key)) return false;
      seen.add(tab.key);
      return true;
    });
  } catch {
    return [];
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

function isStoredOpenSessionTabs(value: unknown): value is StoredOpenSessionTabs {
  return isRecord(value) && value["version"] === 1 && Array.isArray(value["tabs"]);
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
