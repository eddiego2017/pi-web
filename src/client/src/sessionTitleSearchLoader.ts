import type { Project, SessionInfo, SessionSearchResponse, Workspace } from "./api";
import { sessionTitleSearchResults } from "../../shared/sessionTitleSearch";

export interface SessionTitleSearchLoaderInput {
  query: string;
  scope: "workspace" | "all";
  projects: readonly Project[];
  workspacesByProjectId: Readonly<Record<string, readonly Workspace[]>>;
  selectedWorkspace?: Workspace;
  selectedSessions: readonly SessionInfo[];
  signal: AbortSignal;
  listProjectWorkspaces(projectId: string): Promise<readonly Workspace[]>;
  listSessions(cwd: string, signal: AbortSignal): Promise<readonly SessionInfo[]>;
  onUpdate(response: SessionSearchResponse, scannedCount: number): void;
}

/**
 * Loads title-search candidates incrementally. Cached sessions render first;
 * all-project searches then update whenever each workspace request completes.
 */
export async function loadSessionTitleSearch(input: SessionTitleSearchLoaderInput): Promise<void> {
  const sessionsByCwd = new Map<string, readonly SessionInfo[]>();
  let scannedCount = 0;
  const selectedCwd = input.selectedWorkspace?.path;
  if (selectedCwd !== undefined) {
    const selectedSessions = input.selectedSessions.filter((session) => session.cwd === selectedCwd);
    if (selectedSessions.length > 0) {
      sessionsByCwd.set(selectedCwd, selectedSessions);
      emitUpdate(input, sessionsByCwd, scannedCount);
    }
  }

  if (input.scope === "workspace") {
    if (selectedCwd === undefined) {
      emitUpdate(input, sessionsByCwd, scannedCount);
      return;
    }
    try {
      const sessions = await input.listSessions(selectedCwd, input.signal);
      input.signal.throwIfAborted();
      scannedCount += sessions.length;
      sessionsByCwd.set(selectedCwd, sessions);
      emitUpdate(input, sessionsByCwd, scannedCount);
    } catch (error) {
      if (input.signal.aborted) throw error;
      if (!sessionsByCwd.has(selectedCwd)) throw error;
    }
    return;
  }

  const loadingCwds = new Set<string>();
  const failures: unknown[] = [];
  let completedRequests = 0;
  const loadWorkspace = async (workspace: Workspace) => {
    if (loadingCwds.has(workspace.path)) return;
    loadingCwds.add(workspace.path);
    try {
      const sessions = await input.listSessions(workspace.path, input.signal);
      input.signal.throwIfAborted();
      completedRequests += 1;
      scannedCount += sessions.length;
      sessionsByCwd.set(workspace.path, sessions);
      emitUpdate(input, sessionsByCwd, scannedCount);
    } catch (error) {
      if (input.signal.aborted) throw error;
      failures.push(error);
    }
  };

  const loads: Promise<void>[] = [];
  if (input.selectedWorkspace !== undefined) loads.push(loadWorkspace(input.selectedWorkspace));
  for (const project of input.projects) {
    loads.push((async () => {
      try {
        const cached = input.workspacesByProjectId[project.id];
        const workspaces = cached ?? await input.listProjectWorkspaces(project.id);
        input.signal.throwIfAborted();
        await Promise.all(workspaces.map(loadWorkspace));
      } catch (error) {
        if (input.signal.aborted) throw error;
        failures.push(error);
      }
    })());
  }
  await Promise.all(loads);

  if (completedRequests === 0 && sessionsByCwd.size === 0 && failures.length > 0) throw failures[0];
  if (sessionsByCwd.size === 0) emitUpdate(input, sessionsByCwd, scannedCount);
}

function emitUpdate(input: SessionTitleSearchLoaderInput, sessionsByCwd: ReadonlyMap<string, readonly SessionInfo[]>, scannedCount: number): void {
  if (input.signal.aborted) return;
  input.onUpdate({ results: sessionTitleSearchResults([...sessionsByCwd.values()].flat(), input.query), truncated: false }, scannedCount);
}
