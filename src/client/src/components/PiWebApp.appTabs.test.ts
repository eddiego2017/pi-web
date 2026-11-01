// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppTab, AppTabLocation, AppTabsState } from "../openSessionTabs";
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
