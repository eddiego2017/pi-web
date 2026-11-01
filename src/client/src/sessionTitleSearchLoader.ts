import type { Project, SessionInfo, SessionSearchResponse, Workspace } from "./api";
import { sessionTitleSearchResults } from "../../shared/sessionTitleSearch";
import { mapWithConcurrency } from "../../shared/mapWithConcurrency";

export interface SessionTitleSearchLoaderInput {
  query: string;
  scope: "workspace" | "all";
  projects: readonly Project[];
  workspacesByProjectId: Readonly<Record<string, readonly Workspace[]>>;
  selectedWorkspace?: Workspace;
  selectedSessions: readonly SessionInfo[];
  /** Finder-lifetime cache, owned and scoped to the selected machine by the host. */
  sessionCache?: Map<string, readonly SessionInfo[]>;
  signal: AbortSignal;
  listProjectWorkspaces(projectId: string, signal: AbortSignal): Promise<readonly Workspace[]>;
  listSessions(cwd: string, signal: AbortSignal): Promise<readonly SessionInfo[]>;
  onUpdate(response: SessionSearchResponse, scannedCount: number): void;
}

/** Cached titles render immediately; discovery and session reads each have four workers. */
export async function loadSessionTitleSearch(input: SessionTitleSearchLoaderInput): Promise<void> {
  input.signal.throwIfAborted();
  const sessionsByCwd = new Map<string, readonly SessionInfo[]>();
  let scannedCount = 0;
  const selectedCwd = input.selectedWorkspace?.path;
  const emitUpdate = () => {
    input.signal.throwIfAborted();
    input.onUpdate({ results: sessionTitleSearchResults([...sessionsByCwd.values()].flat(), input.query), truncated: false }, scannedCount);
  };
  const includeCached = (cwd: string) => {
    const cached = input.sessionCache?.get(cwd);
    if (cached !== undefined) sessionsByCwd.set(cwd, cached);
  };
  if (input.scope === "all") for (const cwd of input.sessionCache?.keys() ?? []) includeCached(cwd);
  else if (selectedCwd !== undefined) includeCached(selectedCwd);
  if (selectedCwd !== undefined) {
    const selectedSessions = input.selectedSessions.filter((session) => session.cwd === selectedCwd);
    if (selectedSessions.length > 0) sessionsByCwd.set(selectedCwd, selectedSessions);
  }
  if (sessionsByCwd.size > 0) emitUpdate();

  const loadingCwds = new Set<string>();
  const failures: unknown[] = [];
  const loadWorkspace = async (workspace: Workspace) => {
    input.signal.throwIfAborted();
    if (loadingCwds.has(workspace.path)) return;
    loadingCwds.add(workspace.path);
    const cached = input.sessionCache?.get(workspace.path);
    if (cached !== undefined) {
      sessionsByCwd.set(workspace.path, cached);
      return;
    }
    try {
      const sessions = await input.listSessions(workspace.path, input.signal);
      input.signal.throwIfAborted();
      scannedCount += sessions.length;
      input.sessionCache?.set(workspace.path, sessions);
      sessionsByCwd.set(workspace.path, sessions);
      emitUpdate();
    } catch (error) {
      input.signal.throwIfAborted();
      failures.push(error);
    }
  };

  if (input.scope === "workspace") {
    if (input.selectedWorkspace !== undefined) await loadWorkspace(input.selectedWorkspace);
  } else {
    const cachedWorkspaces = [
      ...(input.selectedWorkspace === undefined ? [] : [input.selectedWorkspace]),
      ...input.projects.flatMap((project) => input.workspacesByProjectId[project.id] ?? []),
    ];
    const undiscovered = input.projects.filter((project) => input.workspacesByProjectId[project.id] === undefined);
    const [, discovered] = await Promise.all([
      mapWithConcurrency(cachedWorkspaces, 4, loadWorkspace, input.signal),
      mapWithConcurrency(undiscovered, 4, async (project) => {
        try {
          return await input.listProjectWorkspaces(project.id, input.signal);
        } catch (error) {
          input.signal.throwIfAborted();
          failures.push(error);
          return [];
        }
      }, input.signal),
    ]);
    await mapWithConcurrency(discovered.flat(), 4, loadWorkspace, input.signal);
  }
  input.signal.throwIfAborted();
  if (sessionsByCwd.size === 0 && failures.length > 0) throw failures[0];
  emitUpdate();
}
