import { describe, expect, it, vi } from "vitest";
import { initialAppState } from "../appState";
import { ChatTranscriptStore } from "../chatTranscriptStore";
import { SessionController } from "./sessionController";
import { InMemorySessionSelectionMemory } from "./sessionSelection";
import { defaultApi, deferred, emptyPage, FakeSocket, oldSession, sessionKey, status, workspace, type AppState, type MessagePage } from "./sessionController.testSupport";

const cachedPage: MessagePage = { messages: [{ role: "user", content: "cached question" }], start: 0, total: 1 };
const freshPage: MessagePage = { messages: [{ role: "user", content: "cached question" }, { role: "assistant", content: "fresh answer" }], start: 0, total: 2 };

describe("SessionController cached session selection", () => {
  it("renders a cached transcript immediately and revalidates with the stream snapshot", async () => {
    const messages = deferred<MessagePage>();
    const harness = createHarness({ cachedPages: [[sessionKey(oldSession.id), cachedPage]], messages: () => messages.promise });

    const selection = harness.controller.selectSession(oldSession, { updateUrl: false });
    expect(harness.state().messages).toEqual([{ role: "user", parts: [{ type: "text", text: "cached question" }] }]);

    messages.resolve(freshPage);
    await selection;
    expect(harness.state().messages).toHaveLength(2);
    expect(harness.streamSnapshot).toHaveBeenCalledTimes(1);
    expect(harness.state().status?.sessionId).toBe(oldSession.id);
  });

  it("refreshes archived cached content without requesting live status or a stream snapshot", async () => {
    const archived = { ...oldSession, archived: true, archivedAt: "later" };
    const harness = createHarness({
      cachedPages: [[sessionKey(archived.id), cachedPage]],
      messages: () => Promise.resolve(freshPage),
    });

    await harness.controller.selectSession(archived, { updateUrl: false });
    expect(harness.state().messages).toHaveLength(2);
    expect(harness.statusRequest).not.toHaveBeenCalled();
    expect(harness.streamSnapshot).not.toHaveBeenCalled();
  });

  it("keeps cached content visible and exposes a retry error when revalidation fails", async () => {
    const harness = createHarness({
      cachedPages: [[sessionKey(oldSession.id), cachedPage]],
      messages: () => Promise.reject(new Error("Request timed out after 30 seconds")),
    });

    await harness.controller.selectSession(oldSession, { updateUrl: false });
    expect(harness.state().sessionLoadError).toContain("Request timed out");
    expect(harness.state().messages).toEqual([{ role: "user", parts: [{ type: "text", text: "cached question" }] }]);
    expect(harness.state().error).toContain("Request timed out");
  });

  it("aborts superseded initial transcript, status, and snapshot requests", async () => {
    const firstMessages = deferred<MessagePage>();
    const signals: AbortSignal[] = [];
    const harness = createHarness({
      messages: (_session, _page, _machine, options) => {
        if (options?.signal !== undefined) signals.push(options.signal);
        return firstMessages.promise;
      },
      status: (_session, _machine, options) => {
        if (options?.signal !== undefined) signals.push(options.signal);
        return Promise.resolve(status(oldSession.id));
      },
      streamSnapshot: (_session, _machine, options) => {
        if (options?.signal !== undefined) signals.push(options.signal);
        return Promise.resolve({ seq: 0, partial: undefined });
      },
    });

    const first = harness.controller.selectSession(oldSession, { updateUrl: false });
    await Promise.resolve();
    const replacement = { ...oldSession, id: "replacement" };
    void harness.controller.selectSession(replacement, { updateUrl: false });
    expect(signals).toHaveLength(3);
    expect(signals.every((signal) => signal.aborted)).toBe(true);

    firstMessages.resolve(emptyPage);
    await first;
  });
});

function createHarness(options: {
  cachedPages?: readonly (readonly [string, MessagePage])[];
  messages: typeof defaultApi.messages;
  status?: typeof defaultApi.status;
  streamSnapshot?: typeof defaultApi.streamSnapshot;
}) {
  const cachedPages = new Map<string, MessagePage>(options.cachedPages?.map(([key, page]) => [key, page]));
  let state: AppState = { ...initialAppState(), selectedWorkspace: workspace, sessions: [oldSession] };
  const statusRequest = vi.fn(options.status ?? (() => Promise.resolve(status(oldSession.id))));
  const streamSnapshot = vi.fn<typeof defaultApi.streamSnapshot>(options.streamSnapshot ?? (() => Promise.resolve({ seq: 0, partial: undefined })));
  const api: typeof defaultApi = {
    ...defaultApi,
    messages: options.messages,
    status: statusRequest,
    streamSnapshot,
    thinkingLevels: () => Promise.resolve({ levels: [] }),
  };
  const controller = new SessionController(
    () => state,
    (patch) => { state = { ...state, ...patch }; },
    () => undefined,
    new InMemorySessionSelectionMemory(),
    {
      api,
      socket: new FakeSocket(),
      transcripts: new ChatTranscriptStore({
        read: (sessionId) => cachedPages.get(sessionId),
        write: (sessionId, page) => { cachedPages.set(sessionId, page); },
        remove: (sessionId) => { cachedPages.delete(sessionId); },
      }),
    },
  );
  return { controller, state: () => state, statusRequest, streamSnapshot };
}
