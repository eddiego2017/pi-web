import { describe, expect, it, vi } from "vitest";
import { initialAppState } from "../appState";
import { ChatTranscriptStore } from "../chatTranscriptStore";
import { SessionController } from "./sessionController";
import { InMemorySessionSelectionMemory } from "./sessionSelection";
import { defaultApi, deferred, emptyPage, FakeSocket, oldSession, sessionKey, status, workspace, type AppState, type MessagePage, type SessionTranscriptSnapshot } from "./sessionController.testSupport";

const cachedPage: MessagePage = { messages: [{ role: "user", content: "cached question" }], start: 0, total: 1 };
const freshPage: MessagePage = { messages: [{ role: "user", content: "cached question" }, { role: "assistant", content: "fresh answer" }], start: 0, total: 2 };
const snapshot = (page = freshPage): SessionTranscriptSnapshot => ({ page, status: status(oldSession.id), seq: 12, tools: [], partial: null });

describe("SessionController cached session selection", () => {
  it("renders cached history immediately then revalidates through one atomic snapshot", async () => {
    const read = deferred<SessionTranscriptSnapshot>();
    const harness = createHarness({ transcriptSnapshot: () => read.promise });
    const selection = harness.controller.selectSession(oldSession, { updateUrl: false });
    expect(harness.state().messages).toEqual([{ role: "user", parts: [{ type: "text", text: "cached question" }] }]);
    read.resolve(snapshot());
    await selection;
    expect(harness.state().messages).toHaveLength(2);
    expect(harness.transcriptSnapshot).toHaveBeenCalledOnce();
    expect(harness.messages).not.toHaveBeenCalled();
    expect(harness.statusRequest).not.toHaveBeenCalled();
    expect(harness.streamSnapshot).not.toHaveBeenCalled();
    expect(harness.state().status?.sessionId).toBe(oldSession.id);
  });

  it("refreshes archived cached content without opening a live snapshot", async () => {
    const harness = createHarness();
    await harness.controller.selectSession({ ...oldSession, archived: true, archivedAt: "later" }, { updateUrl: false });
    expect(harness.state().messages).toHaveLength(2);
    expect(harness.messages).toHaveBeenCalledOnce();
    expect(harness.transcriptSnapshot).not.toHaveBeenCalled();
    expect(harness.statusRequest).not.toHaveBeenCalled();
    expect(harness.streamSnapshot).not.toHaveBeenCalled();
  });

  it.each(["reselect", "refresh"] as const)("keeps cached content on failure and clears the retry error after recovery (%s)", async (recovery) => {
    const read = vi.fn<typeof defaultApi.transcriptSnapshot>()
      .mockRejectedValueOnce(new Error("Request timed out"))
      .mockResolvedValue(snapshot());
    const harness = createHarness({ transcriptSnapshot: read });
    await harness.controller.selectSession(oldSession, { updateUrl: false });
    expect(harness.state().sessionLoadError).toContain("Request timed out");
    expect(harness.state().messages).toHaveLength(1);
    expect(Object.values(harness.state().browserErrors).some((error) => error.message.includes("Request timed out"))).toBe(true);
    if (recovery === "reselect") await harness.controller.selectSession(oldSession, { updateUrl: false });
    else await harness.controller.refreshSelectedSession(undefined, { silent: true });
    expect(harness.state().sessionLoadError).toBeUndefined();
    expect(harness.state().messages).toHaveLength(2);
    expect(harness.state().status?.sessionId).toBe(oldSession.id);
  });

  it("cancels the superseded atomic read and rejects its late history", async () => {
    const stale = deferred<SessionTranscriptSnapshot>();
    const signals: AbortSignal[] = [];
    const harness = createHarness({ transcriptSnapshot: (session, options) => {
      if (session.id === oldSession.id) {
        if (options?.signal !== undefined) signals.push(options.signal);
        return stale.promise;
      }
      return Promise.resolve({ ...snapshot(emptyPage), status: status(session.id) });
    } });
    const first = harness.controller.selectSession(oldSession, { updateUrl: false });
    await Promise.resolve();
    const replacement = { ...oldSession, id: "replacement" };
    await harness.controller.selectSession(replacement, { updateUrl: false });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    stale.resolve(snapshot());
    await first;
    expect(harness.state().selectedSession?.id).toBe(replacement.id);
    expect(harness.state().messages).toEqual([]);
  });
});

function createHarness(options: { transcriptSnapshot?: typeof defaultApi.transcriptSnapshot } = {}) {
  const cachedPages = new Map([[sessionKey(oldSession.id), cachedPage]]);
  let state: AppState = { ...initialAppState(), selectedWorkspace: workspace, sessions: [oldSession] };
  const messages = vi.fn<typeof defaultApi.messages>().mockResolvedValue(freshPage);
  const statusRequest = vi.fn<typeof defaultApi.status>().mockRejectedValue(new Error("Unexpected separate status read"));
  const streamSnapshot = vi.fn<typeof defaultApi.streamSnapshot>().mockRejectedValue(new Error("Unexpected separate stream read"));
  const transcriptSnapshot = vi.fn<typeof defaultApi.transcriptSnapshot>(options.transcriptSnapshot ?? (() => Promise.resolve(snapshot())));
  const api: typeof defaultApi = {
    ...defaultApi, messages, status: statusRequest, streamSnapshot, transcriptSnapshot,
    thinkingLevels: () => Promise.resolve({ levels: [] }),
  };
  const controller = new SessionController(
    () => state,
    (patch) => { state = { ...state, ...patch }; },
    () => undefined,
    new InMemorySessionSelectionMemory(),
    { api, socket: new FakeSocket(), transcripts: new ChatTranscriptStore({
      read: (key) => cachedPages.get(key),
      write: (key, page) => { cachedPages.set(key, page); },
      remove: (key) => { cachedPages.delete(key); },
    }) },
  );
  return { controller, state: () => state, messages, statusRequest, streamSnapshot, transcriptSnapshot };
}
