import type { SessionInfo, Workspace } from "../api";

const MAX_CACHED_SESSION_LISTS = 100;

type WorkspaceIdentity = Pick<Workspace, "projectId" | "id" | "path">;

interface SessionListScope {
  machineId: string;
  projectId: string;
}

interface SessionListSnapshot extends SessionListScope {
  sessions: SessionInfo[];
}

interface SessionListLoad extends SessionListScope {
  promise: Promise<SessionInfo[]>;
  valid: boolean;
}

interface SessionListConsumer {
  promise: Promise<SessionInfo[]>;
  isCurrent: () => boolean;
}

/** Ephemeral metadata only; provider authority and chat loading remain with their owners. */
export class WorkspaceSessionLists {
  private readonly snapshots = new Map<string, SessionListSnapshot>();
  private readonly loads = new Map<string, SessionListLoad>();

  has(machineId: string, workspace: WorkspaceIdentity): boolean {
    return this.snapshots.has(sessionListKey(machineId, workspace));
  }

  cached(machineId: string, workspace: WorkspaceIdentity): SessionInfo[] | undefined {
    const key = sessionListKey(machineId, workspace);
    const snapshot = this.snapshots.get(key);
    if (snapshot === undefined) return undefined;
    this.snapshots.delete(key);
    this.snapshots.set(key, snapshot);
    return [...snapshot.sessions];
  }

  remember(machineId: string, workspace: WorkspaceIdentity, sessions: readonly SessionInfo[]): void {
    const key = sessionListKey(machineId, workspace);
    this.snapshots.delete(key);
    this.snapshots.set(key, { machineId, projectId: workspace.projectId, sessions: [...sessions] });
    while (this.snapshots.size > MAX_CACHED_SESSION_LISTS) {
      const oldest = this.snapshots.keys().next();
      if (oldest.done === true) break;
      this.snapshots.delete(oldest.value);
    }
  }

  pending(machineId: string, workspace: WorkspaceIdentity, signal?: AbortSignal): SessionListConsumer | undefined {
    const request = this.loads.get(sessionListKey(machineId, workspace));
    return request === undefined ? undefined
      : { promise: waitForConsumer(request.promise, signal), isCurrent: () => request.valid };
  }

  load(machineId: string, workspace: WorkspaceIdentity, fetch: () => Promise<SessionInfo[]>, signal?: AbortSignal): SessionListConsumer {
    const key = sessionListKey(machineId, workspace);
    let load = this.loads.get(key);
    if (load === undefined) {
      const request: SessionListLoad = { machineId, projectId: workspace.projectId, promise: fetch(), valid: true };
      request.promise = request.promise.then((sessions) => {
        if (request.valid) this.remember(machineId, workspace, sessions);
        return sessions;
      }).finally(() => {
        if (this.loads.get(key) === request) this.loads.delete(key);
      });
      this.loads.set(key, request);
      load = request;
    }
    const request = load;
    return { promise: waitForConsumer(request.promise, signal), isCurrent: () => request.valid };
  }

  forgetProject(machineId: string, projectId: string): void {
    this.forget((scope) => scope.machineId === machineId && scope.projectId === projectId);
  }

  forgetMachine(machineId: string): void {
    this.forget((scope) => scope.machineId === machineId);
  }

  private forget(matches: (scope: SessionListScope) => boolean): void {
    for (const [key, snapshot] of this.snapshots) {
      if (matches(snapshot)) this.snapshots.delete(key);
    }
    for (const [key, load] of this.loads) {
      if (!matches(load)) continue;
      load.valid = false;
      this.loads.delete(key);
    }
  }
}

export function sessionListKey(machineId: string, workspace: WorkspaceIdentity): string {
  return JSON.stringify([machineId, workspace.projectId, workspace.id, workspace.path]);
}

function waitForConsumer<T>(request: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return request;
  // A consumer never owns the shared transport, even when it is currently the only waiter.
  return new Promise<T>((resolve, reject) => {
    const abort = () => { reject(new DOMException("Session list selection aborted", "AbortError")); };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    void request.then((result) => {
      signal.removeEventListener("abort", abort);
      resolve(result);
    }, (error: unknown) => {
      signal.removeEventListener("abort", abort);
      reject(error instanceof Error ? error : new Error(String(error), { cause: error }));
    });
  });
}
