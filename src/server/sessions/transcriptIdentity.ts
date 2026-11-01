import type { SessionUiEvent } from "../../shared/apiTypes.js";

type IdentityTarget = { streamId: string } | { toolCallId: string };
type IdentityEvent = Extract<SessionUiEvent, { type: "message.identity" }>;

/** Session-local handoff from published messages to their enclosing SDK entries. */
export class TranscriptIdentity {
  private readonly pending = new Map<object, IdentityTarget>();
  private readonly streamsByEntry = new Map<string, string>();

  get hasPending(): boolean { return this.pending.size > 0; }

  track(message: unknown, streamId: string | undefined): void {
    if (!isRecord(message)) return;
    if (message["role"] === "assistant" && streamId !== undefined) this.pending.set(message, { streamId });
    else if (message["role"] === "toolResult" && typeof message["toolCallId"] === "string" && message["toolCallId"] !== "") {
      this.pending.set(message, { toolCallId: message["toolCallId"] });
    }
  }

  commit(entries: readonly unknown[]): IdentityEvent[] {
    const events: IdentityEvent[] = [];
    if (!this.hasPending) return events;
    for (const entry of entries) {
      if (!isRecord(entry) || entry["type"] !== "message" || typeof entry["id"] !== "string" || entry["id"] === "") continue;
      const message = entry["message"];
      if (!isRecord(message)) continue;
      // Public getBranch() retains the exact message passed to appendMessage().
      // Never infer an entry from content, provider IDs, or transcript offsets.
      const target = this.pending.get(message);
      if (target === undefined) continue;
      this.pending.delete(message);
      if ("streamId" in target) this.streamsByEntry.set(entry["id"], target.streamId);
      events.push({ type: "message.identity", entryId: entry["id"], ...target });
    }
    return events;
  }

  project(message: unknown): unknown {
    if (!isRecord(message) || message["role"] !== "assistant" || typeof message["entryId"] !== "string") return message;
    const streamId = this.streamsByEntry.get(message["entryId"]);
    return streamId === undefined ? message : { ...message, streamId };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
