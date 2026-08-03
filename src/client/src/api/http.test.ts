import { afterEach, describe, expect, it, vi } from "vitest";
import { request } from "./http";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("request recovery", () => {
  it("aborts a request and reports a clear timeout error", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => { reject(new DOMException("Aborted", "AbortError")); });
    }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("document", { baseURI: "https://pi.example.test/" });

    const pending = request("api/slow", (value) => value, undefined, { timeoutMs: 30_000 });
    const rejection = expect(pending).rejects.toThrow("Request timed out after 30 seconds");
    await vi.advanceTimersByTimeAsync(30_000);

    await rejection;
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("does not arm a timeout when none is configured", async () => {
    vi.useFakeTimers();
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    vi.stubGlobal("document", { baseURI: "https://pi.example.test/" });
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }))));

    await expect(request("api/fast", (value) => value)).resolves.toEqual({ ok: true });
    expect(timeoutSpy).not.toHaveBeenCalled();
  });

  it("preserves an external abort reason instead of reporting a timeout", async () => {
    const abort = new AbortController();
    vi.stubGlobal("document", { baseURI: "https://pi.example.test/" });
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const reason: unknown = init.signal?.reason;
        reject(reason instanceof Error ? reason : new Error(String(reason)));
      });
    })));

    const pending = request("api/slow", (value) => value, undefined, { timeoutMs: 30_000, signal: abort.signal });
    abort.abort(new Error("selection changed"));

    await expect(pending).rejects.toThrow("selection changed");
  });
});
