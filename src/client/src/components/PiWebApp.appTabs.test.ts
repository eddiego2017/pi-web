import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppTab, AppTabLocation, AppTabsState } from "../openSessionTabs";
import { PiWebApp } from "./PiWebApp";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("PiWebApp cross-device app-tab wiring", () => {
  it("selects the neighboring tab when a remote update closes the active tab", async () => {
    installBrowserGlobals();
    const app = new PiWebApp();
    const active = tab("active", "one");
    const neighbor = tab("neighbor", "two");
    applyAppTabsState(app, { tabs: [active, neighbor], activeTabId: active.id });
    const selectAppTab = vi.fn<(tab: AppTab, options: { rememberCurrent?: boolean }) => Promise<void>>().mockResolvedValue(undefined);
    if (!Reflect.set(app, "selectAppTab", selectAppTab)) throw new Error("Could not replace app-tab selection boundary");

    await applyExternalAppTabsChange(app, { tabs: [neighbor], activeTabId: "" });

    expect(selectAppTab).toHaveBeenCalledWith(expect.objectContaining({ id: neighbor.id }), { rememberCurrent: false });
  });

  it("does not write a replacement tab when a remote update removes every tab", async () => {
    installBrowserGlobals();
    const app = new PiWebApp();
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

function installBrowserGlobals(): void {
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  vi.stubGlobal("window", {
    location: { href: "https://pi.example.test/", search: "" },
    history: { replaceState: () => undefined, pushState: () => undefined },
    localStorage: storage,
    sessionStorage: storage,
    matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }),
  });
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("sessionStorage", storage);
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
