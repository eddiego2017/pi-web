import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { Type } from "pi-web-typebox";
import { describe, expect, it } from "vitest";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type BeforeAgentStartEvent } from "../../piSdk.js";
import { continuationContext } from "./responseContinuation.js";
import { PiSessionService, type PiSessionRuntime } from "./piSessionService.js";
import { CapturingSessionEventHub, createTestModelRuntime, emptyArchiveStore, runtimeCreator, sessionGateway, sessionRecord, sessionRef } from "./piSessionService.testSupport.js";

// Real AgentSession, extension runner, canonical tree, and provider registration.
// Only the model provider is fake; no AgentSession/Agent methods are replaced.
async function fixture(stopReason: AssistantMessage["stopReason"] = "stop") {
  const directory = await mkdtemp(join(tmpdir(), "pi-web-regen-lifecycle-"));
  const modelRuntime = await createTestModelRuntime();
  const requests: TranscriptContext["messages"][] = [];
  const lifecycle: string[] = [];
  const starts: BeforeAgentStartEvent[] = [];
  const errors: unknown[] = [];
  let toolCalls = 0;
  let boundaryContinued = false;
  modelRuntime.registerProvider("regen-fixture", {
    api: "anthropic-messages", apiKey: "isolated-test-key", baseUrl: "https://provider.invalid",
    models: [{ id: "regen-model", name: "Regeneration fixture", reasoning: false, input: ["text", "image"],
      contextWindow: 128_000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple: (model, context) => {
      requests.push(structuredClone(context.messages));
      lifecycle.push(`request:${String(requests.length)}`);
      const first = requests.length === 1;
      const useTool = requests.length === 2;
      const message: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: first ? [] : useTool
          ? [{ type: "toolCall", id: "probe-call", name: "safety_probe", arguments: {} }]
          : [{ type: "text", text: requests.length === 3 ? "New answer" : "Settled answer" }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: first ? "error" : useTool ? "toolUse" : "stop", timestamp: Date.now(),
        ...(first ? { errorMessage: "503 service unavailable" } : {}),
      };
      const stream = createAssistantMessageEventStream();
      if (first) stream.push({ type: "error", reason: "error", error: message });
      else {
        stream.push({ type: "start", partial: { ...message, stopReason: "pending", content: [] } });
        for (const [contentIndex, part] of message.content.entries()) {
          if (part.type === "toolCall") {
            stream.push({ type: "toolcall_start", contentIndex, partial: message });
            stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(part.arguments), partial: message });
            stream.push({ type: "toolcall_end", contentIndex, toolCall: part, partial: message });
          } else if (part.type === "text") {
            stream.push({ type: "text_start", contentIndex, partial: message });
            stream.push({ type: "text_delta", contentIndex, delta: part.text, partial: message });
            stream.push({ type: "text_end", contentIndex, content: part.text, partial: message });
          }
        }
        stream.push({ type: "done", reason: useTool ? "toolUse" : "stop", message });
      }
      stream.end(message);
      return stream;
    },
  });
  const model = modelRuntime.getModel("regen-fixture", "regen-model");
  if (model === undefined) throw new Error("Missing fixture model");
  const manager = SessionManager.inMemory(directory);
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 1 },
    compaction: { enabled: false }, cacheWarming: "off",
  });
  const loader = new DefaultResourceLoader({
    cwd: directory, agentDir: directory, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    agentsFilesOverride: () => ({ agentsFiles: [] }),
    extensionFactories: [continuationContext, (pi) => {
      pi.registerTool({ name: "safety_probe", label: "Safety probe", description: "Lifecycle test tool", parameters: Type.Object({}),
        execute: () => {
          toolCalls++;
          lifecycle.push("tool");
          return Promise.resolve({ content: [{ type: "text", text: "probe preserved" }], details: undefined });
        },
      });
      pi.on("before_agent_start", (event) => {
        starts.push(event);
        lifecycle.push("before_agent_start");
        event.systemPromptOptions.sections["regen-safety"] = "Prepared regeneration instructions";
        event.systemPromptOptions.selectedTools = ["safety_probe"];
      });
      pi.on("agent_before_settle", (event) => {
        lifecycle.push("agent_before_settle");
        if (boundaryContinued) return;
        boundaryContinued = true;
        return { entries: [...event.entries, { type: "custom_message" as const, customType: "settle-probe", content: "Check once before settling", display: false }], continue: true };
      });
      pi.on("agent_settled", () => { lifecycle.push("agent_settled"); });
    }],
  });
  await loader.reload();
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, modelRuntime, model,
    sessionManager: manager, settingsManager, resourceLoader: loader, noTools: "builtin", thinkingLevel: "off" });
  session.setSessionName("Regeneration lifecycle fixture");
  session.setActiveToolsByName([]);
  const userId = manager.appendMessage({ role: "user", content: [{ type: "text", text: "Original prompt" },
    { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=" }], timestamp: 1 });
  const assistantId = manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Old answer" }],
    api: model.api, provider: model.provider, model: model.id, timestamp: 2, stopReason,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  session.refreshContext();
  const entries = structuredClone(manager.getEntries());
  const runtime: PiSessionRuntime = { cwd: directory, session, setRebindSession: () => undefined,
    fork: () => Promise.resolve({ cancelled: true }), dispose: () => { session.dispose(); return Promise.resolve(); } };
  const hub = new CapturingSessionEventHub();
  const service = new PiSessionService(hub, { agentDir: directory, modelRuntime, archiveStore: emptyArchiveStore(),
    createAgentRuntime: runtimeCreator(runtime), sessionManager: sessionGateway([sessionRecord(manager.getSessionId(), directory)]), heartbeatIntervalMs: 60_000 });
  const ref = sessionRef(manager.getSessionId(), directory);
  await service.status(ref);
  await session.bindExtensions({ onError: (error) => errors.push(error) });
  return { service, session, manager, hub, ref, userId, assistantId, entries, requests, lifecycle, starts, errors,
    get toolCalls() { return toolCalls; },
    async dispose() { await service.dispose(); session.dispose(); await rm(directory, { recursive: true, force: true }); },
  };
}

describe("Pi regeneration lifecycle safety", () => {
  it("continues interrupted text in provider context without persisting a second copy", async () => {
    const f = await fixture("aborted");
    try {
      let unsubscribe: (() => void) | undefined;
      const settled = new Promise<void>((resolve) => {
        unsubscribe = f.session.subscribe((event) => { if (event.type === "agent_settled") resolve(); });
      });
      try {
        await f.service.continueResponse(f.ref, f.assistantId);
        await settled;
      } finally { unsubscribe?.(); }
      expect(f.requests[0]?.some((m) => m.role === "user" && JSON.stringify(m.content).includes("Old answer"))).toBe(true);
      expect(JSON.stringify(f.manager.getEntries().slice(f.entries.length))).not.toContain("Old answer");
      expect(f.session.getLastAssistantText()).toBe("Settled answer");
      expect(f.errors).toEqual([]);
    } finally { await f.dispose(); }
  });

  it("rejects unsupported regeneration before changing real SDK history, context, or tools", async () => {
    const f = await fixture();
    try {
      const messages = structuredClone(f.session.messages);
      await expect(f.service.regenerate(f.ref, f.assistantId, f.assistantId)).rejects.toThrow("public session-level continuation API");
      expect(f.manager.getLeafId()).toBe(f.assistantId);
      expect(f.manager.getEntries()).toEqual(f.entries);
      expect(f.session.messages).toEqual(messages);
      expect(f.session.getActiveToolNames()).toEqual([]);
      expect(f.requests).toEqual([]);
      expect(f.lifecycle).toEqual([]);
      expect(f.hub.sessionEvents.some(({ event }) => event.type === "session.history.refresh" || event.type === "session.tree.changed")).toBe(false);
      expect(f.errors).toEqual([]);
    } finally { await f.dispose(); }
  });

  it("demonstrates the supported custom-message alternative with preparation, tools, retry and settlement, but a different trigger and added context", async () => {
    const f = await fixture();
    try {
      // This public API is intentionally NOT wired into regenerate: the custom
      // start event lacks the original prompt and adds a model-visible message.
      f.manager.branch(f.userId);
      f.session.refreshContext();
      const events: string[] = [];
      const unsubscribe = f.session.subscribe((event) => { events.push(event.type); });
      try {
        await f.session.sendCustomMessage({ customType: "regeneration-request", content: "Answer the preceding user prompt again", display: false }, { triggerTurn: true });
      } finally { unsubscribe(); }
      expect(f.starts).toHaveLength(1);
      expect(f.starts[0]).toMatchObject({ messageType: "custom", message: { customType: "regeneration-request" } });
      expect(f.starts[0]).not.toHaveProperty("prompt");
      expect(f.requests).toHaveLength(4);
      for (const request of f.requests) {
        expect(getCurrentSystemPrompt(request)).toContain("Prepared regeneration instructions");
        expect(getCurrentTools(request).map((tool) => tool.name)).toEqual(["safety_probe"]);
        expect(request.some((message) => message.role === "assistant" && JSON.stringify(message.content).includes("Old answer"))).toBe(false);
      }
      const originalUser = f.entries.find((entry) => entry.id === f.userId);
      if (originalUser?.type !== "message") throw new Error("Missing original user entry");
      expect(f.requests[0]).toContainEqual(originalUser.message);
      expect(f.requests[0]).toContainEqual(expect.objectContaining({ role: "user", content: [{ type: "text", text: "Answer the preceding user prompt again" }] }));
      expect(f.toolCalls).toBe(1);
      expect(f.session.messages).toContainEqual(expect.objectContaining({ role: "toolResult", toolName: "safety_probe", isError: false }));
      expect(events).toContain("auto_retry_start");
      expect(events).toContain("auto_retry_end");
      expect(events.filter((type) => type === "agent_settled")).toHaveLength(1);
      expect(events.at(-1)).toBe("agent_settled");
      expect(f.lifecycle).toEqual(["before_agent_start", "request:1", "request:2", "tool", "request:3", "agent_before_settle", "request:4", "agent_before_settle", "agent_settled"]);
      expect(f.session.getLastAssistantText()).toBe("Settled answer");
      expect(f.session.isIdle).toBe(true);
      // Old entries, including the abandoned answer and exact user/image entry,
      // remain unchanged; only the selected branch and new entries differ.
      expect(f.manager.getEntries().slice(0, f.entries.length)).toEqual(f.entries);
      expect(f.manager.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "user")).toEqual([originalUser]);
      expect(f.manager.getBranch().some((entry) => entry.id === f.assistantId)).toBe(false);
      expect(f.manager.getBranch()).toContainEqual(expect.objectContaining({ type: "custom_message", customType: "regeneration-request" }));
      expect(f.errors).toEqual([]);
    } finally { await f.dispose(); }
  });
});
