import type { SessionStreamToolSnapshotEvent, SessionUiEvent } from "../../shared/apiTypes.js";

/**
 * In-memory mid-flight tool UI state. Agent core persists the tool call but not
 * partial tool output, so the stream snapshot extends committed history with
 * the latest running-tool events for clients joining during execution.
 */
export class StreamingToolSnapshotStore {
  private readonly bySession = new Map<string, Map<string, ToolSnapshot>>();

  observe(sessionId: string, event: SessionUiEvent): void {
    if (event.type === "tool.start") {
      this.toolsFor(sessionId).set(event.toolCallId, { start: structuredClone(event) });
      return;
    }
    if (event.type === "tool.update") {
      const tools = this.toolsFor(sessionId);
      const existing = tools.get(event.toolCallId);
      tools.set(event.toolCallId, {
        start: existing?.start ?? {
          type: "tool.start",
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          summary: event.toolName,
        },
        update: structuredClone(event),
      });
      return;
    }
    if (event.type === "tool.end") {
      this.bySession.get(sessionId)?.delete(event.toolCallId);
      this.dropSessionIfEmpty(sessionId);
      return;
    }
    if (event.type === "agent.end") this.clear(sessionId);
  }

  snapshot(sessionId: string): SessionStreamToolSnapshotEvent[] {
    const tools = this.bySession.get(sessionId);
    if (tools === undefined) return [];
    return [...tools.values()].flatMap(({ start, update }) => update === undefined ? [start] : [start, update]);
  }

  clear(sessionId: string): void {
    this.bySession.delete(sessionId);
  }

  private toolsFor(sessionId: string): Map<string, ToolSnapshot> {
    let tools = this.bySession.get(sessionId);
    if (tools === undefined) {
      tools = new Map();
      this.bySession.set(sessionId, tools);
    }
    return tools;
  }

  private dropSessionIfEmpty(sessionId: string): void {
    if (this.bySession.get(sessionId)?.size === 0) this.bySession.delete(sessionId);
  }
}

interface ToolSnapshot {
  start: Extract<SessionUiEvent, { type: "tool.start" }>;
  update?: Extract<SessionUiEvent, { type: "tool.update" }>;
}
