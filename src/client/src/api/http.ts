import { resolveAppUrl } from "../appUrl";

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export async function request<T>(url: string, parse: (value: unknown) => T, init?: RequestInit, options?: RequestOptions): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  const timeout = requestTimeout(options);
  try {
    const response = await fetch(resolveAppUrl(url), { ...init, ...(timeout.signal === undefined ? {} : { signal: timeout.signal }), headers });
    if (!response.ok) {
      const body: unknown = await response.json().catch((): unknown => ({}));
      throw new Error(errorMessage(body) ?? response.statusText);
    }
    const body: unknown = await response.json();
    return parse(body);
  } catch (error) {
    if (timeout.didExpire()) throw new Error(`Request timed out after ${formatDuration(options?.timeoutMs ?? 0)}`, { cause: error });
    throw error;
  } finally {
    timeout.dispose();
  }
}

interface RequestTimeout {
  signal?: AbortSignal;
  didExpire: () => boolean;
  dispose: () => void;
}

function requestTimeout(options: RequestOptions | undefined): RequestTimeout {
  const timeoutMs = options?.timeoutMs;
  const sourceSignal = options?.signal;
  if (timeoutMs === undefined) return { ...(sourceSignal === undefined ? {} : { signal: sourceSignal }), didExpire: () => false, dispose: () => undefined };

  const controller = new AbortController();
  let expired = false;
  const abortFromSource = () => { controller.abort(sourceSignal?.reason); };
  if (sourceSignal?.aborted === true) abortFromSource();
  else sourceSignal?.addEventListener("abort", abortFromSource, { once: true });
  const timer = globalThis.setTimeout(() => {
    expired = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    didExpire: () => expired,
    dispose: () => {
      globalThis.clearTimeout(timer);
      sourceSignal?.removeEventListener("abort", abortFromSource);
    },
  };
}

function formatDuration(milliseconds: number): string {
  return milliseconds % 1000 === 0 ? `${String(milliseconds / 1000)} seconds` : `${String(milliseconds)} ms`;
}

function errorMessage(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return typeof value["error"] === "string" ? value["error"] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
