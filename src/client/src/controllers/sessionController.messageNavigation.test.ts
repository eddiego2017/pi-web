import { describe, expect, it, vi } from "vitest";
import { initialAppState } from "../appState";
import { ChatTranscriptStore } from "../chatTranscriptStore";
import { normalizeMessages } from "../chatMessages";
import { machineSessionKey } from "../machineKeys";
import { SessionController } from "./sessionController";
import { defaultApi, deferred, EmitSocket, oldSession, replacementSession, runPendingAnimationFrames, status, workspace, type AppState, type MessagePage, type SessionTranscriptSnapshot } from "./sessionController.testSupport";

const latest = { entryId: "latest", role: "assistant", content: "Latest" };
const tail: MessagePage = { messages: [latest], start: 2, total: 3 };
const first = { entryId: "first", role: "user", content: "First" };
const middle = { entryId: "middle", role: "user", content: "Middle" };

function snapshot(page = tail, overrides: Partial<SessionTranscriptSnapshot> = {}): SessionTranscriptSnapshot {
  return { page, status: status(oldSession.id), seq: 4, partial: null, tools: [], ...overrides };
}

function harness(options: { archived?: boolean; page?: MessagePage } = {}) {
  const session = options.archived === true ? { ...oldSession, archived: true as const } : oldSession;
  const page = options.page ?? tail;
  let state: AppState = {
    ...initialAppState(), selectedWorkspace: workspace, selectedSession: session, sessions: [session, replacementSession],
    messages: normalizeMessages(page.messages), messagePageStart: page.start,
    messagePageEnd: page.start + page.messages.length, messagePageTotal: page.total,
  };
  const pages = new Map([[machineSessionKey("local", session.id), page]]);
  const transcripts = new ChatTranscriptStore({ read: (key) => pages.get(key), write: (key, page) => { pages.set(key, page); } });
  const messages = vi.fn<typeof defaultApi.messages>(() => Promise.resolve({ messages: [first, middle], start: 0, total: 3 }));
  const transcriptSnapshot = vi.fn<typeof defaultApi.transcriptSnapshot>(() => Promise.resolve(snapshot()));
  const streamSnapshot = vi.fn<typeof defaultApi.streamSnapshot>(() => { throw new Error("Separate stream reads are forbidden"); });
  const sessionStatus = vi.fn<typeof defaultApi.status>(() => { throw new Error("Separate status reads are forbidden"); });
  const socket = new EmitSocket();
  const controller = new SessionController(
    () => state, (patch) => { state = { ...state, ...patch }; }, () => undefined, undefined,
    { socket, transcripts, api: { ...defaultApi, messages, transcriptSnapshot, streamSnapshot, status: sessionStatus, thinkingLevels: () => Promise.resolve({ levels: [] }) } },
  );
  return { controller, messages, transcriptSnapshot, streamSnapshot, sessionStatus, transcripts, pages, socket, session, state: () => state };
}

describe("SessionController message navigation history", () => {
  it("loads every earlier page and publishes it through the atomic snapshot path", async () => {
    const h = harness();
    h.messages.mockResolvedValueOnce({ messages: [middle], start: 1, total: 3 })
      .mockResolvedValueOnce({ messages: [first], start: 0, total: 3 });
    try {
      expect(await h.controller.loadAllMessages()).toBe(true);
      expect(h.messages.mock.calls.map((call) => call[1])).toEqual([{ before: 2, limit: 100 }, { before: 1, limit: 100 }]);
      expect(h.state().messages.map((message) => message.entryId)).toEqual(["first", "middle", "latest"]);
      expect(h.state().messagePageStart).toBe(0);
      expect(h.state().messagePageEnd).toBe(3);
      expect(h.transcriptSnapshot).toHaveBeenCalledOnce();
      expect(h.streamSnapshot).not.toHaveBeenCalled();
      expect(h.sessionStatus).not.toHaveBeenCalled();
    } finally { h.controller.dispose(); }
  });

  it("publishes newly cached pages even when the tail snapshot matches the previous refresh", async () => {
    const h = harness();
    try {
      await h.controller.refreshSelectedSession();
      expect(h.state().messagePageStart).toBe(2);
      expect(await h.controller.loadAllMessages()).toBe(true);
      expect(h.state().messages.map((message) => message.entryId)).toEqual(["first", "middle", "latest"]);
      expect(h.state().messagePageStart).toBe(0);
    } finally { h.controller.dispose(); }
  });

  it("stops without claiming a complete index when pagination makes no progress", async () => {
    const h = harness();
    h.messages.mockResolvedValue(tail);
    try {
      expect(await h.controller.loadAllMessages()).toBe(false);
      expect(h.messages).toHaveBeenCalledOnce();
      expect(h.transcriptSnapshot).not.toHaveBeenCalled();
      expect(h.state().isLoadingEarlierMessages).toBe(false);
    } finally { h.controller.dispose(); }
  });

  it("seeds partials and running tools at the same watermark, replaying only newer events", async () => {
    const h = harness();
    const response = deferred<SessionTranscriptSnapshot>();
    const readStarted = deferred<undefined>();
    h.transcriptSnapshot.mockImplementation(() => { readStarted.resolve(undefined); return response.promise; });
    try {
      // Select through the production socket wiring, then use a new response for navigation.
      h.transcriptSnapshot.mockResolvedValueOnce(snapshot());
      await h.controller.selectSession(h.session, { updateUrl: false });
      const loading = h.controller.loadAllMessages();
      await readStarted.promise;
      h.socket.emit({ type: "assistant.delta", text: " stale", streamId: "stream", seq: 5 });
      h.socket.emit({ type: "assistant.delta", text: " fresh", streamId: "stream", seq: 7 });
      h.socket.emit({ type: "tool.update", toolName: "bash", toolCallId: "tool-1", text: "new output", seq: 8 });
      const running = snapshot(tail, {
        seq: 6, status: { ...status(oldSession.id), isStreaming: true },
        partial: { role: "assistant", streamId: "stream", content: "Partial" },
        tools: [{ type: "tool.start", toolCallId: "tool-1", toolName: "bash", summary: "work" }, { type: "tool.update", toolName: "bash", toolCallId: "tool-1", text: "snapshot output" }],
      });
      response.resolve(running);
      expect(await loading).toBe(true);
      runPendingAnimationFrames();
      expect(h.state().messages.find((message) => message.streamId === "stream")?.parts).toEqual([{ type: "text", text: "Partial fresh" }]);
      expect(h.state().messages.flatMap((message) => message.parts).filter((part) => part.type === "toolExecution")).toMatchObject([
        { toolCallId: "tool-1", status: "running", resultText: "new output" },
      ]);
      expect(h.state().status?.isStreaming).toBe(true);
      expect(h.state().messagePageStart).toBe(0);
      expect(h.transcripts.cachedView(machineSessionKey("local", oldSession.id)).messages.some((message) => message.streamId === "stream")).toBe(false);
    } finally { h.controller.dispose(); }
  });

  it("keeps paginated CAS media and running-tool snapshots separate from the live assistant stream", async () => {
    const media = [{ ref: `sha256:${"a".repeat(64)}`, name: "clip.mp3", kind: "audio", mimeType: "audio/mpeg", size: 5 }];
    const mediaCall = { entryId: "media-call-entry", role: "assistant", content: [{ type: "toolCall", id: "media-call", name: "pi_web_send_media", arguments: { paths: ["clip.mp3"] } }] };
    const mediaResult = { entryId: "media-entry", role: "toolResult", toolCallId: "media-call", toolName: "pi_web_send_media", content: [], details: { media } };
    const runningCall = { entryId: "running-call-entry", role: "assistant", content: [{ type: "toolCall", id: "running-call", name: "bash", arguments: { command: "pwd" } }] };
    const page = { messages: [runningCall, latest], start: 3, total: 5 };
    const h = harness({ page });
    h.messages.mockResolvedValue({ messages: [first, mediaCall, mediaResult], start: 0, total: 5 });
    h.transcriptSnapshot.mockResolvedValue(snapshot(page, {
      seq: 8, partial: { role: "assistant", streamId: "live", content: "Working" },
      tools: [
        { type: "tool.start", toolCallId: "running-call", toolName: "bash", summary: "pwd", args: { command: "pwd" } },
        { type: "tool.update", toolCallId: "running-call", toolName: "bash", text: "snapshot progress" },
      ],
    }));
    try {
      expect(await h.controller.loadAllMessages()).toBe(true);
      const messages = h.state().messages;
      expect(messages.filter((line) => line.role === "assistant").map((line) => line.entryId ?? line.streamId)).toEqual(["media-entry", "latest", "live"]);
      expect(messages.find((line) => line.mediaToolCallIds !== undefined)).toMatchObject({
        entryId: "media-entry", mediaToolCallIds: ["media-call"], parts: [{ type: "media", ...media[0] }],
      });
      expect(messages.flatMap((line) => line.parts).filter((part) => part.type === "toolExecution")).toMatchObject([
        { toolCallId: "media-call", status: "success" },
        { toolCallId: "running-call", status: "running", resultText: "snapshot progress" },
      ]);
      const cached = h.transcripts.cachedView(machineSessionKey("local", oldSession.id)).messages;
      expect(cached.some((line) => line.streamId === "live")).toBe(false);
      expect(cached.flatMap((line) => line.parts).filter((part) => part.type === "toolExecution")).toMatchObject([
        { toolCallId: "media-call", status: "success" }, { toolCallId: "running-call", status: "pending" },
      ]);
      expect(h.streamSnapshot).not.toHaveBeenCalled();
      expect(h.sessionStatus).not.toHaveBeenCalled();
    } finally { h.controller.dispose(); }
  });

  it("applies a snapshot whose only change is running-tool progress", async () => {
    const h = harness();
    const tool = { type: "tool.start" as const, toolCallId: "call", toolName: "bash", summary: "pwd" };
    h.transcriptSnapshot.mockResolvedValueOnce(snapshot(tail, { tools: [tool, { type: "tool.update", toolCallId: "call", toolName: "bash", text: "first" }] }))
      .mockResolvedValueOnce(snapshot(tail, { seq: 5, tools: [tool, { type: "tool.update", toolCallId: "call", toolName: "bash", text: "second" }] }));
    try {
      await h.controller.refreshSelectedSession();
      await h.controller.refreshSelectedSession();
      expect(h.state().messages.flatMap((line) => line.parts).filter((part) => part.type === "toolExecution")).toMatchObject([
        { toolCallId: "call", resultText: "second" },
      ]);
    } finally { h.controller.dispose(); }
  });

  it("does not replace live partials with intermediate pagination results", async () => {
    const h = harness();
    const response = deferred<SessionTranscriptSnapshot>();
    const readStarted = deferred<undefined>();
    try {
      h.transcriptSnapshot.mockResolvedValueOnce(snapshot(tail, { partial: { role: "assistant", streamId: "stream", content: "Live" } }));
      await h.controller.selectSession(h.session, { updateUrl: false });
      h.transcriptSnapshot.mockImplementation(() => { readStarted.resolve(undefined); return response.promise; });
      const loading = h.controller.loadAllMessages();
      await readStarted.promise;
      expect(h.state().messages.at(-1)?.parts).toEqual([{ type: "text", text: "Live", partIndex: 0 }]);
      response.resolve(snapshot(tail, { partial: { role: "assistant", streamId: "stream", content: "Live" } }));
      await loading;
      expect(h.state().messages.at(-1)?.parts).toEqual([{ type: "text", text: "Live", partIndex: 0 }]);
    } finally { h.controller.dispose(); }
  });

  it("retires pagination on branch invalidation without repopulating the abandoned cache", async () => {
    const h = harness();
    const response = deferred<MessagePage>();
    h.messages.mockReturnValue(response.promise);
    const key = machineSessionKey("local", oldSession.id);
    try {
      const loading = h.controller.loadAllMessages();
      h.transcripts.discard(key);
      h.transcripts.mergeSnapshot(key, { messages: [{ entryId: "replacement", role: "user", content: "New branch" }], start: 0, total: 1 });
      response.resolve({ messages: [first, middle], start: 0, total: 3 });
      expect(await loading).toBe(false);
      expect(h.transcripts.cachedView(key).messages[0]?.entryId).toBe("replacement");
      expect(h.transcriptSnapshot).not.toHaveBeenCalled();
    } finally { h.controller.dispose(); }
  });

  it("does not certify a full index if the atomic snapshot replaces a missed branch", async () => {
    const h = harness();
    h.transcriptSnapshot.mockResolvedValue(snapshot({ messages: [{ entryId: "different", role: "assistant", content: "Different branch" }], start: 8, total: 9 }));
    try {
      expect(await h.controller.loadAllMessages()).toBe(false);
      expect(h.state().messagePageStart).toBe(8);
      expect(h.state().messages.map((message) => message.entryId)).toEqual(["different"]);
    } finally { h.controller.dispose(); }
  });

  it("retires results after disposal instead of publishing a stale selection", async () => {
    const h = harness();
    const response = deferred<MessagePage>();
    h.messages.mockReturnValue(response.promise);
    const loading = h.controller.loadAllMessages();
    h.controller.dispose();
    response.resolve({ messages: [first, middle], start: 0, total: 3 });
    expect(await loading).toBe(false);
    expect(h.state().messages.map((message) => message.entryId)).toEqual(["latest"]);
    expect(h.transcriptSnapshot).not.toHaveBeenCalled();
  });

  it("retires an old selection's full-history read without changing the replacement selection", async () => {
    const h = harness();
    const response = deferred<MessagePage>();
    h.messages.mockReturnValue(response.promise);
    const loading = h.controller.loadAllMessages();
    try {
      h.transcriptSnapshot.mockResolvedValueOnce(snapshot(tail, { status: status(replacementSession.id) }));
      await h.controller.selectSession(replacementSession, { updateUrl: false });
      const messages = h.state().messages;
      response.resolve({ messages: [first, middle], start: 0, total: 3 });
      expect(await loading).toBe(false);
      expect(h.state().selectedSession?.id).toBe(replacementSession.id);
      expect(h.state().messages).toBe(messages);
      expect(h.state().isLoadingEarlierMessages).toBe(false);
    } finally { h.controller.dispose(); }
  });

  it("waits for the replacement branch after a tree event arrives during the atomic refresh", async () => {
    const h = harness();
    const response = deferred<SessionTranscriptSnapshot>();
    const readStarted = deferred<undefined>();
    try {
      await h.controller.selectSession(h.session, { updateUrl: false });
      h.transcriptSnapshot.mockImplementationOnce(() => { readStarted.resolve(undefined); return response.promise; });
      h.transcriptSnapshot.mockResolvedValue(snapshot({ messages: [{ entryId: "new-branch", role: "assistant", content: "Replacement" }], start: 0, total: 1 }, { seq: 7 }));
      const loading = h.controller.loadAllMessages();
      await readStarted.promise;
      h.socket.emit({ type: "session.tree.changed", seq: 7 });
      response.resolve(snapshot(tail, { seq: 6 }));
      expect(await loading).toBe(true);
      expect(h.transcriptSnapshot).toHaveBeenCalledTimes(3);
      expect(h.state().messages.map((message) => message.entryId)).toEqual(["new-branch"]);
      expect(h.state().isLoadingEarlierMessages).toBe(false);
    } finally { h.controller.dispose(); }
  });

  it("reports a failed earlier-page read without publishing partial history or starting a snapshot", async () => {
    const h = harness();
    h.messages.mockRejectedValue(new Error("pagination failed"));
    try {
      expect(await h.controller.loadAllMessages()).toBe(false);
      expect(Object.values(h.state().browserErrors).map((error) => error.message).join(" ")).toContain("pagination failed");
      expect(h.state().messages.map((message) => message.entryId)).toEqual(["latest"]);
      expect(h.transcriptSnapshot).not.toHaveBeenCalled();
      expect(h.state().isLoadingEarlierMessages).toBe(false);
    } finally { h.controller.dispose(); }
  });

  it("returns incomplete and reports snapshot errors without separate fallback reads", async () => {
    const h = harness();
    h.transcriptSnapshot.mockRejectedValue(new Error("snapshot failed"));
    try {
      expect(await h.controller.loadAllMessages()).toBe(false);
      expect(Object.values(h.state().browserErrors).map((error) => error.message).join(" ")).toContain("snapshot failed");
      expect(h.state().messages.map((message) => message.entryId)).toEqual(["latest"]);
      expect(h.state().isLoadingEarlierMessages).toBe(false);
      expect(h.streamSnapshot).not.toHaveBeenCalled();
      expect(h.sessionStatus).not.toHaveBeenCalled();
    } finally { h.controller.dispose(); }
  });

  it("loads archived history without requesting a live snapshot", async () => {
    const h = harness({ archived: true });
    try {
      expect(await h.controller.loadAllMessages()).toBe(true);
      expect(h.state().messages.map((message) => message.entryId)).toEqual(["first", "middle", "latest"]);
      expect(h.transcriptSnapshot).not.toHaveBeenCalled();
      expect(h.streamSnapshot).not.toHaveBeenCalled();
    } finally { h.controller.dispose(); }
  });
});
