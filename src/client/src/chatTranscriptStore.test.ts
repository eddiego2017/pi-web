import { describe, expect, it } from "vitest";
import { ChatTranscriptStore, type ChatHistoryCacheAdapter } from "./chatTranscriptStore";
import type { RawMessagePage } from "./chatHistoryCache";

class MemoryChatHistoryCache implements ChatHistoryCacheAdapter {
  readonly pages = new Map<string, RawMessagePage>();

  read(sessionId: string): RawMessagePage | undefined {
    return this.pages.get(sessionId);
  }

  write(sessionId: string, page: RawMessagePage): void {
    this.pages.set(sessionId, page);
  }
}

function page(start: number, total: number, messages: unknown[]): RawMessagePage {
  return { start, total, messages };
}

describe("ChatTranscriptStore", () => {
  it("hydrates a visible transcript from cached raw history", () => {
    const cache = new MemoryChatHistoryCache();
    cache.write("s1", page(0, 2, [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }]));

    expect(new ChatTranscriptStore(cache).cachedView("s1")).toEqual({
      messages: [
        { role: "user", parts: [{ type: "text", text: "hi" }] },
        { role: "assistant", parts: [{ type: "text", text: "hello" }] },
      ],
      messagePageStart: 0,
      messagePageEnd: 2,
      messagePageTotal: 2,
    });
  });

  it("replaces incompatible cached snapshots even when the cache adapter cannot remove entries", () => {
    const cache = new MemoryChatHistoryCache();
    cache.write("s1", page(1, 4, [
      { role: "user", content: "old-a" }, { role: "assistant", content: "old-b" }, { role: "user", content: "old-c" },
    ]));
    const store = new ChatTranscriptStore(cache);
    const current = page(1, 3, [{ role: "user", content: "new-a" }, { role: "assistant", content: "new-b" }]);

    const view = store.mergeSnapshot("s1", current);

    expect(view.messagePageTotal).toBe(3);
    expect(store.rawHistoryPage("s1")).toEqual(current);
    expect(cache.read("s1")).toEqual(current);
    expect(store.historyRevision("s1")).toBe(1);
  });

  it("tracks the raw page end separately from normalized display messages", () => {
    const store = new ChatTranscriptStore(new MemoryChatHistoryCache());

    const view = store.mergeHistory("s1", page(0, 3, [
      { role: "user", content: "run the tool" },
      { role: "assistant", content: [{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "src/app.ts" } }] },
      { role: "toolResult", toolCallId: "tool-1", toolName: "read", content: [{ type: "text", text: "ok" }] },
    ]));

    expect(view.messages).toHaveLength(2);
    expect(view.messagePageStart).toBe(0);
    expect(view.messagePageEnd).toBe(3);
    expect(view.messagePageTotal).toBe(3);
  });

  it("seeds partial and running-tool state without duplicate calls or persistent stream data", () => {
    const cache = new MemoryChatHistoryCache();
    const store = new ChatTranscriptStore(cache);
    const raw = page(0, 1, [{ entryId: "prompt", role: "user", content: "Run it" }]);
    const history = store.mergeHistory("s1", raw);
    const messages = store.seedStreamingSnapshot(history.messages, {
      seq: 5,
      partial: { role: "assistant", streamId: "stream", content: [
        { type: "text", text: "Working" },
        { type: "toolCall", id: "call", name: "bash", arguments: { command: "pwd" } },
      ] },
      tools: [
        { type: "tool.start", toolCallId: "call", toolName: "bash", summary: "pwd", args: { command: "pwd" } },
        { type: "tool.update", toolCallId: "call", toolName: "bash", text: "progress" },
      ],
    });
    expect(messages.find((line) => line.streamId === "stream" && line.role === "assistant")?.parts).toEqual([{ type: "text", text: "Working", partIndex: 0 }]);
    expect(messages.flatMap((line) => line.parts).filter((part) => part.type === "toolExecution")).toMatchObject([
      { toolCallId: "call", status: "running", resultText: "progress", args: { command: "pwd" } },
    ]);
    expect(cache.read("s1")).toEqual(raw);
    expect(store.cachedView("s1")).toEqual(history);
  });

  it("applies identity handoffs only to the visible projection without rewriting cached raw history", () => {
    const cache = new MemoryChatHistoryCache();
    const store = new ChatTranscriptStore(cache);
    const raw = page(0, 1, [{ entryId: "prompt", role: "user", content: "Run it" }]);
    const history = store.mergeHistory("s1", raw);
    let messages = store.seedStreamingSnapshot(history.messages, {
      seq: 5, partial: { role: "assistant", streamId: "stream", content: "Reply" }, tools: [],
    });
    messages = store.applyLiveEvent(messages, { type: "message.end", message: { role: "assistant", streamId: "stream", content: "Reply" } }) ?? messages;
    messages = store.applyLiveEvent(messages, { type: "message.identity", streamId: "stream", entryId: "saved" }) ?? messages;
    expect(messages.at(-1)).toMatchObject({ entryId: "saved", streamId: "stream" });
    expect(cache.read("s1")).toEqual(raw);
    expect(store.cachedView("s1")).toEqual(history);
  });

  it("seeds running tools already committed in history without regressing a finished result", () => {
    const store = new ChatTranscriptStore(new MemoryChatHistoryCache());
    const history = store.mergeHistory("s1", page(0, 2, [
      { entryId: "call-entry", role: "assistant", content: [{ type: "toolCall", id: "call", name: "bash", arguments: { command: "pwd" } }] },
      { entryId: "result", role: "toolResult", toolCallId: "call", toolName: "bash", content: "done" },
    ]));
    const messages = store.seedStreamingSnapshot(history.messages, {
      seq: 5, partial: null,
      tools: [{ type: "tool.start", toolCallId: "call", toolName: "bash", summary: "pwd" }],
    });
    expect(messages.flatMap((line) => line.parts).filter((part) => part.type === "toolExecution")).toMatchObject([
      { toolCallId: "call", status: "success", resultText: "done", args: { command: "pwd" } },
    ]);
  });

  it("keeps live streamed transcript state out of the raw history cache", () => {
    const cache = new MemoryChatHistoryCache();
    const store = new ChatTranscriptStore(cache);
    const initial = page(0, 2, [{ role: "user", content: "hi" }, { role: "assistant", content: "hel" }]);
    const updated = page(1, 3, [{ role: "assistant", content: "hello" }, { role: "user", content: "next" }]);

    let visible = store.mergeHistory("s1", initial).messages;
    visible = store.applyLiveEvent(visible, { type: "assistant.delta", text: "lo" }) ?? visible;

    expect(visible.at(-1)).toEqual({ role: "assistant", parts: [{ type: "text", text: "hello" }] });
    expect(cache.read("s1")?.messages).toEqual(initial.messages);
    expect(store.mergeHistory("s1", updated)).toEqual({
      messages: [
        { role: "user", parts: [{ type: "text", text: "hi" }] },
        { role: "assistant", parts: [{ type: "text", text: "hello" }] },
        { role: "user", parts: [{ type: "text", text: "next" }] },
      ],
      messagePageStart: 0,
      messagePageEnd: 3,
      messagePageTotal: 3,
    });
  });
});
