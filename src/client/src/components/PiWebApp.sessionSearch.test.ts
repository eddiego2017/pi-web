// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { initialAppState } from "../appState";
import type { SessionSearchResult } from "../api";
import type { NavigationDestinationOptions } from "../controllers/types";
import type { MachineNavigationSnapshot } from "../controllers/machineNavigationMemory";
import { PiWebApp } from "./PiWebApp";

const project = { id: "p1", path: "/repo", name: "Repo", createdAt: "t" };
const workspace = { id: "provider-workspace", projectId: project.id, path: "/provider/worktree", label: "Worktree", isMain: false, effectiveConfig: {} };
const fullId = "12345678-1234-4321-abcd-123456789abc";
const result: SessionSearchResult = {
  session: { id: fullId, path: "/sessions/s.jsonl", cwd: workspace.path, created: "c", modified: "m", messageCount: 1, firstMessage: "found", archived: true },
  matches: [], totalMatches: 0,
};
afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); sessionStorage.clear(); });

function openResult(app: PiWebApp): Promise<void> {
  const open: unknown = Reflect.get(app, "openSessionSearchResult");
  if (!isResultOpener(open)) throw new Error("Missing session search navigation");
  return open.call(app, result);
}
function isResultOpener(value: unknown): value is (this: PiWebApp, result: SessionSearchResult) => Promise<void> {
  return typeof value === "function";
}

it("opens search results through route restoration using provider workspace and full session identity", async () => {
  const app = new PiWebApp();
  Reflect.set(app, "state", { ...initialAppState(), projects: [project], selectedProject: project, selectedWorkspace: workspace, sessionSearchDialogOpen: true });
  const commit = vi.fn<(snapshot: MachineNavigationSnapshot, options?: NavigationDestinationOptions) => Promise<boolean>>(() => Promise.resolve(false));
  Reflect.set(app, "commitAndRestoreNavigation", commit);
  await openResult(app);
  expect(commit).toHaveBeenCalledOnce();
  const [snapshot, options] = commit.mock.calls[0] ?? [];
  expect(snapshot).toMatchObject({
    machineId: "local", projectId: project.id, workspaceId: workspace.id, sessionId: fullId, view: "chat",
  });
  expect(options?.expected).toMatchObject({ machineId: "local" });
});
