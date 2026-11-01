// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { initialAppState } from "../appState";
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

    expect(selectAppTab).toHaveBeenCalledWith(expect.objectContaining({ id: neighbor.id }), { rememberCurrent: false });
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

function selectSessionState(app: PiWebApp): void {
  Reflect.set(app, "state", {
    ...initialAppState(),
    selectedSession: { id: "one", cwd: "/repo", path: "/repo/one.jsonl", created: "t", modified: "t", messageCount: 1, firstMessage: "Prompt" },
  });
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
