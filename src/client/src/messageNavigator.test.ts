import { describe, expect, it } from "vitest";
import { normalizeMessages } from "./chatMessages";
import { applyTranscriptEvent } from "./chatTranscript";
import type { ChatLine } from "./chatTypes";
import { adjacentMessageNavigationEntry, currentMessageNavigationEntry, messageNavigationEntries, messageNavigatorPageCount, messageNavigatorPageForPosition, messageNavigatorPageItems, resolveMessageNavigationEntry } from "./messageNavigator";

describe("message navigation entries", () => {
  it("indexes readable presentation slices while ignoring technical, hidden and summary content", () => {
    const messages: ChatLine[] = [
      { entryId: "internal", role: "system", parts: [{ type: "text", text: "internal" }] },
      { entryId: "prompt", role: "user", parts: [{ type: "text", text: "raw", displayText: "  Displayed\nprompt " }] },
      { entryId: "hidden", role: "assistant", parts: [{ type: "text", text: "hidden", displayText: "" }] },
      { entryId: "call", role: "tool", parts: [{ type: "toolExecution", toolName: "read", summary: "file", status: "running" }] },
      { entryId: "reply", role: "assistant", parts: [{ type: "thinking", text: "private" }, { type: "text", text: "Reply" }] },
      { entryId: "summary", role: "assistant", source: "compaction", parts: [{ type: "text", text: "summary" }] },
      { entryId: "image", role: "user", parts: [{ type: "image", mimeType: "image/png", data: "abc" }] },
    ];
    const entries = messageNavigationEntries(messages, 40);
    expect(entries.map(({ index, position, role, preview, entryId }) => ({ index, position, role, preview, entryId }))).toEqual([
      { index: 41, position: 1, role: "user", preview: "Displayed prompt", entryId: "prompt" },
      { index: 44, position: 2, role: "assistant", preview: "Reply", entryId: "reply" },
      { index: 46, position: 3, role: "user", preview: "Image attachment", entryId: "image" },
    ]);
  });

  it("keeps durable identities through skill projection, coalescing and earlier history prepends", () => {
    const raw = [
      { entryId: "skill", role: "user", content: '<skill name="browser" location="/skills/browser">\nUse browser\n</skill>\n\nUser prompt' },
      { entryId: "answer", role: "assistant", content: [{ type: "text", text: "First" }, { type: "toolCall", id: "read-1", name: "read", arguments: {} }, { type: "text", text: "Second" }] },
      { entryId: "result", role: "toolResult", toolCallId: "read-1", toolName: "read", content: "ok" },
      { entryId: "image", role: "assistant", content: [{ type: "image", mimeType: "image/png", data: "abc" }] },
    ];
    const entries = messageNavigationEntries(normalizeMessages(raw), 50);
    const prepended = messageNavigationEntries(normalizeMessages([{ entryId: "older", role: "user", content: "Older" }, ...raw]), 0);
    expect(entries.map(({ entryId, projection, preview }) => ({ entryId, projection, preview }))).toEqual([
      { entryId: "skill", projection: 0, preview: "User prompt" },
      { entryId: "answer", projection: 0, preview: "First" },
      { entryId: "answer", projection: 1, preview: "Second" },
      { entryId: "image", projection: 0, preview: "Image attachment" },
    ]);
    expect(prepended.slice(1).map((entry) => entry.key)).toEqual(entries.map((entry) => entry.key));
    const second = entries[2];
    expect(second).toBeDefined();
    expect(currentMessageNavigationEntry(prepended, second?.key)?.preview).toBe("Second");
    expect(adjacentMessageNavigationEntry(prepended, second?.key, -1)?.preview).toBe("First");
    expect(adjacentMessageNavigationEntry(prepended, second?.key, 1)?.entryId).toBe("image");
  });

  it("indexes committed CAS media independently of neighboring model messages and technical tool cards", () => {
    const raw = [
      { entryId: "before", role: "assistant", content: "Before media" },
      { entryId: "call", role: "assistant", content: [{ type: "toolCall", id: "media-call", name: "pi_web_send_media", arguments: { paths: ["card.png", "clip.mp3"] } }] },
      { entryId: "media", role: "toolResult", toolCallId: "media-call", toolName: "pi_web_send_media", content: [], details: { media: [
        { ref: `sha256:${"a".repeat(64)}`, name: "card.png", kind: "image", mimeType: "image/png", size: 4 },
        { ref: `sha256:${"b".repeat(64)}`, name: "clip.mp3", kind: "audio", mimeType: "audio/mpeg", size: 5 },
      ] } },
      { entryId: "after", role: "assistant", content: "After media" },
    ];
    const messages = normalizeMessages(raw);
    const entries = messageNavigationEntries(messages, 30);
    expect(entries.map(({ entryId, preview }) => ({ entryId, preview }))).toEqual([
      { entryId: "before", preview: "Before media" },
      { entryId: "media", preview: "Image attachment Audio attachment" },
      { entryId: "after", preview: "After media" },
    ]);
    expect(messages.find((line) => line.entryId === "media")).toMatchObject({
      mediaToolCallIds: ["media-call"],
      parts: [{ type: "media", ref: `sha256:${"a".repeat(64)}` }, { type: "media", ref: `sha256:${"b".repeat(64)}` }],
    });
    const prepended = messageNavigationEntries(normalizeMessages([{ entryId: "earlier", role: "user", content: "Earlier" }, ...raw]));
    expect(prepended.slice(1).map((entry) => entry.key)).toEqual(entries.map((entry) => entry.key));
  });

  it("uses localized presentations instead of raw model text", () => {
    const entries = messageNavigationEntries([{ role: "user", parts: [{ type: "text", text: "raw model data", presentation: { kind: "imagePlaceholder" } }] }]);
    expect(entries[0]?.preview).toBe("[image]");
  });

  it("retains live media-only stream identity until the durable entry arrives", () => {
    const partial = { role: "assistant" as const, streamId: "live-image", parts: [{ type: "image" as const, mimeType: "image/png", data: "abc" }] };
    const first = messageNavigationEntries([partial])[0];
    const ended = applyTranscriptEvent([partial], { type: "message.end", message: { role: "assistant", streamId: "live-image", content: [{ type: "image", mimeType: "image/png", data: "abc" }] } });
    const committed = applyTranscriptEvent(ended ?? [], { type: "message.identity", streamId: "live-image", entryId: "committed-image" });
    const final = messageNavigationEntries(committed ?? [])[0];
    expect(first?.streamId).toBe("live-image");
    expect(final).toMatchObject({ streamId: "live-image", entryId: "committed-image", projection: 0 });
    expect(final?.key).not.toBe(first?.key);
  });

  it("resolves only the matching provisional stream projection, never a replaced durable entry", () => {
    const provisional = messageNavigationEntries([{ role: "assistant", streamId: "stream", parts: [{ type: "text", text: "Live" }] }])[0];
    const committed = messageNavigationEntries([{ role: "assistant", streamId: "stream", entryId: "saved", parts: [{ type: "text", text: "Final" }] }]);
    expect(resolveMessageNavigationEntry(committed, provisional)).toBe(committed[0]);
    const otherBranch = messageNavigationEntries([{ role: "assistant", streamId: "stream", entryId: "other", parts: [{ type: "text", text: "Other" }] }]);
    expect(resolveMessageNavigationEntry(otherBranch, committed[0])).toBeUndefined();
    expect(resolveMessageNavigationEntry([], provisional)).toBeUndefined();
  });

  it("hands off every readable projection without using text or display offsets", () => {
    const raw = { role: "assistant", streamId: "projected-stream", content: [
      { type: "text", text: "Same" }, { type: "toolCall", id: "call", name: "read", arguments: {} }, { type: "text", text: "Same" },
    ] };
    const partial = normalizeMessages([raw]);
    const targets = messageNavigationEntries(partial, 30);
    const committed = applyTranscriptEvent(partial, { type: "message.identity", streamId: "projected-stream", entryId: "saved" }) ?? [];
    const entries = messageNavigationEntries(committed, 30);
    expect(targets.map((target) => resolveMessageNavigationEntry(entries, target)?.projection)).toEqual([0, 1]);
    expect(entries.map((entry) => entry.entryId)).toEqual(["saved", "saved"]);
    const snapshot = messageNavigationEntries(normalizeMessages([
      { entryId: "earlier", role: "user", content: "Same" }, { ...raw, entryId: "saved" }, { entryId: "later", role: "assistant", content: "Same" },
    ]));
    expect(targets.map((target) => resolveMessageNavigationEntry(snapshot, target)?.key)).toEqual(entries.map((entry) => entry.key));
  });

  it("does not confuse replaced branch entries at the same display position", () => {
    const old = messageNavigationEntries([{ entryId: "old", role: "user", parts: [{ type: "text", text: "Old" }] }])[0];
    const fresh = messageNavigationEntries([{ entryId: "new", role: "user", parts: [{ type: "text", text: "New" }] }])[0];
    expect(fresh?.key).not.toBe(old?.key);
  });
});

describe("message navigator pagination", () => {
  it("maps positions to fixed ten-message pages", () => {
    expect(messageNavigatorPageForPosition(1)).toBe(1);
    expect(messageNavigatorPageForPosition(10)).toBe(1);
    expect(messageNavigatorPageForPosition(11)).toBe(2);
    expect(messageNavigatorPageCount(126)).toBe(13);
  });

  it("keeps short pagination complete and long pagination compact", () => {
    expect(messageNavigatorPageItems(2, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(messageNavigatorPageItems(6, 13)).toEqual([1, "gap", 5, 6, 7, "gap", 13]);
    expect(messageNavigatorPageItems(1, 13)).toEqual([1, 2, "gap", 13]);
  });
});
