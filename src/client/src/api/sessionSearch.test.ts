import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionsApi } from "./clients";
import type { SessionSearchStreamEvent } from "../api";

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubEnv("BASE_URL", "./");
  vi.stubGlobal("document", { baseURI: "https://pi.example.test/nested/app/" });
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const result = {
  type: "result", resultsCount: 1, scannedCount: 1,
  result: {
    session: { id: "12345678-full-session-id", path: "/s.jsonl", cwd: "/中文", created: "c", modified: "m", messageCount: 1, firstMessage: "中文" },
    matches: [], totalMatches: 0,
  },
};
const done = { type: "done", resultsCount: 1, scannedCount: 1, truncated: false };

describe("session search transport", () => {
  it("decodes split UTF-8 NDJSON and resolves encoded machine paths under the application base", async () => {
    const bytes = new TextEncoder().encode(`${JSON.stringify(result)}\n${JSON.stringify(done)}\n`);
    const split = bytes.indexOf(0xe4) + 1;
    fetchMock.mockResolvedValue(new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(bytes.slice(0, split));
      controller.enqueue(bytes.slice(split));
      controller.close();
    } })));
    const events: SessionSearchStreamEvent[] = [];
    await sessionsApi.streamSearchSessions("中文 & #", { cwd: "/repo ?#" }, "remote/a%", (event) => { events.push(event); }).promise;
    expect(events).toEqual([result, done]);
    const input = fetchMock.mock.calls[0]?.[0];
    if (typeof input !== "string") throw new Error("Expected a resolved search URL");
    const url = new URL(input);
    expect(url.pathname).toBe("/nested/app/api/machines/remote%2Fa%25/sessions/search/stream");
    expect(url.searchParams.get("q")).toBe("中文 & #");
    expect(url.searchParams.get("cwd")).toBe("/repo ?#");
  });

  it("rejects an incomplete stream rather than reporting a partial search as complete", async () => {
    fetchMock.mockResolvedValue(new Response(`${JSON.stringify(result)}\n`));
    await expect(sessionsApi.streamSearchSessions("query", {}, "local", () => undefined).promise).rejects.toThrow("ended before completion");
  });

  it("does not deliver buffered events after cancellation", async () => {
    fetchMock.mockResolvedValue(new Response(`${JSON.stringify(result)}\n${JSON.stringify(done)}\n`));
    const onEvent = vi.fn();
    const search = sessionsApi.streamSearchSessions("query", {}, "local", onEvent);
    search.abort();
    await expect(search.promise).rejects.toMatchObject({ name: "AbortError" });
    expect(onEvent).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});
