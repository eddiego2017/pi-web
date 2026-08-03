import { afterEach, describe, expect, it, vi } from "vitest";
import { AppTabStore, type AppTab, type AppTabLocation, type AppTabsState } from "../openSessionTabs";
import { PiWebApp } from "./PiWebApp";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("PiWebApp cross-window app-tab wiring", () => {
  it("selects the neighboring tab when another window closes the active tab", async () => {
    const storage = installBrowserStorage();
    const app = new PiWebApp();
    const appStore = appTabStore(app);
    applyAppTabsState(app, appStore.create(location("one")));
    applyAppTabsState(app, appStore.create(location("two")));
    applyAppTabsState(app, appStore.activate(appStore.state().tabs[0]?.id ?? ""));
    const [active, neighbor] = appStore.state().tabs;
    if (active === undefined || neighbor === undefined) throw new Error("Expected two app tabs");

    const otherWindow = new AppTabStore(storage, undefined);
    otherWindow.close(active.id);
    const selectAppTab = vi.fn<(tab: AppTab, options: { rememberCurrent?: boolean }) => Promise<void>>().mockResolvedValue(undefined);
    if (!Reflect.set(app, "selectAppTab", selectAppTab)) throw new Error("Could not replace app-tab selection boundary");

    await applyExternalAppTabsChange(app);

    expect(selectAppTab).toHaveBeenCalledWith(expect.objectContaining({ id: neighbor.id }), { rememberCurrent: false });
  });

  it("creates one replacement blank tab when another window removes every tab", async () => {
    const storage = installBrowserStorage();
    const app = new PiWebApp();
    const appStore = appTabStore(app);
    applyAppTabsState(app, appStore.create(location("one")));
    const active = appStore.state().tabs[0];
    if (active === undefined) throw new Error("Expected an active app tab");

    new AppTabStore(storage, undefined).close(active.id);
    const replaceAllAppTabsWithBlank = vi.fn();
    if (!Reflect.set(app, "replaceAllAppTabsWithBlank", replaceAllAppTabsWithBlank)) throw new Error("Could not replace blank-tab boundary");

    await applyExternalAppTabsChange(app);

    expect(replaceAllAppTabsWithBlank).toHaveBeenCalledOnce();
  });
});

function installBrowserStorage() {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  vi.stubGlobal("window", {
    location: { search: "" },
    localStorage: storage,
    sessionStorage: storage,
    matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }),
  });
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("sessionStorage", storage);
  return storage;
}

function appTabStore(app: PiWebApp): AppTabStore {
  const store: unknown = Reflect.get(app, "appTabStore");
  if (!(store instanceof AppTabStore)) throw new Error("PiWebApp AppTabStore was unavailable");
  return store;
}

function applyAppTabsState(app: PiWebApp, state: AppTabsState): void {
  const apply: unknown = Reflect.get(app, "applyAppTabsState");
  if (typeof apply !== "function") throw new Error("PiWebApp.applyAppTabsState was unavailable");
  apply.call(app, state);
}

async function applyExternalAppTabsChange(app: PiWebApp): Promise<void> {
  const apply: unknown = Reflect.get(app, "applyExternalAppTabsChange");
  if (typeof apply !== "function") throw new Error("PiWebApp.applyExternalAppTabsChange was unavailable");
  await apply.call(app);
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
    navigation: {
      machineId: "local",
      projectId: "project",
      workspaceId: "workspace",
      sessionId,
      view: "chat",
      surface: {},
    },
  };
}
