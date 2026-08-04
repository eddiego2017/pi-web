import { describe, expect, it } from "vitest";
import {
  APP_TAB_ID_MAX_LENGTH,
  APP_TAB_STRING_MAX_LENGTH,
  APP_TABS_LIMIT,
  type AppTabDto,
  type AppTabsReplaceRequest,
} from "../../shared/apiTypes.js";
import { AppTabsStore, parseAppTabsReplaceRequest } from "./appTabsStore.js";

describe("AppTabsStore", () => {
  it("starts empty and clones replacements and snapshots", () => {
    const store = new AppTabsStore();
    const request: AppTabsReplaceRequest = { baseRevision: 0, tabs: [appTab("tab-1")] };

    expect(store.snapshot()).toEqual({ revision: 0, tabs: [] });

    const result = store.replace(request);
    const requestTab = firstTab(request.tabs);
    const snapshotTab = firstTab(result.snapshot.tabs);
    requestTab.machineName = "mutated request";
    requestTab.navigation.surface.selectedFilePath = "/mutated-request.ts";
    snapshotTab.machineName = "mutated snapshot";
    snapshotTab.navigation.surface.selectedFilePath = "/mutated-snapshot.ts";

    expect(result.accepted).toBe(true);
    expect(store.snapshot()).toEqual({ revision: 1, tabs: [appTab("tab-1")] });
  });

  it("accepts a matching revision and rejects a stale compare-and-set without changing state", () => {
    const store = new AppTabsStore();

    expect(store.replace({ baseRevision: 0, tabs: [appTab("tab-1")] })).toMatchObject({
      accepted: true,
      snapshot: { revision: 1, tabs: [{ id: "tab-1" }] },
    });

    const conflict = store.replace({ baseRevision: 0, tabs: [appTab("stale-tab")] });

    expect(conflict).toMatchObject({
      accepted: false,
      snapshot: { revision: 1, tabs: [{ id: "tab-1" }] },
    });
    expect(store.snapshot().tabs.map((tab) => tab.id)).toEqual(["tab-1"]);
  });
});

describe("parseAppTabsReplaceRequest", () => {
  it("rejects duplicate tab ids", () => {
    expect(() => parseAppTabsReplaceRequest({
      baseRevision: 0,
      tabs: [appTab("duplicate"), appTab("duplicate")],
    })).toThrow("tabs must have unique ids");
  });

  it("enforces tab count and string length limits", () => {
    const tooManyTabs = Array.from({ length: APP_TABS_LIMIT + 1 }, (_, index) => appTab(`tab-${String(index)}`));

    expect(() => parseAppTabsReplaceRequest({ baseRevision: 0, tabs: tooManyTabs })).toThrow("tabs exceeds the tab limit");
    expect(() => parseAppTabsReplaceRequest({
      baseRevision: 0,
      tabs: [appTab("x".repeat(APP_TAB_ID_MAX_LENGTH + 1))],
    })).toThrow("Tab id exceeds its length limit");
    expect(() => parseAppTabsReplaceRequest({
      baseRevision: 0,
      tabs: [{ ...appTab("tab-1"), machineName: "x".repeat(APP_TAB_STRING_MAX_LENGTH + 1) }],
    })).toThrow("Tab machineName exceeds its length limit");
  });

  it.each([
    {
      name: "missing navigation",
      request: { baseRevision: 0, tabs: [{ ...appTab("tab-1"), navigation: undefined }] },
      error: "Tab navigation must be an object",
    },
    {
      name: "a navigation for another machine",
      request: {
        baseRevision: 0,
        tabs: [{ ...appTab("tab-1"), navigation: { ...appTab("tab-1").navigation, machineId: "other" } }],
      },
      error: "Tab navigation must match its machineId",
    },
    {
      name: "navigation with a different session",
      request: {
        baseRevision: 0,
        tabs: [{ ...appTab("tab-1"), navigation: { ...appTab("tab-1").navigation, sessionId: "other" } }],
      },
      error: "Tab navigation must match its location identity",
    },
    {
      name: "an array surface",
      request: {
        baseRevision: 0,
        tabs: [{ ...appTab("tab-1"), navigation: { ...appTab("tab-1").navigation, surface: [] } }],
      },
      error: "Tab surface must be an object",
    },
    {
      name: "an empty navigation machine id",
      request: {
        baseRevision: 0,
        tabs: [{ ...appTab("tab-1"), navigation: { ...appTab("tab-1").navigation, machineId: "" } }],
      },
      error: "Tab machineId must be a non-empty string",
    },
  ])("rejects $name", ({ request, error }) => {
    expect(() => parseAppTabsReplaceRequest(request)).toThrow(error);
  });
});

function firstTab(tabs: AppTabDto[]): AppTabDto {
  const tab = tabs[0];
  if (tab === undefined) throw new Error("Expected a tab fixture");
  return tab;
}

function appTab(id: string): AppTabDto {
  return {
    id,
    machineId: "local",
    machineName: "Local machine",
    projectId: "project-1",
    projectName: "Project One",
    workspaceId: "workspace-1",
    workspaceLabel: "Main",
    workspacePath: "/repo",
    sessionId: "session-1",
    sessionPath: "/repo/session.jsonl",
    sessionName: "Shared tabs",
    firstMessage: "Implement shared tabs",
    navigation: {
      machineId: "local",
      projectId: "project-1",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      tool: "chat",
      view: "session",
      surface: { selectedFilePath: "/repo/src/index.ts" },
    },
  };
}
