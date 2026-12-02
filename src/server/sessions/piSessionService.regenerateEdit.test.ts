import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createPiSessionManagerGateway } from "./piSessionManagerGateway.js";
import { PiSessionService, type PiSessionServiceDependencies } from "./piSessionService.js";
import { CapturingSessionEventHub, emptyArchiveStore, fakeRuntime, fakeSessionManager, runtimeCreator, sessionGateway, sessionRecord, sessionRef, testModelRuntime, type RuntimeCreator } from "./piSessionService.testSupport.js";

describe("PiSessionService regenerate and edit", () => {
  it("rejects unsupported regeneration without changing history or queues", async () => {
    const hub = new CapturingSessionEventHub();
    const entries = [
      { type: "message", id: "u1", parentId: null, message: { role: "user", content: [{ type: "text", text: "Try again" }] } },
      { type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: "Old answer" } },
      { type: "message", id: "tool1", parentId: "a1", message: { role: "toolResult", content: "done" } },
    ];
    let leafId = "tool1";
    const manager = fakeSessionManager("/workspace", {
      getBranch: () => entries.slice(0, entries.findIndex((entry) => entry.id === leafId) + 1),
      getLeafId: () => leafId,
      branch: (entryId) => { leafId = entryId; },
    });
    const fake = fakeRuntime("regen-session", { sessionManager: manager });
    const service = new PiSessionService(hub, {
      agentDir: "/tmp/pi-web-test-agent",
      createAgentRuntime: runtimeCreator(fake.runtime),
      sessionManager: sessionGateway([sessionRecord("regen-session")]),
      modelRuntime: testModelRuntime,
      heartbeatIntervalMs: 60_000,
    });

    try {
      await expect(service.regenerate(sessionRef("regen-session"), "a1", "tool1")).rejects.toThrow("public session-level continuation API");
      expect(leafId).toBe("tool1");
      expect(fake.calls.refreshContext).toBe(0);
      expect(manager.getBranch()).toEqual(entries);
      expect(entries).toHaveLength(3);
      expect(fake.calls.clearQueue).toBe(0);
      expect(fake.calls.prompt).toEqual([]);
      expect(fake.calls.sendCustomMessage).toEqual([]);
      expect(hub.sessionEvents.some(({ event }) => event.type === "session.history.refresh" || event.type === "session.tree.changed")).toBe(false);
    } finally { await service.dispose(); }
  });

  it.each(["stale", "older", "off-branch", "streaming", "compacting", "bash", "queued"] as const)("rejects %s regeneration without moving history", async (scenario) => {
    const branch = vi.fn();
    const entries = [
      { type: "message", id: "u1", message: { role: "user", content: "prompt" } },
      { type: "message", id: "a1", message: { role: "assistant", content: "first" } },
      { type: "message", id: "a2", message: { role: "assistant", content: "last" } },
    ];
    const fake = fakeRuntime("guarded", { sessionManager: fakeSessionManager("/workspace", { getBranch: () => entries, getLeafId: () => "a2", branch }),
      isStreaming: scenario === "streaming", isCompacting: scenario === "compacting", isBashRunning: scenario === "bash", pendingMessageCount: scenario === "queued" ? 1 : 0 });
    const service = new PiSessionService(new CapturingSessionEventHub(), { agentDir: "/tmp/pi-web-test-agent", modelRuntime: testModelRuntime,
      archiveStore: emptyArchiveStore(), createAgentRuntime: runtimeCreator(fake.runtime), sessionManager: sessionGateway([sessionRecord("guarded")]), heartbeatIntervalMs: 60_000 });
    try {
      await expect(service.regenerate(sessionRef("guarded"), scenario === "older" ? "a1" : scenario === "off-branch" ? "missing" : "a2", scenario === "stale" ? "old-leaf" : "a2")).rejects.toThrow();
      expect(branch).not.toHaveBeenCalled();
      expect(fake.calls.prompt).toEqual([]);
      expect(fake.calls.sendCustomMessage).toEqual([]);
    } finally { await service.dispose(); }
  });

  it("blocks prompts, commands, archival and competing edits throughout asynchronous file validation", async () => {
    let release!: (branch: unknown[]) => void;
    let entered!: () => void;
    const pending = new Promise<unknown[]>((resolve) => { release = resolve; });
    const reading = new Promise<void>((resolve) => { entered = resolve; });
    const fake = fakeRuntime("guarded", { sessionManager: fakeSessionManager("/workspace", { getLeafId: () => "leaf" }) });
    const service = new PiSessionService(new CapturingSessionEventHub(), { agentDir: "/tmp/pi-web-test-agent", modelRuntime: testModelRuntime,
      archiveStore: emptyArchiveStore(), createAgentRuntime: runtimeCreator(fake.runtime), sessionManager: { ...sessionGateway([sessionRecord("guarded")]), readBranch: () => { entered(); return pending; } }, heartbeatIntervalMs: 60_000 });
    try {
      const editing = service.editMessage(sessionRef("guarded"), "missing", undefined, "new", "leaf");
      const rejected = expect(editing).rejects.toThrow("changed");
      await reading;
      await expect(service.prompt(sessionRef("guarded"), "do not send")).rejects.toThrow();
      await expect(service.runCommand(sessionRef("guarded"), "/name do-not-write")).rejects.toThrow();
      await expect(service.regenerate(sessionRef("guarded"), "assistant", "leaf")).rejects.toThrow();
      await expect(service.editMessage(sessionRef("guarded"), "missing", undefined, "second", "leaf")).rejects.toThrow();
      await expect(service.archiveTree(sessionRef("guarded"))).rejects.toThrow("Session lifecycle changed");
      release([{ id: "external-append" }]);
      await rejected;
      expect(fake.calls.prompt).toEqual([]);
      expect(fake.calls.dispose).toBe(0);
    } finally { release([]); await service.dispose(); }
  });

  it("rejects external appends even when a bare branch selection has not been persisted", async () => {
    const entries = [
      { type: "message", id: "user", message: { role: "user", content: "prompt" } },
      { type: "custom", id: "checkpoint", customType: "metadata" },
      { type: "message", id: "assistant", message: { role: "assistant", content: "answer" } },
    ];
    let leaf = "assistant";
    let diskBranch = [...entries];
    const fake = fakeRuntime("selected-branch", { sessionManager: fakeSessionManager("/workspace", {
      getLeafId: () => leaf, getEntries: () => entries,
      getBranch: () => leaf === "assistant" ? entries : entries.slice(0, 2),
      branch: (id) => { leaf = id; },
    }), navigateTree: (id) => { leaf = id; return Promise.resolve({ cancelled: false }); } });
    const hub = new CapturingSessionEventHub();
    const service = new PiSessionService(hub, { agentDir: "/tmp/pi-web-test-agent", modelRuntime: testModelRuntime,
      archiveStore: emptyArchiveStore(), createAgentRuntime: runtimeCreator(fake.runtime),
      sessionManager: { ...sessionGateway([sessionRecord("selected-branch")]), readBranch: () => Promise.resolve(diskBranch) }, heartbeatIntervalMs: 60_000 });
    try {
      await expect(service.navigateTree(sessionRef("selected-branch"), { targetId: "checkpoint", expectedLeafId: "assistant", summary: { mode: "none" } })).resolves.toEqual({ cancelled: false });
      diskBranch = [...entries, { type: "message", id: "external", message: { role: "user", content: "outside" } }];
      await expect(service.editMessage(sessionRef("selected-branch"), "user", undefined, "replacement", "checkpoint")).rejects.toThrow("changed");
      expect(leaf).toBe("checkpoint");
      expect(fake.calls.dispose).toBe(0);
    } finally { await service.dispose(); }
  });

  it("rejects archived mutations without opening a runtime", async () => {
    const createAgentRuntime = vi.fn<RuntimeCreator>();
    const archiveStore: NonNullable<PiSessionServiceDependencies["archiveStore"]> = {
      ...emptyArchiveStore(), get: () => Promise.resolve({ sessionId: "archived", cwd: "/workspace", archivedAt: "2026-01-01T00:00:00.000Z" }),
    };
    const service = new PiSessionService(new CapturingSessionEventHub(), { agentDir: "/tmp/pi-web-test-agent", modelRuntime: testModelRuntime,
      archiveStore, createAgentRuntime, sessionManager: sessionGateway([]), heartbeatIntervalMs: 60_000 });
    try {
      await expect(service.regenerate(sessionRef("archived"), "a", "leaf")).rejects.toThrow("read-only");
      await expect(service.editMessage(sessionRef("archived"), "u", undefined, "new", "leaf")).rejects.toThrow("read-only");
      expect(createAgentRuntime).not.toHaveBeenCalled();
    } finally { await service.dispose(); }
  });

  it("edits persisted user text and assistant text or thinking parts through direct-open while keeping listings fresh", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "pi-web-edit-message-"));
    let service: PiSessionService | undefined;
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
      });
      const readBranch = realGateway.readBranch?.bind(realGateway);
      const readEntries = realGateway.readEntries?.bind(realGateway);
      if (readBranch === undefined || readEntries === undefined) throw new Error("Expected transcript readers");
      const open = vi.fn((path: string) => realGateway.open(path));
      const invalidated: string[] = [];
      const runtimes: ReturnType<typeof fakeRuntime>[] = [];
      let failProjection = false;
      const createAgentRuntime: RuntimeCreator = async (_factory, options) => {
        await Promise.resolve();
        const fake = fakeRuntime("edit-session", { sessionFile: options.sessionManager.getSessionFile(), sessionManager: options.sessionManager,
          ...(failProjection ? { refreshContext: () => { throw new Error("projection failed"); } } : {}),
        });
        runtimes.push(fake);
        return fake.runtime;
      };
      const hub = new CapturingSessionEventHub();
      service = new PiSessionService(hub, {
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
          readBranch,
          readEntries,
        },
        modelRuntime: testModelRuntime,
        heartbeatIntervalMs: 60_000,
      });

      expect(await service.list("/workspace")).toEqual([expect.objectContaining({ id: "edit-session", firstMessage: "old prompt" })]);
      await service.status(sessionRef("edit-session"));
      const activityPath = `${sessionPath}.pi-web-activity.json`;
      await writeFile(activityPath, JSON.stringify({ owner: "another-process", updatedAt: Date.now() }));
      await expect(service.regenerate(sessionRef("edit-session"), "a1", "a1")).rejects.toThrow("another Pi process");
      await expect(service.editMessage(sessionRef("edit-session"), "u1", undefined, "blocked", "a1")).rejects.toThrow("another Pi process");
      await rm(activityPath);
      await expect(service.editMessage(sessionRef("edit-session"), "u1", undefined, "new prompt", "a1")).resolves.toEqual({ edited: true });
      expect(await service.list("/workspace")).toEqual([expect.objectContaining({ id: "edit-session", firstMessage: "new prompt" })]);
      await expect(service.editMessage(sessionRef("edit-session"), "a1", 0, "new plan", "a1")).resolves.toEqual({ edited: true });
      await expect(service.editMessage(sessionRef("edit-session"), "a1", 1, "new answer", "a1")).resolves.toEqual({ edited: true });

      const saved = (await readFile(sessionPath, "utf8")).trim().split("\n").map(parseJsonRecord);
      expect(messageContent(savedEntry(saved, 1))).toEqual([{ type: "text", text: "new prompt" }, { type: "image", data: "abc", mimeType: "image/png" }]);
      expect(messageContent(savedEntry(saved, 2))).toEqual([{ type: "thinking", thinking: "new plan" }, { type: "text", text: "new answer" }]);
      expect(invalidated).toEqual([sessionPath, sessionPath, sessionPath]);
      const backups = (await readdir(tempDir)).filter((name) => name.endsWith(".bak"));
      expect(backups).toHaveLength(3);
      expect(await Promise.all(backups.map((name) => readFile(join(tempDir, name), "utf8")))).toContain(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
      expect(open).toHaveBeenCalledTimes(4);
      expect(open).toHaveBeenCalledWith(sessionPath);
      expect(runtimes.slice(0, -1).every((runtime) => runtime.calls.dispose === 1)).toBe(true);
      expect(hub.sessionEvents.filter(({ event }) => event.type === "session.history.refresh")).toHaveLength(3);
      failProjection = true;
      await expect(service.editMessage(sessionRef("edit-session"), "a1", 1, "saved despite reopen failure", "a1")).rejects.toThrow("projection failed");
      expect(await readFile(sessionPath, "utf8")).toContain("saved despite reopen failure");
      expect(runtimes.at(-1)?.calls.dispose).toBe(1);
    } finally {
      await service?.dispose();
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
