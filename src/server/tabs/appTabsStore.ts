import {
  APP_TAB_ID_MAX_LENGTH,
  APP_TAB_STRING_MAX_LENGTH,
  APP_TABS_LIMIT,
  type AppTabDto,
  type AppTabNavigationDto,
  type AppTabsReplaceRequest,
  type AppTabsSnapshot,
  type AppTabSurfaceDto,
} from "../../shared/apiTypes.js";

export interface AppTabsReplaceResult {
  accepted: boolean;
  snapshot: AppTabsSnapshot;
}

/**
 * Daemon-owned shared tab list, intentionally memory-only: tabs are UI
 * convenience state, so a daemon restart starting from an empty list is
 * acceptable and avoids any persistence machinery.
 *
 * Clients replace the whole list through a compare-and-set on `revision`;
 * a losing writer receives the current snapshot and reapplies its change.
 */
export class AppTabsStore {
  private revision = 0;
  private tabs: AppTabDto[] = [];

  snapshot(): AppTabsSnapshot {
    return { revision: this.revision, tabs: this.tabs.map(cloneTab) };
  }

  replace(request: AppTabsReplaceRequest): AppTabsReplaceResult {
    if (request.baseRevision !== this.revision) return { accepted: false, snapshot: this.snapshot() };
    if (!Number.isSafeInteger(this.revision + 1)) throw new Error("App tabs revision exhausted");
    this.revision += 1;
    this.tabs = request.tabs.map(cloneTab);
    return { accepted: true, snapshot: this.snapshot() };
  }
}

export function parseAppTabsReplaceRequest(value: unknown): AppTabsReplaceRequest {
  const record = requireRecord(value, "Tabs request must be an object");
  const baseRevision = record["baseRevision"];
  if (typeof baseRevision !== "number" || !Number.isSafeInteger(baseRevision) || baseRevision < 0) {
    throw new Error("baseRevision must be a non-negative safe integer");
  }
  const rawTabs = record["tabs"];
  if (!Array.isArray(rawTabs)) throw new Error("tabs must be an array");
  if (rawTabs.length > APP_TABS_LIMIT) throw new Error("tabs exceeds the tab limit");
  const tabs = rawTabs.map(parseTab);
  const ids = new Set(tabs.map((tab) => tab.id));
  if (ids.size !== tabs.length) throw new Error("tabs must have unique ids");
  return { baseRevision, tabs };
}

function parseTab(value: unknown): AppTabDto {
  const record = requireRecord(value, "Tab must be an object");
  const machineId = requireBoundedString(record, "machineId");
  const navigation = parseNavigation(record["navigation"]);
  if (navigation.machineId !== machineId) throw new Error("Tab navigation must match its machineId");
  const projectId = optionalBoundedString(record, "projectId");
  const workspaceId = optionalBoundedString(record, "workspaceId");
  const sessionId = optionalBoundedString(record, "sessionId");
  if (navigation.projectId !== projectId || navigation.workspaceId !== workspaceId || navigation.sessionId !== sessionId) {
    throw new Error("Tab navigation must match its location identity");
  }
  return {
    id: requireBoundedString(record, "id", APP_TAB_ID_MAX_LENGTH),
    machineId,
    machineName: requireBoundedString(record, "machineName"),
    projectId,
    projectName: optionalBoundedString(record, "projectName"),
    workspaceId,
    workspaceLabel: optionalBoundedString(record, "workspaceLabel"),
    workspacePath: optionalBoundedString(record, "workspacePath"),
    sessionId,
    sessionPath: optionalBoundedString(record, "sessionPath"),
    sessionName: optionalBoundedString(record, "sessionName"),
    firstMessage: optionalBoundedString(record, "firstMessage"),
    archived: optionalFlag(record, "archived"),
    unavailable: optionalFlag(record, "unavailable"),
    navigation,
  };
}

function parseNavigation(value: unknown): AppTabNavigationDto {
  const record = requireRecord(value, "Tab navigation must be an object");
  return {
    machineId: requireBoundedString(record, "machineId"),
    projectId: optionalBoundedString(record, "projectId"),
    workspaceId: optionalBoundedString(record, "workspaceId"),
    sessionId: optionalBoundedString(record, "sessionId"),
    tool: optionalBoundedString(record, "tool"),
    view: optionalBoundedString(record, "view"),
    surface: parseSurface(record["surface"]),
  };
}

function parseSurface(value: unknown): AppTabSurfaceDto {
  if (value === undefined) return {};
  const record = requireRecord(value, "Tab surface must be an object");
  return {
    selectedFilePath: optionalBoundedString(record, "selectedFilePath"),
    selectedDiffPath: optionalBoundedString(record, "selectedDiffPath"),
    selectedTerminalId: optionalBoundedString(record, "selectedTerminalId"),
  };
}

function cloneTab(tab: AppTabDto): AppTabDto {
  return { ...tab, navigation: { ...tab.navigation, surface: { ...tab.navigation.surface } } };
}

function requireRecord(value: unknown, message: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(message);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireBoundedString(record: Record<string, unknown>, field: string, maxLength = APP_TAB_STRING_MAX_LENGTH): string {
  const value = record[field];
  if (typeof value !== "string" || value === "") throw new Error(`Tab ${field} must be a non-empty string`);
  if (value.length > maxLength) throw new Error(`Tab ${field} exceeds its length limit`);
  return value;
}

function optionalBoundedString(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error(`Tab ${field} must be a string`);
  if (value.length > APP_TAB_STRING_MAX_LENGTH) throw new Error(`Tab ${field} exceeds its length limit`);
  return value;
}

function optionalFlag(record: Record<string, unknown>, field: string): true | undefined {
  return record[field] === true ? true : undefined;
}
