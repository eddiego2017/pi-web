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
    const store = new AppTabsStore("daemon-a");
    const request: AppTabsReplaceRequest = { baseEpoch: "daemon-a", baseRevision: 0, tabs: [appTab("tab-1")] };

    expect(store.snapshot()).toEqual({ epoch: "daemon-a", revision: 0, tabs: [] });

    const result = store.replace(request);
    const requestTab = firstTab(request.tabs);
    const snapshotTab = firstTab(result.snapshot.tabs);
    requestTab.machineName = "mutated request";
    requestTab.navigation.surface.contributionQuery = { "pi-web.files.workspace.files--file": "mutated-request.ts" };
    snapshotTab.machineName = "mutated snapshot";
    const snapshotQuery = snapshotTab.navigation.surface.contributionQuery;
    if (snapshotQuery === undefined) throw new Error("Expected contribution query");
    const tags = snapshotQuery["pi-web.files.workspace.files--tag"];
    if (!Array.isArray(tags)) throw new Error("Expected repeated contribution query");
    tags.push("mutated-snapshot");

    expect(result.accepted).toBe(true);
    expect(store.snapshot()).toEqual({ epoch: "daemon-a", revision: 1, tabs: [appTab("tab-1")] });
  });

  it("accepts a matching revision and rejects a stale compare-and-set without changing state", () => {
    const store = new AppTabsStore("daemon-a");

    expect(store.replace({ baseEpoch: "daemon-a", baseRevision: 0, tabs: [appTab("tab-1")] })).toMatchObject({
      accepted: true,
      snapshot: { revision: 1, tabs: [{ id: "tab-1" }] },
    });

    const conflict = store.replace({ baseEpoch: "daemon-a", baseRevision: 0, tabs: [appTab("stale-tab")] });

    expect(conflict).toMatchObject({
      accepted: false,
      snapshot: { revision: 1, tabs: [{ id: "tab-1" }] },
    });
    expect(store.snapshot().tabs.map((tab) => tab.id)).toEqual(["tab-1"]);
  });
});

describe("AppTabsStore epochs", () => {
  it("rejects an old epoch even when the restarted store has the same revision", () => {
    const previous = new AppTabsStore();
    const restarted = new AppTabsStore();
    const before = restarted.snapshot();

    expect(before.epoch).not.toBe(previous.snapshot().epoch);
    expect(before.epoch).not.toBe("");
    expect(restarted.replace({ baseEpoch: previous.snapshot().epoch, baseRevision: before.revision, tabs: [appTab("stale")] })).toEqual({
      accepted: false,
      snapshot: before,
    });
    expect(restarted.snapshot()).toEqual(before);
    expect(restarted.replace({ baseEpoch: before.epoch, baseRevision: before.revision, tabs: [appTab("current")] })).toMatchObject({
      accepted: true,
      snapshot: { epoch: before.epoch, revision: 1, tabs: [{ id: "current" }] },
    });
  });
});

describe("parseAppTabsReplaceRequest", () => {
  it("round-trips contribution-owned file and terminal state without sharing query arrays", () => {
    const tab = appTab("tab-1");
    const parsed = parseAppTabsReplaceRequest({ baseEpoch: "daemon-a", baseRevision: 0, tabs: [tab] });
    expect(parsed).toEqual({ baseEpoch: "daemon-a", baseRevision: 0, tabs: [tab] });
    expect(firstTab(parsed.tabs).navigation.surface.contributionQuery?.["pi-web.files.workspace.files--tag"])
      .not.toBe(tab.navigation.surface.contributionQuery?.["pi-web.files.workspace.files--tag"]);
  });

  it.each([undefined, null, "", 42, "x".repeat(APP_TAB_ID_MAX_LENGTH + 1)])("rejects a missing or invalid epoch: %j", (baseEpoch) => {
    expect(() => parseAppTabsReplaceRequest({ baseEpoch, baseRevision: 0, tabs: [] })).toThrow("baseEpoch");
  });

  it.each([
    { "file": "src/main.ts" },
    { "pi-web.files.workspace.files--file": ["one", 2] },
    { "pi-web.files.workspace.files--file": "x".repeat(4097) },
  ])("rejects invalid contribution query state: %j", (contributionQuery) => {
    const tab = appTab("tab-1");
    expect(() => parseAppTabsReplaceRequest({
      baseEpoch: "daemon-a",
      baseRevision: 0,
      tabs: [{ ...tab, navigation: { ...tab.navigation, surface: { contributionQuery } } }],
    })).toThrow();
  });

  it("rejects duplicate tab ids", () => {
    expect(() => parseAppTabsReplaceRequest({
      baseEpoch: "daemon-a",
      baseRevision: 0,
      tabs: [appTab("duplicate"), appTab("duplicate")],
    })).toThrow("tabs must have unique ids");
  });

  it("enforces tab count and string length limits", () => {
    const tooManyTabs = Array.from({ length: APP_TABS_LIMIT + 1 }, (_, index) => appTab(`tab-${String(index)}`));

    expect(() => parseAppTabsReplaceRequest({ baseEpoch: "daemon-a", baseRevision: 0, tabs: tooManyTabs })).toThrow("tabs exceeds the tab limit");
    expect(() => parseAppTabsReplaceRequest({
      baseEpoch: "daemon-a",
      baseRevision: 0,
      tabs: [appTab("x".repeat(APP_TAB_ID_MAX_LENGTH + 1))],
    })).toThrow("Tab id exceeds its length limit");
    expect(() => parseAppTabsReplaceRequest({
      baseEpoch: "daemon-a",
      baseRevision: 0,
      tabs: [{ ...appTab("tab-1"), machineName: "x".repeat(APP_TAB_STRING_MAX_LENGTH + 1) }],
    })).toThrow("Tab machineName exceeds its length limit");
  });

  it.each([
    {
      name: "missing navigation",
      request: { baseEpoch: "daemon-a", baseRevision: 0, tabs: [{ ...appTab("tab-1"), navigation: undefined }] },
      error: "Tab navigation must be an object",
    },
    {
      name: "a navigation for another machine",
      request: {
        baseEpoch: "daemon-a",
        baseRevision: 0,
        tabs: [{ ...appTab("tab-1"), navigation: { ...appTab("tab-1").navigation, machineId: "other" } }],
      },
      error: "Tab navigation must match its machineId",
    },
    {
      name: "navigation with a different session",
      request: {
        baseEpoch: "daemon-a",
        baseRevision: 0,
        tabs: [{ ...appTab("tab-1"), navigation: { ...appTab("tab-1").navigation, sessionId: "other" } }],
      },
      error: "Tab navigation must match its location identity",
    },
    {
      name: "an array surface",
      request: {
        baseEpoch: "daemon-a",
        baseRevision: 0,
        tabs: [{ ...appTab("tab-1"), navigation: { ...appTab("tab-1").navigation, surface: [] } }],
      },
      error: "Tab surface must be an object",
    },
    {
      name: "an empty navigation machine id",
      request: {
        baseEpoch: "daemon-a",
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
      tool: "pi-web.files:workspace.files",
      view: "chat",
      surface: { contributionQuery: {
        "pi-web.files.workspace.files--file": "src/index.ts",
        "pi-web.files.workspace.files--tag": ["one", "two"],
        "pi-web.terminal.workspace.terminal--terminal": "terminal-1",
      } },
    },
  };
}
