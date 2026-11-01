import { describe, expect, it } from "vitest";
import { TranscriptIdentity } from "./transcriptIdentity.js";

describe("transcript identity handoff", () => {
  it("uses only the enclosing entry for the exact appended message, never equal content or payload IDs", () => {
    const identities = new TranscriptIdentity();
    const message = { role: "assistant", id: "provider", entryId: "payload", content: "Repeated reply" };
    identities.track(message, "stream");
    expect(identities.commit([{ type: "message", id: "unrelated", message: { ...message } }])).toEqual([]);
    expect(identities.commit([{ type: "message", message }])).toEqual([]);
    expect(identities.project({ role: "assistant", entryId: "unrelated" })).not.toHaveProperty("streamId");
    expect(identities.commit([{ type: "message", id: "authoritative", message }])).toEqual([
      { type: "message.identity", entryId: "authoritative", streamId: "stream" },
    ]);
    expect(identities.hasPending).toBe(false);
    expect(identities.commit([{ type: "message", id: "authoritative", message }])).toEqual([]);
    expect(identities.project({ role: "assistant", entryId: "authoritative", id: "provider" })).toEqual({
      role: "assistant", entryId: "authoritative", id: "provider", streamId: "stream",
    });
    expect(message).toEqual({ role: "assistant", id: "provider", entryId: "payload", content: "Repeated reply" });
  });

  it("hands tool results off by call identity without reusing the assistant stream", () => {
    const identities = new TranscriptIdentity();
    const message = { role: "toolResult", toolCallId: "capture", content: [] };
    identities.track(message, "assistant-stream");
    expect(identities.commit([{ type: "message", id: "result-entry", message }])).toEqual([
      { type: "message.identity", entryId: "result-entry", toolCallId: "capture" },
    ]);
    expect(identities.project({ role: "toolResult", entryId: "result-entry" })).not.toHaveProperty("streamId");
  });
});
