import type { HydratedImageValue } from "./hydratedImageCache.js";

export interface HydratedImageCoordinator {
  run(
    key: string,
    operation: (signal: AbortSignal) => Promise<HydratedImageValue>,
    signal?: AbortSignal,
  ): Promise<HydratedImageValue>;
}

export interface HydratedImageCoordinatorOptions {
  concurrency?: number;
}

interface PendingHydration {
  controller: AbortController;
  promise: Promise<HydratedImageValue>;
  settled: boolean;
  waiters: number;
}

interface QueuedHydration {
  operation: () => Promise<HydratedImageValue>;
  resolve: (value: HydratedImageValue) => void;
  reject: (reason: Error) => void;
  signal: AbortSignal;
  started: boolean;
}

export const DEFAULT_HYDRATION_CONCURRENCY = 4;

/**
 * Coordinates image hydration across every session in the daemon. Calls for the
 * same cache key share one operation, while distinct operations use a global
 * concurrency budget.
 */
export function createHydratedImageCoordinator(
  options: HydratedImageCoordinatorOptions = {},
): HydratedImageCoordinator {
  const concurrency = options.concurrency ?? DEFAULT_HYDRATION_CONCURRENCY;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error("Image hydration concurrency must be a positive integer");
  }

  const pending = new Map<string, PendingHydration>();
  const queue: QueuedHydration[] = [];
  let active = 0;

  function drain(): void {
    while (active < concurrency) {
      const queued = queue.shift();
      if (queued === undefined) return;
      if (queued.signal.aborted) {
        queued.reject(abortError(queued.signal));
        continue;
      }
      queued.started = true;
      active += 1;
      void Promise.resolve().then(queued.operation).then(
        (value) => {
          active -= 1;
          queued.resolve(value);
          drain();
        },
        (error: unknown) => {
          active -= 1;
          queued.reject(asError(error));
          drain();
        },
      );
    }
  }

  function schedule(
    operation: () => Promise<HydratedImageValue>,
    signal: AbortSignal,
  ): Promise<HydratedImageValue> {
    return new Promise<HydratedImageValue>((resolve, reject) => {
      const queued: QueuedHydration = {
        operation,
        resolve: (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
        signal,
        started: false,
      };
      const onAbort = (): void => {
        if (queued.started) return;
        const index = queue.indexOf(queued);
        if (index !== -1) queue.splice(index, 1);
        queued.reject(abortError(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      queue.push(queued);
      drain();
    });
  }

  function waitFor(entry: PendingHydration, signal?: AbortSignal): Promise<HydratedImageValue> {
    signal?.throwIfAborted();
    entry.waiters += 1;
    return new Promise<HydratedImageValue>((resolve, reject) => {
      let finished = false;
      const release = (): void => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener("abort", onAbort);
        entry.waiters -= 1;
        if (entry.waiters === 0 && !entry.settled) entry.controller.abort();
      };
      const onAbort = (): void => {
        release();
        reject(signal === undefined ? new Error("Image hydration aborted") : abortError(signal));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      void entry.promise.then(
        (value) => {
          release();
          resolve(value);
        },
        (error: unknown) => {
          release();
          reject(asError(error));
        },
      );
    });
  }

  return {
    run(key, operation, signal) {
      signal?.throwIfAborted();
      let entry = pending.get(key);
      if (entry === undefined) {
        const controller = new AbortController();
        entry = {
          controller,
          promise: schedule(() => operation(controller.signal), controller.signal),
          settled: false,
          waiters: 0,
        };
        pending.set(key, entry);
        const created = entry;
        void created.promise.then(
          () => {
            created.settled = true;
            if (pending.get(key) === created) pending.delete(key);
          },
          () => {
            created.settled = true;
            if (pending.get(key) === created) pending.delete(key);
          },
        );
      }
      return waitFor(entry, signal);
    },
  };
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Image hydration aborted");
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export const sharedHydratedImageCoordinator = createHydratedImageCoordinator();
