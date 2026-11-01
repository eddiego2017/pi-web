import { describe, expect, it, vi } from "vitest";
import { initialAppState } from "../appState";
import { NetworkRequestError } from "../api/http";
import { ChatTranscriptStore } from "../chatTranscriptStore";
import { normalizeMessages } from "../chatMessages";
import type { RawMessagePage } from "../chatHistoryCache";
import type { PendingExtensionDialog, SessionTranscriptSnapshot } from "../api";
import type { SessionUiEvent } from "../sessionSocket";
import { SessionController } from "./sessionController";
import { defaultApi, deferred, EmitSocket, oldSession, replacementSession, runPendingAnimationFrames, status, workspace, type AppState } from "./sessionController.testSupport";

const oldPage = {
  messages: [
    { role: "user", content: "first question" },
    { role: "assistant", content: [{ type: "text", text: "previous answer" }] },
  ],
  start: 0,
  total: 2,
};

function snapshot(overrides: Partial<SessionTranscriptSnapshot> = {}): SessionTranscriptSnapshot {
  return { page: oldPage, status: status(oldSession.id), seq: 10, tools: [], partial: null, ...overrides };
}

function harness() {
  const socket = new EmitSocket();
  let nextSnapshot = Promise.resolve(snapshot());
  let state: AppState = { ...initialAppState(), selectedWorkspace: workspace, sessions: [oldSession, replacementSession] };
  const transcriptSnapshot = vi.fn(() => nextSnapshot);
  const messages = vi.fn<typeof defaultApi.messages>(() => { throw new Error("join must use atomic transcript snapshot"); });
  const streamSnapshot = vi.fn<typeof defaultApi.streamSnapshot>(() => { throw new Error("join must not read a separate partial"); });
  const cache = new Map<string, RawMessagePage>();
  const transcripts = new ChatTranscriptStore({ read: (key) => cache.get(key), write: (key, page) => { cache.set(key, page); } });
  const controller = new SessionController(
    () => state,
    (patch) => { state = { ...state, ...patch }; },
    () => undefined,
    undefined,
    { socket, transcripts, api: { ...defaultApi, messages, streamSnapshot, transcriptSnapshot, thinkingLevels: () => Promise.resolve({ levels: [] }) } },
  );
  return {
    socket, controller, transcriptSnapshot, messages, streamSnapshot, cache,
    state: () => state,
    nextSnapshot: (next: Promise<SessionTranscriptSnapshot>) => { nextSnapshot = next; },
  };
}

function secondUserEvent(seq = 12): SessionUiEvent {
  return { type: "message.append", message: { role: "user", content: "second question" }, seq };
}

const twoTurns = [
  { role: "user", parts: [{ type: "text", text: "first question" }] },
  { role: "assistant", parts: [{ type: "text", text: "previous answer" }] },
  { role: "user", parts: [{ type: "text", text: "second question" }] },
  { role: "assistant", parts: [{ type: "text", text: "new answer" }] },
];

const secondQuestionPage = {
  ...oldPage,
  messages: [...oldPage.messages, { role: "user", content: "second question" }],
  total: 3,
};

const streamingStatus = { ...status(oldSession.id), isStreaming: true };

function partial(text: string): unknown {
  return { role: "assistant", content: [{ type: "text", text }] };
}

describe("SessionController snapshot reconciliation", () => {
  it.each(["queued", "fetching"] as const)("preserves a new turn while a refresh is %s", async (phase) => {
    const h = harness();
    try {
      await h.controller.selectSession(oldSession, { updateUrl: false });
      const response = deferred<SessionTranscriptSnapshot>();
      h.nextSnapshot(response.promise);
      const refresh = h.controller.refreshSelectedSession();
      if (phase === "fetching") await Promise.resolve();
      h.socket.emit(secondUserEvent());
      h.socket.emit({ type: "assistant.delta", text: "new answer", seq: 13 });
      runPendingAnimationFrames();
      // Events stay buffered even if a paint occurs before the HTTP response.
      expect(h.state().messages).toHaveLength(2);
      response.resolve(snapshot());
      await refresh;
      runPendingAnimationFrames();
      expect(h.state().messages).toEqual(twoTurns);
    } finally {
      h.controller.dispose();
    }
  });

  it("reconciles events around both responses when a refresh requests a trailing pass", async () => {
    const h = harness();
    try {
      await h.controller.selectSession(oldSession, { updateUrl: false });
      const first = deferred<SessionTranscriptSnapshot>();
      const trailing = deferred<SessionTranscriptSnapshot>();
      const trailingStarted = deferred<undefined>();
      h.transcriptSnapshot.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => {
        trailingStarted.resolve(undefined);
        return trailing.promise;
      });
      const firstRefresh = h.controller.refreshSelectedSession();
      await Promise.resolve();
      h.socket.emit(secondUserEvent());
      h.socket.emit({ type: "assistant.delta", text: "new", seq: 13 });
      const trailingRefresh = h.controller.refreshSelectedSession();
      first.resolve(snapshot());
      await trailingStarted.promise;
      h.socket.emit({ type: "assistant.delta", text: " answer", seq: 14 });
      trailing.resolve(snapshot({ page: secondQuestionPage, status: streamingStatus, seq: 13, tools: [], partial: partial("new") }));
      await Promise.all([firstRefresh, trailingRefresh]);
      runPendingAnimationFrames();
      expect(h.transcriptSnapshot).toHaveBeenCalledTimes(3);
      expect(h.state().messages).toEqual(twoTurns);
    } finally {
      h.controller.dispose();
    }
  });

  it("keeps live output and dialogs visible during backoff, even when another caller requests a refresh", async () => {
    vi.useFakeTimers();
    const h = harness();
    const dialog: PendingExtensionDialog = { dialogId: "retry-dialog", kind: "confirm", title: "Continue?", askedAt: "now", runScoped: true };
    try {
      await h.controller.selectSession(oldSession, { updateUrl: false });
      const failedRead = deferred<SessionTranscriptSnapshot>();
      h.transcriptSnapshot.mockImplementationOnce(() => failedRead.promise);
      const recoveredSnapshot = snapshot({
        page: secondQuestionPage, status: { ...streamingStatus, pendingDialogs: [dialog] }, seq: 14, tools: [], partial: partial("new answer"),
      });
      h.nextSnapshot(Promise.resolve(recoveredSnapshot));
      const refresh = h.controller.refreshSelectedSession(undefined, { recoverNetwork: true });
      await vi.advanceTimersByTimeAsync(0);
      h.socket.emit(secondUserEvent());
      failedRead.reject(new NetworkRequestError("Load failed"));
      await vi.advanceTimersByTimeAsync(0);
      runPendingAnimationFrames();
      expect(h.state().messages).toHaveLength(3);

      const coalesced = h.controller.refreshSelectedSession(undefined, { recoverNetwork: true });
      h.socket.emit({ type: "assistant.delta", text: "new answer", seq: 13 });
      h.socket.emit({ type: "dialog.opened", dialog, seq: 14 });
      runPendingAnimationFrames();
      expect(h.state().messages).toEqual(twoTurns);
      expect(h.state().pendingDialogs).toEqual([dialog]);
      expect(h.state().browserErrors).toEqual({});

      await vi.advanceTimersByTimeAsync(500);
      await Promise.all([refresh, coalesced]);
      runPendingAnimationFrames();
      expect(h.state().messages).toEqual(twoTurns);
      expect(h.state().pendingDialogs).toEqual([dialog]);
      expect(h.state().browserErrors).toEqual({});
    } finally {
      h.controller.dispose();
      vi.useRealTimers();
    }
  });

  it("keeps streaming events and dialogs after exhausting HTTP recovery", async () => {
    vi.useFakeTimers();
    const h = harness();
    const dialog: PendingExtensionDialog = { dialogId: "retry-dialog", kind: "confirm", title: "Continue?", askedAt: "now", runScoped: true };
    try {
      await h.controller.selectSession(oldSession, { updateUrl: false });
      h.transcriptSnapshot.mockRejectedValue(new NetworkRequestError("Load failed"));
      const refresh = h.controller.refreshSelectedSession(undefined, { recoverNetwork: true });
      await vi.advanceTimersByTimeAsync(0);
      h.socket.emit(secondUserEvent());
      h.socket.emit({ type: "assistant.delta", text: "new answer", seq: 13 });
      h.socket.emit({ type: "dialog.opened", dialog, seq: 14 });
      runPendingAnimationFrames();
      expect(h.state().messages).toEqual(twoTurns);
      expect(h.state().pendingDialogs).toEqual([dialog]);
      await vi.runAllTimersAsync();
      await refresh;
      runPendingAnimationFrames();
      expect(h.state().messages).toEqual(twoTurns);
      expect(h.state().pendingDialogs).toEqual([dialog]);
      expect(Object.values(h.state().browserErrors).map((error) => error.recovery)).toEqual(["session-refresh"]);
    } finally {
      h.controller.dispose();
      vi.useRealTimers();
    }
  });

  it("keeps events received during a failed initial join and continues streaming", async () => {
    const h = harness();
    try {
      const response = deferred<SessionTranscriptSnapshot>();
      h.nextSnapshot(response.promise);
      const joining = h.controller.selectSession(oldSession, { updateUrl: false });
      h.socket.emit(secondUserEvent());
      h.socket.emit({ type: "assistant.delta", text: "new", seq: 13 });
      response.reject(new Error("join failed"));
      await joining;
      h.socket.emit({ type: "assistant.delta", text: " answer", seq: 14 });
      runPendingAnimationFrames();
      expect(h.state().messages.slice(-2)).toEqual(twoTurns.slice(-2));
      expect(Object.values(h.state().browserErrors).map((error) => error.message)).toContain("Error: join failed");
    } finally {
      h.controller.dispose();
    }
  });

  it("does not replay a user message or partial already included in the snapshot", async () => {
    const h = harness();
    try {
      await h.controller.selectSession(oldSession, { updateUrl: false });
      const response = deferred<SessionTranscriptSnapshot>();
      h.nextSnapshot(response.promise);
      const refresh = h.controller.refreshSelectedSession();
      h.socket.emit(secondUserEvent());
      h.socket.emit({ type: "assistant.delta", text: "new", seq: 13 });
      h.socket.emit({ type: "assistant.delta", text: " answer", seq: 14 });
      response.resolve(snapshot({ page: secondQuestionPage, status: streamingStatus, seq: 13, tools: [], partial: partial("new") }));
      await refresh;
      runPendingAnimationFrames();
      expect(h.state().messages).toEqual(twoTurns);
    } finally {
      h.controller.dispose();
    }
  });

  it("restores messages missed during a disconnect while replaying the continuing response", async () => {
    const h = harness();
    try {
      await h.controller.selectSession(oldSession, { updateUrl: false });
      const response = deferred<SessionTranscriptSnapshot>();
      h.nextSnapshot(response.promise);
      h.socket.reconnect();
      // Same-turn requests share the reconnect refresh, exposing its completion.
      const refresh = h.controller.refreshSelectedSession();
      h.socket.emit({ type: "assistant.delta", text: " answer", seq: 14 });
      response.resolve(snapshot({ page: secondQuestionPage, status: streamingStatus, seq: 13, tools: [], partial: partial("new") }));
      await refresh;
      runPendingAnimationFrames();
      expect(h.transcriptSnapshot).toHaveBeenCalledTimes(2);
      expect(h.state().messages).toEqual(twoTurns);
    } finally {
      h.controller.dispose();
    }
  });

  it.each(["before", "after"] as const)("reconciles CAS handoffs with a running-tool snapshot captured %s commitment", async (phase) => {
    const h = harness();
    const media = [{ ref: `sha256:${"a".repeat(64)}`, name: "clip.mp3", kind: "audio", mimeType: "audio/mpeg", size: 5 }];
    const call = { role: "assistant", entryId: "media-call-entry", content: [{ type: "toolCall", id: "media-call", name: "pi_web_send_media", arguments: {} }] };
    const result = { role: "toolResult", toolCallId: "media-call", toolName: "pi_web_send_media", content: [], details: { media }, isError: false };
    const reply = { role: "assistant", streamId: "reply-stream", content: "Finished" };
    const toolStart = { type: "tool.start" as const, toolCallId: "media-call", toolName: "pi_web_send_media", summary: "" };
    const page = { start: 0, total: phase === "before" ? 1 : 2, messages: phase === "before"
      ? [call] : [call, { ...result, entryId: "media-result-entry" }] };
    try {
      await h.controller.selectSession(oldSession, { updateUrl: false });
      const response = deferred<SessionTranscriptSnapshot>();
      h.nextSnapshot(response.promise);
      h.socket.reconnect();
      const refresh = h.controller.refreshSelectedSession();
      h.socket.emit({ ...toolStart, seq: 11 });
      h.socket.emit({ type: "tool.update", toolCallId: "media-call", toolName: "pi_web_send_media", text: "Working", seq: 12 });
      h.socket.emit({ type: "tool.end", toolCallId: "media-call", toolName: "pi_web_send_media", text: "", content: [], details: { media }, isError: false, seq: 13 });
      h.socket.emit({ type: "message.end", message: result, seq: 14 });
      h.socket.emit({ type: "message.identity", toolCallId: "media-call", entryId: "media-result-entry", seq: 15 });
      h.socket.emit({ type: "assistant.start", message: { ...reply, content: [] }, seq: 16 });
      h.socket.emit({ type: "assistant.delta", streamId: "reply-stream", text: "Finished", seq: 17 });
      h.socket.emit({ type: "message.end", message: reply, seq: 18 });
      h.socket.emit({ type: "message.identity", streamId: "reply-stream", entryId: "reply-entry", seq: 19 });
      response.resolve(snapshot({ page, status: streamingStatus, seq: phase === "before" ? 12 : 15, partial: null,
        tools: phase === "before" ? [toolStart, { type: "tool.update", toolCallId: "media-call", toolName: "pi_web_send_media", text: "Working" }] : [],
      }));
      await refresh;
      runPendingAnimationFrames();
      expect(h.state().messages).toEqual(normalizeMessages([call, { ...result, entryId: "media-result-entry" }, { ...reply, entryId: "reply-entry" }]));
      expect(h.state().messages.find((line) => line.mediaToolCallIds !== undefined)).toMatchObject({ entryId: "media-result-entry", mediaToolCallIds: ["media-call"] });
      expect(h.state().messages.find((line) => line.role === "tool")).toMatchObject({ entryId: "media-call-entry", toolResultEntryId: "media-result-entry" });
      expect([...h.cache.values()]).toEqual([page]);
      expect(h.messages).not.toHaveBeenCalled();
      expect(h.streamSnapshot).not.toHaveBeenCalled();
      if (phase === "after") {
        const messages = h.state().messages;
        // A delayed pre-handoff frame must not erase the snapshot's result ID.
        h.socket.emit({ type: "message.end", message: result, seq: 14 });
        runPendingAnimationFrames();
        expect(h.state().messages).toBe(messages);
      }
    } finally {
      h.controller.dispose();
    }
  });

  it("reconnects history, status, partial, and running tools atomically before replaying newer events", async () => {
    const h = harness();
    const toolStart = { type: "tool.start" as const, toolName: "bash", toolCallId: "call-1", summary: "ls", args: { command: "ls" } };
    const page = { start: 0, total: 3, messages: [
      { role: "user", entryId: "entry-user", content: "run it" },
      { role: "assistant", entryId: "entry-call", content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } }] },
      { role: "user", entryId: "entry-next", content: "continue" },
    ] };
    try {
      await h.controller.selectSession(oldSession, { updateUrl: false });
      const response = deferred<SessionTranscriptSnapshot>();
      h.nextSnapshot(response.promise);
      h.socket.reconnect();
      const refresh = h.controller.refreshSelectedSession();
      h.socket.emit({ type: "message.append", message: page.messages[2], seq: 11 });
      h.socket.emit({ ...toolStart, seq: 12 });
      h.socket.emit({ type: "tool.update", toolName: "bash", toolCallId: "call-1", text: "stale", seq: 13 });
      h.socket.emit({ type: "assistant.delta", streamId: "stream-new", text: "STALE", seq: 14 });
      h.socket.emit({ type: "assistant.delta", streamId: "stream-new", text: " answer", seq: 15 });
      h.socket.emit({ type: "tool.update", toolName: "bash", toolCallId: "call-1", text: "fresh output", seq: 16 });
      response.resolve(snapshot({ page, status: { ...streamingStatus, messageCount: 3, cost: 7 }, seq: 14,
        partial: { role: "assistant", streamId: "stream-new", content: [{ type: "text", text: "new" }] },
        tools: [toolStart, { type: "tool.update", toolName: "bash", toolCallId: "call-1", text: "snapshot output" }],
      }));
      await refresh;
      runPendingAnimationFrames();
      expect(h.transcriptSnapshot).toHaveBeenCalledTimes(2);
      expect(h.messages).not.toHaveBeenCalled();
      expect(h.streamSnapshot).not.toHaveBeenCalled();
      expect(h.state().status).toMatchObject({ messageCount: 3, cost: 7, isStreaming: true });
      expect(h.state().messages.filter((line) => line.entryId === "entry-next")).toHaveLength(1);
      expect(h.state().messages.at(-1)).toMatchObject({ streamId: "stream-new", parts: [{ type: "text", text: "new answer" }] });
      const toolLines = () => h.state().messages.filter((line) => line.parts.some((part) => part.type === "toolExecution"));
      expect(toolLines()).toHaveLength(1);
      expect(toolLines()[0]).toMatchObject({ entryId: "entry-call", parts: [{ toolCallId: "call-1", status: "running", resultText: "fresh output" }] });
      expect([...h.cache.values()]).toEqual([page]);
      h.socket.emit({ type: "tool.end", toolName: "bash", toolCallId: "call-1", text: "done", isError: false, seq: 17 });
      h.socket.emit({ type: "message.end", message: { role: "toolResult", entryId: "entry-result", toolName: "bash", toolCallId: "call-1", content: [{ type: "text", text: "saved result" }], isError: false }, seq: 18 });
      runPendingAnimationFrames();
      expect(toolLines()).toHaveLength(1);
      expect(toolLines()[0]).toMatchObject({ entryId: "entry-call", parts: [{ status: "success", resultText: "saved result" }] });
    } finally { h.controller.dispose(); }
  });

  it("resets the event watermark after a daemon restart even when history is unchanged", async () => {
    const h = harness();
    try {
      await h.controller.selectSession(oldSession, { updateUrl: false });
      h.nextSnapshot(Promise.resolve(snapshot({ seq: 1 })));
      h.socket.reconnect();
      const refresh = h.controller.refreshSelectedSession();
      h.socket.emit(secondUserEvent(2));
      h.socket.emit({ type: "assistant.delta", text: "new answer", seq: 3 });
      await refresh;
      runPendingAnimationFrames();
      expect(h.state().messages).toEqual(twoTurns);
    } finally {
      h.controller.dispose();
    }
  });

  it("replays buffered events after a failed refresh and keeps the socket live", async () => {
    const h = harness();
    try {
      await h.controller.selectSession(oldSession, { updateUrl: false });
      const response = deferred<SessionTranscriptSnapshot>();
      h.nextSnapshot(response.promise);
      const refresh = h.controller.refreshSelectedSession();
      h.socket.emit(secondUserEvent());
      h.socket.emit({ type: "assistant.delta", text: "new", seq: 13 });
      response.reject(new Error("snapshot unavailable"));
      await refresh;
      h.socket.emit({ type: "assistant.delta", text: " answer", seq: 14 });
      runPendingAnimationFrames();
      expect(h.state().messages).toEqual(twoTurns);
      expect(Object.values(h.state().browserErrors).map((error) => error.message)).toContain("Error: snapshot unavailable");

      h.nextSnapshot(Promise.resolve(snapshot({ page: secondQuestionPage, status: streamingStatus, seq: 14, tools: [], partial: partial("new answer") })));
      await h.controller.refreshSelectedSession();
      expect(h.state().messages).toEqual(twoTurns);
    } finally {
      h.controller.dispose();
    }
  });

  it.each([false, true])("preserves dialog outcomes captured before the snapshot (opened during refresh: %s)", async (openedDuringRefresh) => {
    const h = harness();
    const dialog: PendingExtensionDialog = { dialogId: "dialog-1", kind: "confirm", title: "Continue?", askedAt: "2026-07-20T00:00:00.000Z", runScoped: true };
    try {
      h.nextSnapshot(Promise.resolve(snapshot({ status: { ...status(oldSession.id), pendingDialogs: openedDuringRefresh ? [] : [dialog] } })));
      await h.controller.selectSession(oldSession, { updateUrl: false });
      const response = deferred<SessionTranscriptSnapshot>();
      h.nextSnapshot(response.promise);
      const refresh = h.controller.refreshSelectedSession();
      if (openedDuringRefresh) h.socket.emit({ type: "dialog.opened", dialog, seq: 11 });
      h.socket.emit({ type: "dialog.closed", dialogId: dialog.dialogId, reason: "answered", answer: true, seq: 12 });
      // The global channel can remove the open card before the response arrives.
      h.controller.applyGlobalEvent({ type: "status.update", status: status(oldSession.id) });
      runPendingAnimationFrames();
      response.resolve(snapshot({ seq: 13, status: streamingStatus }));
      await refresh;
      expect(h.state().pendingDialogs).toEqual([]);
      expect(h.state().closedDialogs).toEqual([{ dialog, reason: "answered", answer: true }]);
    } finally {
      h.controller.dispose();
    }
  });

  it("preserves event-only errors and names that are not represented by a snapshot", async () => {
    const h = harness();
    try {
      await h.controller.selectSession(oldSession, { updateUrl: false });
      const response = deferred<SessionTranscriptSnapshot>();
      h.nextSnapshot(response.promise);
      const refresh = h.controller.refreshSelectedSession();
      h.socket.emit({ type: "session.error", message: "prompt failed", seq: 11 });
      h.socket.emit({ type: "session.name", sessionId: oldSession.id, name: "New name", seq: 12 });
      response.resolve(snapshot({ status: streamingStatus, seq: 13 }));
      await refresh;
      expect(h.state().messages.at(-1)).toEqual({ role: "system", parts: [{ type: "text", text: "prompt failed" }] });
      expect(h.state().selectedSession?.name).toBe("New name");
    } finally {
      h.controller.dispose();
    }
  });

  it("does not replay a retired refresh's events into a newly selected session", async () => {
    const h = harness();
    try {
      await h.controller.selectSession(oldSession, { updateUrl: false });
      const response = deferred<SessionTranscriptSnapshot>();
      h.nextSnapshot(response.promise);
      const refresh = h.controller.refreshSelectedSession();
      await Promise.resolve();
      h.socket.emit(secondUserEvent());
      h.nextSnapshot(Promise.resolve(snapshot({ page: { messages: [{ role: "user", content: "replacement" }], start: 0, total: 1 }, status: status(replacementSession.id) })));
      await h.controller.selectSession(replacementSession, { updateUrl: false });
      response.resolve(snapshot());
      await refresh;
      runPendingAnimationFrames();
      expect(h.state().selectedSession?.id).toBe(replacementSession.id);
      expect(h.state().messages).toEqual([{ role: "user", parts: [{ type: "text", text: "replacement" }] }]);
    } finally {
      h.controller.dispose();
    }
  });

  it.each([false, true])("does not duplicate live text already received before refreshing (painted: %s)", async (painted) => {
    const h = harness();
    try {
      await h.controller.selectSession(oldSession, { updateUrl: false });
      h.socket.emit(secondUserEvent());
      h.socket.emit({ type: "assistant.delta", text: "new", seq: 13 });
      if (painted) runPendingAnimationFrames();
      h.nextSnapshot(Promise.resolve(snapshot({ page: secondQuestionPage, status: streamingStatus, seq: 13, tools: [], partial: partial("new") })));
      await h.controller.refreshSelectedSession();
      h.socket.emit({ type: "assistant.delta", text: " answer", seq: 14 });
      runPendingAnimationFrames();
      expect(h.state().messages).toEqual(twoTurns);
    } finally {
      h.controller.dispose();
    }
  });
});
