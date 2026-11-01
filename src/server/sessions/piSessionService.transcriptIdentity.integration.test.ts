import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "pi-web-typebox";
import { describe, expect, it } from "vitest";
import { createAgentSession, DefaultResourceLoader, defineTool, SessionManager, SettingsManager } from "../../piSdk.js";
import type { SessionUiEvent } from "../../shared/apiTypes.js";
import { normalizeMessages } from "../../client/src/chatMessages.js";
import { groupChatMessages } from "../../client/src/chatGroups.js";
import { applyTranscriptEvent } from "../../client/src/chatTranscript.js";
import type { ChatLine } from "../../client/src/chatTypes.js";
import { messageNavigationEntries, resolveMessageNavigationEntry } from "../../client/src/messageNavigator.js";
import { parseSessionSocketEvent } from "../../client/src/sessionSocket.js";
import { SessionEventHub, type RealtimeSocket } from "../realtime/sessionEventHub.js";
import { PiSessionService, type PiSessionRuntime } from "./piSessionService.js";
import { createTestModelRuntime, emptyArchiveStore, runtimeCreator, sessionGateway, testModel } from "./piSessionService.testSupport.js";

// Real SDK subscriptions, appends, hub serialization and service snapshots;
// only provider transport and runtime construction are injected.
describe("native transcript identity handoff", () => {
  it("retains selections, tool-image and CAS result identities across live completion and snapshot replacement", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-web-transcript-identity-"));
    const modelRuntime = await createTestModelRuntime();
    await modelRuntime.setRuntimeApiKey("anthropic", "isolated-test-key");
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: "off" });
    const manager = SessionManager.create(directory, join(directory, "sessions"));
    const loader = new DefaultResourceLoader({
      cwd: directory, agentDir: directory, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
      agentsFilesOverride: () => ({ agentsFiles: [] }),
    });
    await loader.reload();
    const image = { type: "image" as const, mimeType: "image/png", data: "QUJD" };
    const media = [{ kind: "audio", ref: `sha256:${"a".repeat(64)}`, name: "clip.mp3", mimeType: "audio/mpeg", size: 5 }];
    const { session } = await createAgentSession({
      cwd: directory, agentDir: directory, sessionManager: manager, settingsManager,
      resourceLoader: loader, modelRuntime, model: testModel(), tools: ["capture", "pi_web_send_media"],
      customTools: [defineTool({
        name: "capture", label: "Capture", description: "Return an isolated test image", parameters: Type.Object({}),
        execute: () => Promise.resolve({ content: [image], details: {} }),
      }), defineTool({
        name: "pi_web_send_media", label: "Media", description: "Return an isolated CAS reference", parameters: Type.Object({}),
        execute: () => Promise.resolve({ content: [], details: { media } }),
      })],
    });
    session.setSessionName("Transcript identity test");
    let requests = 0;
    session.agent.streamFunction = () => {
      requests += 1;
      const message: AssistantMessage = {
        role: "assistant", api: "anthropic-messages", provider: "anthropic", model: testModel().id,
        content: requests === 1
          ? [{ type: "text", text: "Repeated reply" },
            { type: "toolCall", id: "capture-call", name: "capture", arguments: {} },
            { type: "toolCall", id: "media-call", name: "pi_web_send_media", arguments: {} }]
          : [{ type: "text", text: requests === 2 ? "After capture" : "Repeated reply" }],
        stopReason: requests === 1 ? "toolUse" : "stop", timestamp: 123,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: requests === 1 ? "toolUse" : "stop", message });
      stream.end(message);
      return stream;
    };
    const runtime: PiSessionRuntime = {
      cwd: directory, session, setRebindSession: () => undefined,
      fork: () => Promise.resolve({ cancelled: true }),
      dispose: () => { session.dispose(); return Promise.resolve(); },
    };
    const hub = new SessionEventHub();
    const service = new PiSessionService(hub, {
      agentDir: directory, modelRuntime, createAgentRuntime: runtimeCreator(runtime),
      sessionManager: { ...sessionGateway([]), readBranch: (path) => Promise.resolve(SessionManager.open(path).getBranch()) },
      archiveStore: emptyArchiveStore(), heartbeatIntervalMs: 60_000,
    });
    const events: SessionUiEvent[] = [];
    const nativeAppends: unknown[] = [];
    const nativeEndWasPersisted: boolean[] = [];
    let live: ChatLine[] = [];
    const provisional: ReturnType<typeof messageNavigationEntries> = [];
    const socket: RealtimeSocket = {
      OPEN: 1, readyState: 1, terminate() { /* no transport to close */ }, on() { /* fixture lifetime */ },
      send(payload) {
        const event = parseSessionSocketEvent(JSON.parse(payload));
        if (event === undefined) throw new Error("Invalid producer frame");
        events.push(event);
        live = applyTranscriptEvent(live, event) ?? live;
        if (event.type === "assistant.start") provisional.push(...messageNavigationEntries(live).filter((entry) => entry.streamId !== undefined && entry.entryId === undefined));
      },
    };
    const observe = session.subscribe((event) => {
      if (event.type === "entry_appended") nativeAppends.push(event.entry);
      if (event.type === "message_end" && (event.message.role === "assistant" || event.message.role === "toolResult")) {
        // The regression depends on the real ordering, not a fixture supplying
        // an entry ID at message_end or inventing a regular entry_appended.
        nativeEndWasPersisted.push(manager.getBranch().some((entry) => entry.type === "message" && entry.message === event.message));
      }
    });
    try {
      await service.start(directory);
      hub.add(session.sessionId, socket);
      await session.prompt("Capture an image");
      await session.prompt("A later reply");
      const ref = { id: session.sessionId, cwd: directory };
      const snapshot = await service.transcriptSnapshot(ref);
      const page = await service.messages(ref);
      const durable = messageNavigationEntries(normalizeMessages(snapshot.page.messages));
      const firstTarget = provisional.find((entry) => entry.preview === "Repeated reply");
      expect(firstTarget).toBeDefined();
      const first = resolveMessageNavigationEntry(durable, firstTarget);
      expect(first).toMatchObject({ projection: 0, streamId: firstTarget?.streamId });
      expect(first?.entryId).toBeDefined();
      expect(first?.entryId).not.toBe(durable.at(-1)?.entryId);
      expect(resolveMessageNavigationEntry(messageNavigationEntries(live), firstTarget)?.entryId).toBe(first?.entryId);
      expect(messageNavigationEntries(live).filter((entry) => entry.role === "assistant").map((entry) => entry.key))
        .toEqual(durable.filter((entry) => entry.role === "assistant").map((entry) => entry.key));
      expect(page.messages).toEqual(snapshot.page.messages);
      expect(snapshot.partial).toBeNull();
      expect(snapshot.tools).toEqual([]);
      expect(snapshot.seq).toBe(hub.currentSeq(session.sessionId));
      expect(events.map((event) => event.seq)).toEqual(Array.from({ length: events.length }, (_, index) => (events[0]?.seq ?? 0) + index));
      expect(nativeAppends).toEqual([]);
      expect(nativeEndWasPersisted).toEqual([false, false, false, false, false]);

      const assistantEntries = manager.getBranch().filter((entry) => entry.type === "message").filter((entry) => entry.message.role === "assistant");
      expect(assistantEntries).toHaveLength(3);
      for (const entry of assistantEntries) {
        const handoff = events.find((event) => event.type === "message.identity" && event.entryId === entry.id);
        const expectedStreamId: unknown = expect.any(String);
        expect(handoff).toMatchObject({ type: "message.identity", streamId: expectedStreamId });
        const end = events.find((event) => event.type === "message.end" && typeof event.message === "object" && event.message !== null
          && "streamId" in event.message && event.message.streamId === (handoff?.type === "message.identity" ? handoff.streamId : undefined));
        expect(end).toBeDefined();
        if (end?.type !== "message.end") throw new Error("Missing completed assistant");
        expect(end.message).not.toHaveProperty("entryId");
        if (handoff === undefined) throw new Error("Missing persistence handoff");
        expect(events.indexOf(end)).toBeLessThan(events.indexOf(handoff));
        expect(entry.message).not.toHaveProperty("entryId");
        expect(entry.message).not.toHaveProperty("streamId");
      }
      const result = manager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "capture-call");
      expect(result).toBeDefined();
      expect(events).toContainEqual(expect.objectContaining({ type: "message.identity", entryId: result?.id, toolCallId: "capture-call" }));
      const liveImages = groupChatMessages(live).filter((group) => group.kind === "tool-image");
      const savedImages = groupChatMessages(normalizeMessages(snapshot.page.messages)).filter((group) => group.kind === "tool-image");
      expect(liveImages).toHaveLength(1);
      expect(liveImages[0]?.message.entryId).toBe(result?.id);
      expect(savedImages[0]?.message.entryId).toBe(result?.id);
      expect(liveImages[0]?.message.parts).toEqual(savedImages[0]?.message.parts);
      const mediaResult = manager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "media-call");
      expect(mediaResult).toBeDefined();
      expect(events).toContainEqual(expect.objectContaining({ type: "message.identity", entryId: mediaResult?.id, toolCallId: "media-call" }));
      const liveMedia = live.filter((line) => line.mediaToolCallIds?.includes("media-call") === true);
      const savedMedia = normalizeMessages(snapshot.page.messages).filter((line) => line.mediaToolCallIds?.includes("media-call") === true);
      expect(liveMedia).toHaveLength(1);
      expect(liveMedia[0]?.entryId).toBe(mediaResult?.id);
      expect(liveMedia).toEqual(savedMedia);
      const reopened = SessionManager.open(manager.getSessionFile() ?? "");
      expect(reopened.getBranch().filter((entry) => entry.type === "message").map((entry) => entry.id))
        .toEqual(manager.getBranch().filter((entry) => entry.type === "message").map((entry) => entry.id));
      for (const entry of reopened.getBranch()) {
        if (entry.type !== "message") continue;
        expect(entry.message).not.toHaveProperty("streamId");
        expect(entry.message).not.toHaveProperty("entryId");
      }
      expect(requests).toBe(3);
    } finally {
      observe();
      await service.dispose();
      session.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
