// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { initialAppState, type AppState } from "../appState";
import { tabsApi, type AppTabsSnapshot } from "../api";
import { readRoute, type ParsedAppRoute } from "../route";
import { messageNavigationEntries, type MessageNavigationEntry } from "../messageNavigator";
import { AppTabStore, type AppTab, type AppTabLocation, type AppTabsState } from "../openSessionTabs";
import { SessionController } from "../controllers/sessionController";
import { machineSessionKey } from "../machineKeys";
import { loadDraft, saveDraft } from "../promptDraftStorage";
import { clearStagedAttachments, loadStagedAttachments, saveStagedAttachments, type PendingAttachment } from "../promptAttachmentStaging";
import { PluginRegistry } from "../plugins/registry";
import { PiWebApp } from "./PiWebApp";

const apps = new Set<PiWebApp>();

afterEach(async () => {
  for (const app of apps) {
    const plugins: unknown = Reflect.get(app, "plugins");
    if (!(plugins instanceof PluginRegistry)) throw new Error("PiWebApp plugin registry was unavailable");
    await plugins.dispose();
  }
  apps.clear();
  document.body.replaceChildren();
  window.history.replaceState({}, "", "/");
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("PiWebApp cross-device app-tab wiring", () => {
  it("retires a pending message index when switching tabs of the same session", async () => {
    const app = await createApp();
    selectSessionState(app);
    const first = tab("first", "one");
    const second = tab("second", "one");
    applyAppTabsState(app, { tabs: [first, second], activeTabId: first.id });
    const sessions: unknown = Reflect.get(app, "sessions");
    if (!(sessions instanceof SessionController)) throw new Error("Missing session controller");
    let finish!: (complete: boolean) => void;
    vi.spyOn(sessions, "loadAllMessages").mockReturnValue(new Promise<boolean>((resolve) => { finish = resolve; }));
    const open: unknown = Reflect.get(app, "openMessageNavigator");
    if (typeof open !== "function") throw new Error("Missing message navigator");
    const loading: unknown = open.call(app);
    expect(Reflect.get(app, "messageNavigatorOpen")).toBe(true);
    expect(Reflect.get(app, "messageNavigatorLoading")).toBe(true);

    applyAppTabsState(app, { tabs: [first, second], activeTabId: second.id });
    finish(false);
    await loading;

    expect(Reflect.get(app, "messageNavigatorOpen")).toBe(false);
    expect(Reflect.get(app, "messageNavigatorLoading")).toBe(false);
    expect(Reflect.get(app, "messageNavigatorIncomplete")).toBe(false);
  });

  it("retires a delayed message jump even after switching away and back to the same tab", async () => {
    const app = await createApp();
    selectSessionState(app);
    const first = tab("first", "one");
    const second = tab("second", "one");
    applyAppTabsState(app, { tabs: [first, second], activeTabId: first.id });
    let finish!: (complete: boolean) => void;
    Object.defineProperty(app, "updateComplete", { configurable: true, value: new Promise<boolean>((resolve) => { finish = resolve; }) });
    const navigateToMessage = vi.fn<(entry: MessageNavigationEntry) => void>();
    Object.defineProperty(app, "chatView", { configurable: true, value: { updateComplete: Promise.resolve(true), navigateToMessage } });
    const entry = messageNavigationEntries([{ entryId: "prompt", role: "user", parts: [{ type: "text", text: "Prompt" }] }])[0];
    if (entry === undefined) throw new Error("Missing message target");
    const pick: unknown = Reflect.get(app, "handlePickNavigableMessage");
    if (typeof pick !== "function") throw new Error("Missing navigator selection boundary");
    const jumping: unknown = pick.call(app, entry);

    applyAppTabsState(app, { tabs: [first, second], activeTabId: second.id });
    applyAppTabsState(app, { tabs: [first, second], activeTabId: first.id });
    finish(true);
    await jumping;

    expect(navigateToMessage).not.toHaveBeenCalled();
  });

  it("cancels finder work when switching tabs without closing unrelated overlays", async () => {
    const app = await createApp();
    const first = tab("first", "one");
    const second = tab("second", "one");
    applyAppTabsState(app, { tabs: [first, second], activeTabId: first.id });
    Reflect.set(app, "state", { ...initialAppState(), sessionSearchDialogOpen: true, actionPaletteOpen: true });
    const controller = new AbortController();
    const controllers = new Set([controller]);
    Reflect.set(app, "sessionSearchControllers", controllers);

    applyAppTabsState(app, { tabs: [first, second], activeTabId: second.id });

    expect(controller.signal.aborted).toBe(true);
    expect(controllers.size).toBe(0);
    expect(Reflect.get(app, "state")).toMatchObject({ sessionSearchDialogOpen: false, actionPaletteOpen: true });
  });

  it("moves each tab's draft and staged attachments when a session identity is replaced", async () => {
    const app = await createApp();
    selectSessionState(app);
    const store: unknown = Reflect.get(app, "appTabStore");
    if (!(store instanceof AppTabStore)) throw new Error("Missing app tab store");
    store.create(location("one"));
    store.create(location("one"));
    const state = store.state();
    applyAppTabsState(app, state);
    const replacementId = "replacement";
    const keys = state.tabs.map((tab) => ({
      previous: `tab:${tab.id}:${machineSessionKey("local", "one")}`,
      next: `tab:${tab.id}:${machineSessionKey("local", replacementId)}`,
    }));
    const attachment: PendingAttachment = { id: "attachment", kind: "file", name: "notes.txt", mimeType: "text/plain", data: "aGk=", size: 2 };
    const active = keys[1];
    if (active === undefined) throw new Error("Missing active tab");
    for (const key of keys) saveDraft(key.previous, "Stored draft");
    const saveDraftState = vi.fn(() => {
      saveDraft(active.previous, "Live draft");
      saveStagedAttachments(active.previous, [attachment]);
    });
    Object.defineProperty(app, "promptEditor", { configurable: true, value: { saveDraftState } });
    const replace: unknown = Reflect.get(app, "replaceSessionInAppTabs");
    if (typeof replace !== "function") throw new Error("Missing tab session replacement");
    try {
      replace.call(app, "local", "one", { id: replacementId, cwd: "/repo", path: "/repo/replacement.jsonl", created: "t", modified: "t", messageCount: 0, firstMessage: "" });

      expect(saveDraftState).toHaveBeenCalledOnce();
      expect(keys.map((key) => loadDraft(key.next))).toEqual(["Stored draft", "Live draft"]);
      expect(keys.map((key) => loadDraft(key.previous))).toEqual(["", ""]);
      expect(loadStagedAttachments(active.next)).toEqual([attachment]);
      expect(loadStagedAttachments(active.previous)).toEqual([]);
      expect(store.state().tabs.map((tab) => tab.sessionId)).toEqual([replacementId, replacementId]);
    } finally {
      for (const key of keys) {
        clearStagedAttachments(key.previous);
        clearStagedAttachments(key.next);
      }
    }
  });

  it("selects the neighboring tab when a remote update closes the active tab", async () => {
    const app = await createApp();
    const active = tab("active", "one");
    const neighbor = tab("neighbor", "two");
    applyAppTabsState(app, { tabs: [active, neighbor], activeTabId: active.id });
    const selectAppTab = vi.fn<(tab: AppTab, options: { rememberCurrent?: boolean }) => Promise<void>>().mockResolvedValue(undefined);
    if (!Reflect.set(app, "selectAppTab", selectAppTab)) throw new Error("Could not replace app-tab selection boundary");

    await applyExternalAppTabsChange(app, { tabs: [neighbor], activeTabId: "" });

    expect(selectAppTab).toHaveBeenCalledWith(expect.objectContaining({ id: neighbor.id }), { rememberCurrent: false, captureRestoredLocation: false });
  });

  it("follows repeated same-ID remote retargets without sending from the retired composer or orphaning its draft", async () => {
    const first = tab("shared", "one");
    const second = tab(first.id, "two");
    const latest = tab(first.id, "three");
    const api = mockSharedTabs([first]);
    const app = await createApp();
    const store = appTabStore(app);
    await store.refresh();
    selectSessionState(app);
    const draftKey = `tab:${first.id}:${machineSessionKey("local", "one")}`;
    const attachment: PendingAttachment = { id: "attachment", kind: "file", name: "notes.txt", mimeType: "text/plain", data: "aGk=", size: 2 };
    const saveDraftState = vi.fn(() => {
      if (appState(app).selectedSession?.id !== "one") return;
      saveDraft(draftKey, "Keep this in the first conversation");
      saveStagedAttachments(draftKey, [attachment]);
    });
    Object.defineProperty(app, "promptEditor", { configurable: true, value: { saveDraftState } });
    const sessions = sessionController(app);
    const send = vi.spyOn(sessions, "send").mockResolvedValue(true);
    const oldSend = composerSendHandler(app, draftKey);
    let releaseFirst!: (restored: boolean) => void;
    const firstRestore = new Promise<boolean>((resolve) => { releaseFirst = resolve; });
    const join = vi.fn((destination: { sessionId?: string }) => {
      window.history.replaceState({}, "", `?project=project&workspace=workspace&session=${destination.sessionId ?? ""}`);
      if (destination.sessionId === "two") return firstRestore;
      selectSessionState(app, "three");
      return Promise.resolve(true);
    });
    Reflect.set(app, "commitAndRestoreNavigation", join);
    useImmediateScrollTransition(app);

    api.publish([second]);
    await store.refresh();
    expect(Reflect.get(app, "appTabs")).toEqual([expect.objectContaining({ id: "shared", sessionId: "two" }), expect.objectContaining({ sessionId: "one" })]);
    expect(appState(app).selectedSession).toBeUndefined();
    await expect(oldSend("stale")).resolves.toBe(false);
    const recovery = store.state().tabs.find((candidate) => candidate.sessionId === "one");
    if (recovery === undefined) throw new Error("Missing draft recovery tab");
    const recoveryKey = `tab:${recovery.id}:${machineSessionKey("local", "one")}`;
    try {
      expect(loadDraft(recoveryKey)).toBe("Keep this in the first conversation");
      expect(loadStagedAttachments(recoveryKey)).toEqual([attachment]);
      expect(loadDraft(`tab:${first.id}:${machineSessionKey("local", "two")}`)).toBe("");
      // Let the recovery write acknowledge, then deliver a newer retarget while the first join is still pending.
      await vi.waitFor(() => { expect(api.replace).toHaveBeenCalledOnce(); });
      api.publish([latest, recovery]);
      await store.refresh();
      await vi.waitFor(() => { expect(Reflect.get(app, "remoteAppTabTransition")).toBeUndefined(); });
      const newSend = composerSendHandler(app, `tab:${first.id}:${machineSessionKey("local", "three")}`);
      await expect(newSend("new destination")).resolves.toBe(true);
      releaseFirst(true);
      await firstRestore;
      await expect(oldSend("still stale")).resolves.toBe(false);
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0]?.[0]).toBe("new destination");
      expect(readRoute().sessionId).toBe("three");
      expect(store.state().activeTabId).toBe(first.id);
      expect(join).toHaveBeenCalledTimes(2);
    } finally {
      releaseFirst(false);
      clearStagedAttachments(draftKey);
      clearStagedAttachments(recoveryKey);
    }
  });

  it("uses the remembered duplicate on reload, but activates another tab for a different deep link without rewriting either", async () => {
    const one = tab("first", "one");
    const duplicate = tab("duplicate", "one");
    const other = tab("other", "two");
    const api = mockSharedTabs([one, duplicate, other]);
    const firstWindow = await createApp();
    await appTabStore(firstWindow).refresh();
    appTabStore(firstWindow).activate(duplicate.id);
    const key = `tab:${duplicate.id}:${machineSessionKey("local", "one")}`;
    saveDraft(key, "Duplicate tab draft");

    const reloaded = await createApp();
    mockStartupNavigation(reloaded);
    await startAt(reloaded, "?project=project&workspace=workspace&session=one");
    expect(appTabStore(reloaded).state().activeTabId).toBe(duplicate.id);
    expect(loadDraft(key)).toBe("Duplicate tab draft");

    const deepLinked = await createApp();
    mockStartupNavigation(deepLinked);
    await startAt(deepLinked, "?session=two");
    expect(appTabStore(deepLinked).state().activeTabId).toBe(other.id);
    expect(appTabStore(deepLinked).state().tabs.map(({ id, sessionId }) => [id, sessionId])).toEqual([[one.id, "one"], [duplicate.id, "one"], [other.id, "two"]]);
    expect(api.replace).not.toHaveBeenCalled();
  });

  it("does not hijack a shared tab for an unmatched bare link; appends only when the target resolves", async () => {
    const first = tab("first", "one");
    const api = mockSharedTabs([first]);
    const unresolved = await createApp();
    mockStartupNavigation(unresolved, { resolveSession: false });
    await startAt(unresolved, "?session=missing");
    expect(appTabStore(unresolved).state().activeTabId).toBe("");
    expect(api.replace).not.toHaveBeenCalled();
    expect(readRoute().sessionId).toBe("missing");

    const linked = await createApp();
    mockStartupNavigation(linked);
    await startAt(linked, "?session=new");
    const state = appTabStore(linked).state();
    expect(state.tabs.map(({ sessionId }) => sessionId)).toEqual(["one", "new"]);
    expect(state.tabs[0]?.id).toBe(first.id);
    expect(state.tabs[1]?.id).toBe(state.activeTabId);
    expect(api.replace).toHaveBeenCalledOnce();
  });

  it("does not write a replacement tab when a remote update removes every tab", async () => {
    const app = await createApp();
    const active = tab("active", "one");
    applyAppTabsState(app, { tabs: [active], activeTabId: active.id });
    const replaceAllAppTabsWithBlank = vi.fn();
    const deselectSession = vi.fn();
    if (!Reflect.set(app, "replaceAllAppTabsWithBlank", replaceAllAppTabsWithBlank)) throw new Error("Could not replace blank-tab boundary");
    const sessions: unknown = Reflect.get(app, "sessions");
    if (typeof sessions !== "object" || sessions === null || !Reflect.set(sessions, "deselectSession", deselectSession)) throw new Error("Could not replace session boundary");

    await applyExternalAppTabsChange(app, { tabs: [], activeTabId: "" });

    expect(replaceAllAppTabsWithBlank).not.toHaveBeenCalled();
    expect(deselectSession).toHaveBeenCalledOnce();
  });
});

async function createApp(): Promise<PiWebApp> {
  // Keep module-relative assets on the browser HTTP(S) boundary, not Node file URLs.
  const app = new PiWebApp();
  apps.add(app);
  const ready: unknown = Reflect.get(app, "builtInPluginsReady");
  if (!(ready instanceof Promise)) throw new Error("PiWebApp built-in plugin readiness was unavailable");
  await ready;
  return app;
}

function appState(app: PiWebApp): AppState {
  // oxlint-disable-next-line typescript/consistent-type-assertions
  return Reflect.get(app, "state") as AppState;
}

const localMachine = { id: "local", name: "Local", kind: "local", createdAt: "now", updatedAt: "now" } as const;

function selectSessionState(app: PiWebApp, id = "one"): void {
  Reflect.set(app, "state", {
    ...initialAppState(),
    machines: [localMachine],
    selectedMachine: localMachine,
    selectedProject: { id: "project", name: "Project", path: "/repo", createdAt: "now" },
    selectedWorkspace: { id: "workspace", projectId: "project", label: "main", path: "/repo", isMain: true, effectiveConfig: {} },
    selectedSession: { id, cwd: "/repo", path: `/repo/${id}.jsonl`, created: "t", modified: "t", messageCount: 1, firstMessage: "Prompt" },
  } satisfies AppState);
}

function appTabStore(app: PiWebApp): AppTabStore {
  const store: unknown = Reflect.get(app, "appTabStore");
  if (!(store instanceof AppTabStore)) throw new Error("Missing app tab store");
  return store;
}

function sessionController(app: PiWebApp): SessionController {
  const sessions: unknown = Reflect.get(app, "sessions");
  if (!(sessions instanceof SessionController)) throw new Error("Missing session controller");
  return sessions;
}

function composerSendHandler(app: PiWebApp, key: string): (text: string) => Promise<boolean> {
  const handler: unknown = Reflect.get(app, "promptSendHandler");
  if (typeof handler !== "function") throw new Error("Missing prompt binding");
  const send: unknown = handler.call(app, key);
  if (typeof send !== "function") throw new Error("Missing composer send handler");
  // oxlint-disable-next-line typescript/consistent-type-assertions -- Reflect reads the private composer callback as unknown.
  return send as (text: string) => Promise<boolean>;
}

function mockSharedTabs(tabs: AppTab[]) {
  let snapshot: AppTabsSnapshot = { epoch: "daemon", revision: 1, tabs };
  vi.spyOn(tabsApi, "snapshot").mockImplementation(() => Promise.resolve(snapshot));
  const replace = vi.spyOn(tabsApi, "replace").mockImplementation((request) => {
    snapshot = { ...snapshot, revision: snapshot.revision + 1, tabs: request.tabs };
    return Promise.resolve({ accepted: true, ...snapshot });
  });
  return { replace, publish: (next: AppTab[]) => { snapshot = { ...snapshot, revision: snapshot.revision + 1, tabs: next }; } };
}

function useImmediateScrollTransition(app: PiWebApp): void {
  Reflect.set(app, "withChatScrollTransition", async (action: () => unknown) => { await action(); });
}

function mockStartupNavigation(app: PiWebApp, { resolveSession = true } = {}): void {
  const machines: unknown = Reflect.get(app, "machines");
  const projects: unknown = Reflect.get(app, "projects");
  if (typeof machines !== "object" || machines === null || typeof projects !== "object" || projects === null) throw new Error("Missing startup controllers");
  Reflect.set(machines, "loadMachines", () => {
    Reflect.set(app, "state", { ...appState(app), machines: [localMachine], selectedMachine: localMachine });
    return Promise.resolve(true);
  });
  Reflect.set(projects, "loadProjects", () => Promise.resolve());
  Reflect.set(app, "expandSessionOnlyRoute", (route: ParsedAppRoute) => {
    if (resolveSession && route.projectId === undefined && route.sessionId !== undefined) {
      window.history.replaceState({}, "", `?project=project&workspace=workspace&session=${route.sessionId}`);
    }
    return Promise.resolve();
  });
  Reflect.set(app, "restoreRouteFor", (route: ParsedAppRoute) => {
    if (resolveSession && route.sessionId !== undefined) selectSessionState(app, route.sessionId);
    return Promise.resolve();
  });
  Reflect.set(app, "refreshWorkspaceDeletionRuns", () => Promise.resolve());
  useImmediateScrollTransition(app);
}

async function startAt(app: PiWebApp, query: string): Promise<void> {
  window.history.replaceState({}, "", `/${query}`);
  const start: unknown = Reflect.get(app, "loadAppTabsAndRestoreRoute");
  if (typeof start !== "function") throw new Error("Missing app startup");
  await start.call(app);
}

function applyAppTabsState(app: PiWebApp, state: AppTabsState): void {
  const apply: unknown = Reflect.get(app, "applyAppTabsState");
  if (typeof apply !== "function") throw new Error("PiWebApp.applyAppTabsState was unavailable");
  apply.call(app, state);
}

async function applyExternalAppTabsChange(app: PiWebApp, state: AppTabsState): Promise<void> {
  const apply: unknown = Reflect.get(app, "applyExternalAppTabsChange");
  if (typeof apply !== "function") throw new Error("PiWebApp.applyExternalAppTabsChange was unavailable");
  await apply.call(app, state);
}

function tab(id: string, sessionId: string): AppTab {
  return { ...location(sessionId), id };
}

function location(sessionId: string): AppTabLocation {
  return {
    machineId: "local",
    machineName: "local",
    projectId: "project",
    projectName: "project",
    workspaceId: "workspace",
    workspaceLabel: "main",
    workspacePath: "/repo",
    sessionId,
    sessionPath: `/repo/${sessionId}.jsonl`,
    sessionName: sessionId,
    firstMessage: sessionId,
    navigation: { machineId: "local", projectId: "project", workspaceId: "workspace", sessionId, view: "chat", surface: {} },
  };
}
