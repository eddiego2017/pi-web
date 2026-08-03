import { describe, expect, it, vi } from "vitest";
import { initialAppState } from "../appState";
import { ChatTranscriptStore } from "../chatTranscriptStore";
import { SessionController } from "./sessionController";
import { defaultApi, deferred, EmitSocket, FakeSocket, oldSession, runPendingAnimationFrames, workspace, type AppState, type MessagePage, type SessionStreamSnapshot } from "./sessionController.testSupport";

describe("SessionController message navigation history", () => {
  it("loads each earlier page until the session beginning", async () => {
    const pages: MessagePage[] = [
      { messages: [{ role: "user", content: "middle" }], start: 1, total: 3 },
      { messages: [{ role: "user", content: "first" }], start: 0, total: 3 },
    ];
    const messageRequests: ({ before?: number; limit?: number } | undefined)[] = [];
    const messages: typeof defaultApi.messages = (_session, options) => {
      messageRequests.push(options);
      return Promise.resolve(pages.shift() ?? { messages: [], start: 0, total: 3 });
    };
    let state: AppState = {
      ...initialAppState(),
      selectedWorkspace: workspace,
      selectedSession: oldSession,
      messages: [{ role: "assistant", parts: [{ type: "text", text: "latest" }], history: { index: 2, projection: 0 } }],
      messagePageStart: 2,
      messagePageEnd: 3,
      messagePageTotal: 3,
    };
    const transcript = new ChatTranscriptStore({
      read: () => ({ messages: [{ role: "assistant", content: "latest" }], start: 2, total: 3 }),
      write: () => undefined,
    });
    const controller = new SessionController(
      () => state,
      (patch) => { state = { ...state, ...patch }; },
      () => undefined,
      undefined,
      { api: { ...defaultApi, messages, streamSnapshot: () => Promise.resolve({ seq: 3, partial: null }) }, socket: new FakeSocket(), transcripts: transcript },
    );

    await controller.loadAllMessages();

    expect(messageRequests).toEqual([
      { before: 2, limit: 100 },
      { before: 1, limit: 100 },
    ]);
    expect(state.messagePageStart).toBe(0);
    expect(state.messages.map((message) => message.role)).toEqual(["user", "user", "assistant"]);
    expect(state.messages.map((message) => message.history?.index)).toEqual([0, 1, 2]);
  });

  it("stops loading if an earlier-page request makes no progress", async () => {
    const messageRequests: ({ before?: number; limit?: number } | undefined)[] = [];
    const messages: typeof defaultApi.messages = (_session, options) => {
      messageRequests.push(options);
      return Promise.resolve({ messages: [{ role: "assistant", content: "latest" }], start: 2, total: 3 });
    };
    let state: AppState = {
      ...initialAppState(),
      selectedWorkspace: workspace,
      selectedSession: oldSession,
      messages: [{ role: "assistant", parts: [{ type: "text", text: "latest" }], history: { index: 2, projection: 0 } }],
      messagePageStart: 2,
      messagePageEnd: 3,
      messagePageTotal: 3,
    };
    const transcript = new ChatTranscriptStore({
      read: () => ({ messages: [{ role: "assistant", content: "latest" }], start: 2, total: 3 }),
      write: () => undefined,
    });
    const controller = new SessionController(
      () => state,
      (patch) => { state = { ...state, ...patch }; },
      () => undefined,
      undefined,
      { api: { ...defaultApi, messages, streamSnapshot: () => Promise.resolve({ seq: 3, partial: null }) }, socket: new FakeSocket(), transcripts: transcript },
    );

    await controller.loadAllMessages();

    expect(messageRequests).toEqual([{ before: 2, limit: 100 }]);
    expect(state.messagePageStart).toBe(2);
  });

  it("buffers events while reconciling the post-load snapshot", async () => {
    const session = { ...oldSession, id: "navigator-live-reconcile", path: "/tmp/navigator-live-reconcile.jsonl" };
    const snapshot = deferred<SessionStreamSnapshot>();
    const socket = new EmitSocket();
    const transcript = new ChatTranscriptStore({ read: () => undefined, write: () => undefined });
    let messageRequest = 0;
    let snapshotRequest = 0;
    let state: AppState = { ...initialAppState(), selectedWorkspace: workspace, sessions: [session] };
    const controller = new SessionController(
      () => state,
      (patch) => { state = { ...state, ...patch }; },
      () => undefined,
      undefined,
      {
        api: {
          ...defaultApi,
          messages: () => Promise.resolve(messageRequest++ === 0
            ? { messages: [{ role: "assistant", content: "latest" }], start: 1, total: 2 }
            : { messages: [{ role: "user", content: "first" }], start: 0, total: 2 }),
          streamSnapshot: () => snapshotRequest++ === 0
            ? Promise.resolve({ seq: 2, partial: null })
            : snapshot.promise,
        },
        socket,
        transcripts: transcript,
      },
    );
    await controller.selectSession(session, { updateUrl: false });

    const loading = controller.loadAllMessages();
    await vi.waitFor(() => { expect(state.messagePageStart).toBe(0); });
    socket.emit({ type: "assistant.delta", text: " stale", seq: 3 });
    socket.emit({ type: "assistant.delta", text: " fresh", seq: 5 });
    snapshot.resolve({ seq: 4, partial: { role: "assistant", content: "partial" } });
    await loading;
    runPendingAnimationFrames();

    expect(state.messages.at(-1)).toMatchObject({
      role: "assistant",
      parts: [{ type: "text", text: "partial fresh" }],
    });
  });

  it("does not request a live stream snapshot for archived history", async () => {
    const archived = { ...oldSession, archived: true as const };
    const streamSnapshot = vi.fn(() => Promise.resolve({ seq: 0, partial: null }));
    let state: AppState = {
      ...initialAppState(),
      selectedWorkspace: workspace,
      selectedSession: archived,
      messagePageStart: 0,
    };
    const controller = new SessionController(
      () => state,
      (patch) => { state = { ...state, ...patch }; },
      () => undefined,
      undefined,
      { api: { ...defaultApi, streamSnapshot }, socket: new FakeSocket() },
    );

    await controller.loadAllMessages();

    expect(streamSnapshot).not.toHaveBeenCalled();
  });

  it("reconciles a streaming snapshot after loading history and preserves its next raw index", async () => {
    const messageRequests: ({ before?: number; limit?: number } | undefined)[] = [];
    const messages: typeof defaultApi.messages = (_session, options) => {
      messageRequests.push(options);
      return Promise.resolve({ messages: [{ role: "user", content: "first" }], start: 0, total: 2 });
    };
    let state: AppState = {
      ...initialAppState(),
      selectedWorkspace: workspace,
      selectedSession: oldSession,
      messages: [
        { role: "assistant", parts: [{ type: "text", text: "partial old" }] },
      ],
      messagePageStart: 1,
      messagePageEnd: 2,
      messagePageTotal: 2,
    };
    const transcript = new ChatTranscriptStore({
      read: () => ({ messages: [{ role: "assistant", content: "latest" }], start: 1, total: 2 }),
      write: () => undefined,
    });
    const controller = new SessionController(
      () => state,
      (patch) => { state = { ...state, ...patch }; },
      () => undefined,
      undefined,
      {
        api: {
          ...defaultApi,
          messages,
          streamSnapshot: () => Promise.resolve({ seq: 4, partial: { role: "assistant", content: "partial fresh" } }),
        },
        socket: new FakeSocket(),
        transcripts: transcript,
      },
    );

    await controller.loadAllMessages();

    expect(messageRequests).toEqual([{ before: 1, limit: 100 }]);
    expect(state.messages).toEqual([
      { role: "user", parts: [{ type: "text", text: "first" }], history: { index: 0, projection: 0 } },
      { role: "assistant", parts: [{ type: "text", text: "latest" }], history: { index: 1, projection: 0 } },
      { role: "assistant", parts: [{ type: "text", text: "partial fresh" }], history: { index: 2, projection: 0 } },
    ]);
  });
});
