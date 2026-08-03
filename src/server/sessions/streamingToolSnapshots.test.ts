import { describe, expect, it } from "vitest";
import { StreamingToolSnapshotStore } from "./streamingToolSnapshots.js";

describe("StreamingToolSnapshotStore", () => {
  it("snapshots start and only the latest partial update for an in-flight tool", () => {
    const store = new StreamingToolSnapshotStore();
    store.observe("s1", { type: "tool.start", toolName: "bash", toolCallId: "t1", summary: "sleep 10", args: { command: "sleep 10" } });
    store.observe("s1", { type: "tool.update", toolName: "bash", toolCallId: "t1", text: "line 1\n" });
    store.observe("s1", { type: "tool.update", toolName: "bash", toolCallId: "t1", text: "line 1\nline 2\n" });

    expect(store.snapshot("s1")).toEqual([
      { type: "tool.start", toolName: "bash", toolCallId: "t1", summary: "sleep 10", args: { command: "sleep 10" } },
      { type: "tool.update", toolName: "bash", toolCallId: "t1", text: "line 1\nline 2\n" },
    ]);
  });

  it("forgets completed tools and clears unfinished tools at agent end", () => {
    const store = new StreamingToolSnapshotStore();
    store.observe("s1", { type: "tool.start", toolName: "bash", toolCallId: "t1", summary: "ls" });
    store.observe("s1", { type: "tool.start", toolName: "read", toolCallId: "t2", summary: "a.txt" });
    store.observe("s1", { type: "tool.end", toolName: "bash", toolCallId: "t1", text: "ok", isError: false });

    expect(store.snapshot("s1")).toEqual([
      { type: "tool.start", toolName: "read", toolCallId: "t2", summary: "a.txt" },
    ]);

    store.observe("s1", { type: "agent.end" });
    expect(store.snapshot("s1")).toEqual([]);
  });

  it("synthesizes a start when the first observed event is an update", () => {
    const store = new StreamingToolSnapshotStore();
    store.observe("s1", {
      type: "tool.update",
      toolName: "bash",
      toolCallId: "t1",
      text: "partial",
      content: [{ type: "text", text: "partial" }],
    });

    expect(store.snapshot("s1")).toEqual([
      { type: "tool.start", toolName: "bash", toolCallId: "t1", summary: "bash" },
      { type: "tool.update", toolName: "bash", toolCallId: "t1", text: "partial", content: [{ type: "text", text: "partial" }] },
    ]);
  });

  it("isolates snapshots per session", () => {
    const store = new StreamingToolSnapshotStore();
    store.observe("s1", { type: "tool.start", toolName: "bash", toolCallId: "t1", summary: "a" });
    store.observe("s2", { type: "tool.start", toolName: "read", toolCallId: "t2", summary: "b" });
    store.clear("s1");

    expect(store.snapshot("s1")).toEqual([]);
    expect(store.snapshot("s2")).toEqual([
      { type: "tool.start", toolName: "read", toolCallId: "t2", summary: "b" },
    ]);
  });
});
