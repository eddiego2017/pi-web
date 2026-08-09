import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createPiSessionManagerGateway } from "./piSessionManagerGateway.js";
import { PiSessionService } from "./piSessionService.js";
import { CapturingSessionEventHub, emptyArchiveStore, fakeRuntime, fakeSessionManager, runtimeCreator, sessionGateway, sessionRecord, sessionRef, testModelRuntime, type RuntimeCreator } from "./piSessionService.testSupport.js";

describe("PiSessionService regenerate and edit", () => {
  it("regenerates the last assistant message from the preceding user entry in place", async () => {
    const hub = new CapturingSessionEventHub();
    const entries = [
      { type: "message", id: "u1", parentId: null, message: { role: "user", content: [{ type: "text", text: "Try again" }] } },
      { type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: "Old answer" } },
      { type: "message", id: "tool1", parentId: "a1", message: { role: "toolResult", content: "done" } },
    ];
    let leafId = "tool1";
    const manager = fakeSessionManager("/workspace", {
      getBranch: () => entries,
      getEntry: (id) => entries.find((entry) => entry.id === id),
      getLeafId: () => leafId,
      branch: (entryId) => { leafId = entryId; },
      buildSessionContext: () => ({ messages: [{ role: "user", content: "Try again" }] }),
    });
    const fake = fakeRuntime("regen-session", { sessionManager: manager });
    const service = new PiSessionService(hub, {
      agentDir: "/tmp/pi-web-test-agent",
      createAgentRuntime: runtimeCreator(fake.runtime),
      sessionManager: sessionGateway([sessionRecord("regen-session")]),
      modelRuntime: testModelRuntime,
      heartbeatIntervalMs: 60_000,
    });

    await expect(service.regenerate(sessionRef("regen-session"), "a1")).resolves.toEqual({ accepted: true });

    expect(leafId).toBe("u1");
    expect(fake.session.agent.state.messages).toEqual([{ role: "user", content: "Try again" }]);
    expect(fake.calls.clearQueue).toBe(1);
    expect(fake.calls.continue).toBe(1);
    expect(hub.sessionEvents.some(({ event }) => event.type === "session.history.refresh")).toBe(true);
    await service.dispose();
  });

  it("edits persisted user text and assistant text or thinking parts through direct-open while keeping listings fresh", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "pi-web-edit-message-"));
    try {
      const sessionPath = join(tempDir, "2026-01-01T00-00-00-000Z_edit-session.jsonl");
      const lines = [
        { type: "session", version: 3, id: "edit-session", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/workspace" },
        { type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "old prompt" }, { type: "image", data: "abc", mimeType: "image/png" }] } },
        { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "thinking", thinking: "old plan", thinkingSignature: "provider-plan", redacted: true }, { type: "text", text: "old answer", textSignature: "provider-answer" }] } },
      ];
      await writeFile(sessionPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");

      const realGateway = createPiSessionManagerGateway({
        agentDir: "/tmp/pi-web-test-agent",
        env: { PI_CODING_AGENT_SESSION_DIR: tempDir },
        sessionDirEnvKeys: ["PI_CODING_AGENT_SESSION_DIR"],
      });
      const open = vi.fn((path: string) => realGateway.open(path));
      const invalidated: string[] = [];
      const runtimes: ReturnType<typeof fakeRuntime>[] = [];
      const createAgentRuntime: RuntimeCreator = async (_factory, options) => {
        await Promise.resolve();
        const fake = fakeRuntime("edit-session", { sessionFile: options.sessionManager.getSessionFile(), sessionManager: options.sessionManager });
        runtimes.push(fake);
        return fake.runtime;
      };
      const hub = new CapturingSessionEventHub();
      const service = new PiSessionService(hub, {
        agentDir: "/tmp/pi-web-test-agent",
        archiveStore: emptyArchiveStore(),
        createAgentRuntime,
        sessionManager: {
          create: (cwd, options) => realGateway.create(cwd, options),
          list: (cwd) => realGateway.list(cwd),
          listAll: () => realGateway.listAll(),
          resolveSessionFile: (cwd, sessionId) => realGateway.resolveSessionFile(cwd, sessionId),
          invalidateSessionFile: (path) => {
            invalidated.push(path);
            realGateway.invalidateSessionFile(path);
          },
          open,
        },
        modelRuntime: testModelRuntime,
        heartbeatIntervalMs: 60_000,
      });

      expect(await service.list("/workspace")).toEqual([expect.objectContaining({ id: "edit-session", firstMessage: "old prompt" })]);
      await service.status(sessionRef("edit-session"));
      await expect(service.editMessage(sessionRef("edit-session"), "u1", undefined, "new prompt")).resolves.toEqual({ edited: true });
      expect(await service.list("/workspace")).toEqual([expect.objectContaining({ id: "edit-session", firstMessage: "new prompt" })]);
      await expect(service.editMessage(sessionRef("edit-session"), "a1", 0, "new plan")).resolves.toEqual({ edited: true });
      await expect(service.editMessage(sessionRef("edit-session"), "a1", 1, "new answer")).resolves.toEqual({ edited: true });

      const saved = (await readFile(sessionPath, "utf8")).trim().split("\n").map(parseJsonRecord);
      expect(messageContent(savedEntry(saved, 1))).toEqual([{ type: "text", text: "new prompt" }, { type: "image", data: "abc", mimeType: "image/png" }]);
      expect(messageContent(savedEntry(saved, 2))).toEqual([{ type: "thinking", thinking: "new plan" }, { type: "text", text: "new answer" }]);
      expect(invalidated).toEqual([sessionPath, sessionPath, sessionPath]);
      expect(open).toHaveBeenCalledTimes(4);
      expect(open).toHaveBeenCalledWith(sessionPath);
      expect(runtimes.slice(0, -1).every((runtime) => runtime.calls.dispose === 1)).toBe(true);
      expect(hub.sessionEvents.filter(({ event }) => event.type === "session.history.refresh")).toHaveLength(3);
      await service.dispose();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

function parseJsonRecord(line: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(line);
  if (!isRecord(parsed)) throw new Error("Expected JSON object line");
  return parsed;
}

function savedEntry(entries: readonly Record<string, unknown>[], index: number): Record<string, unknown> {
  const entry = entries[index];
  if (entry === undefined) throw new Error(`Missing saved entry ${String(index)}`);
  return entry;
}

function messageContent(entry: Record<string, unknown>): unknown {
  const message = entry["message"];
  if (!isRecord(message)) throw new Error("Expected message object");
  return message["content"];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
