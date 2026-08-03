import { describe, expect, it } from "vitest";
import type { ChatLine } from "./components/shared";
import { adjacentMessageNavigationEntry, currentMessageNavigationEntry, messageNavigationEntries, messageNavigatorPageCount, messageNavigatorPageForPosition, messageNavigatorPageItems } from "./messageNavigator";

describe("message navigation entries", () => {
  const messages: ChatLine[] = [
    { role: "system", parts: [{ type: "text", text: "internal" }] },
    { role: "user", parts: [{ type: "text", text: "  First\nmessage  " }] },
    { role: "tool", parts: [{ type: "toolCall", toolName: "read", summary: "file" }] },
    { role: "assistant", parts: [{ type: "thinking", text: "hidden" }, { type: "text", text: "Second message" }] },
    { role: "assistant", parts: [{ type: "text", text: "summary" }], source: "compaction" },
    { role: "user", parts: [{ type: "image", mimeType: "image/png", data: "abc" }] },
  ];

  it("includes only readable user and assistant messages with stable raw indices", () => {
    expect(messageNavigationEntries(messages, 40)).toEqual([
      { index: 41, projection: 0, position: 1, role: "user", preview: "First message" },
      { index: 43, projection: 0, position: 2, role: "assistant", preview: "Second message" },
      { index: 45, projection: 0, position: 3, role: "user", preview: "Image attachment" },
    ]);
  });

  it("prefers preserved raw history indices after normalization changes cardinality", () => {
    const entries = messageNavigationEntries([
      { role: "user", parts: [{ type: "skillInvocation", name: "browser", location: "/skills/browser", content: "Use browser" }], history: { index: 40, projection: 0 } },
      { role: "user", parts: [{ type: "text", text: "user prompt" }], history: { index: 40, projection: 1 } },
      { role: "assistant", parts: [{ type: "text", text: "answer" }], history: { index: 41, projection: 0 } },
    ], 10);

    expect(entries.map((entry) => [entry.index, entry.projection])).toEqual([[40, 1], [41, 0]]);
  });

  it("distinguishes multiple readable projections from the same raw history record", () => {
    const entries = messageNavigationEntries([
      { role: "user", parts: [{ type: "text", text: "first" }], history: { index: 40, projection: 0 } },
      { role: "user", parts: [{ type: "text", text: "second" }], history: { index: 40, projection: 1 } },
    ]);

    expect(currentMessageNavigationEntry(entries, 40, 1)?.preview).toBe("second");
    expect(adjacentMessageNavigationEntry(entries, 40, -1, 1)?.preview).toBe("first");
  });

  it("resolves current and adjacent entries around non-navigable raw messages", () => {
    const entries = messageNavigationEntries(messages, 40);
    expect(currentMessageNavigationEntry(entries, 42)?.index).toBe(43);
    expect(adjacentMessageNavigationEntry(entries, 43, -1)?.index).toBe(41);
    expect(adjacentMessageNavigationEntry(entries, 43, 1)?.index).toBe(45);
    expect(adjacentMessageNavigationEntry(entries, 45, 1)).toBeUndefined();
  });

  it("orders projected messages by raw index and projection", () => {
    const entries = messageNavigationEntries([
      { role: "user", parts: [{ type: "text", text: "first" }], history: { index: 40, projection: 0 } },
      { role: "user", parts: [{ type: "text", text: "second" }], history: { index: 40, projection: 2 } },
      { role: "assistant", parts: [{ type: "text", text: "answer" }], history: { index: 41, projection: 0 } },
    ]);

    expect(currentMessageNavigationEntry(entries, 40, 1)?.preview).toBe("second");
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
