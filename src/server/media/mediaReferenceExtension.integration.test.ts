import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type BoundaryResult, type BoundaryState, type ExtensionFactory, type SessionBoundaryDraft } from "../../piSdk.js";
import { describe, expect, it, vi } from "vitest";
import { chatMediaFromToolDetails } from "../../shared/chatMedia.js";
import { imageMediaReferenceMarkdown } from "../../shared/mediaReferences.js";
import { createTestModelRuntime, testModel } from "../sessions/piSessionService.testSupport.js";
import { normalizeMessages } from "../../client/src/chatMessages.js";
import { rewriteSessionMessageText } from "../sessions/sessionMessageEdit.js";
import { createSendMediaToolDefinition } from "../sessions/sendMediaTool.js";
import { LocalCasMediaStore } from "./localCasMediaStore.js";
import { createMediaReferenceResourceLoaderOptions } from "./mediaReferenceExtension.js";
import type { ProviderImageMediaStore } from "./mediaStore.js";
import { createHydratedImageCache } from "./hydratedImageCache.js";
import { createHydratedImageCoordinator } from "./hydratedImageCoordinator.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=";

// Real Pi hooks and JSONL persistence; all state is temporary, the transport is
// fake, and no user extensions, credentials, or live provider are consulted.
describe("durable media through the selected SDK", () => {
  it("persists read images and sent audio as CAS refs, hydrating only provider context", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-web-media-sdk-"));
    let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
    try {
      await writeFile(join(directory, "photo.png"), Buffer.from(PNG, "base64"));
      await writeFile(join(directory, "clip.mp3"), "isolated-audio");
      const store = new LocalCasMediaStore({ dataDir: join(directory, "data") });
      const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: "off" });
      const loader = new DefaultResourceLoader({
        cwd: directory, agentDir: directory, settingsManager,
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
        agentsFilesOverride: () => ({ agentsFiles: [] }),
        ...createMediaReferenceResourceLoaderOptions({
          mediaStore: store, hydratedImageCache: createHydratedImageCache(), hydratedImageCoordinator: createHydratedImageCoordinator(),
        }),
      });
      await loader.reload();
      expect(loader.getExtensions().errors).toEqual([]);
      const manager = SessionManager.create(directory, join(directory, "sessions"));
      const modelRuntime = await createTestModelRuntime();
      await modelRuntime.setRuntimeApiKey(testModel().provider, "isolated-test-key");
      ({ session } = await createAgentSession({
        cwd: directory, agentDir: directory, settingsManager, resourceLoader: loader,
        sessionManager: manager, modelRuntime, model: testModel(),
        customTools: [createSendMediaToolDefinition(directory, store)],
      }));
      const errors: unknown[] = [];
      await session.bindExtensions({ onError: (error) => errors.push(error) });
      let requests = 0;
      session.agent.streamFunction = (_model, context) => {
        requests++;
        if (requests > 1) {
          const imageResult = context.messages.find((message) => message.role === "toolResult" && message.toolName === "read");
          expect(imageResult?.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: "image", mimeType: "image/png" })]));
        }
        const message: AssistantMessage = {
          role: "assistant", api: "anthropic-messages", provider: testModel().provider, model: testModel().id,
          content: requests === 1 ? [
            { type: "toolCall", id: "read-image", name: "read", arguments: { path: "photo.png" } },
            { type: "toolCall", id: "send-audio", name: "pi_web_send_media", arguments: { paths: ["clip.mp3"] } },
          ] : [{ type: "text", text: "Done" }],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: requests === 1 ? "toolUse" : "stop", timestamp: requests,
        };
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: requests === 1 ? "toolUse" : "stop", message });
        stream.end(message);
        return stream;
      };
      await session.prompt("Read the image, then send the audio");
      expect(requests).toBe(2);
      expect(errors).toEqual([]);
      const file = manager.getSessionFile();
      if (file === undefined) throw new Error("Expected persistent fixture history");
      const history = await readFile(file, "utf8");
      expect(history).toContain("pi-web-media:sha256:");
      expect(history).not.toContain(PNG);
      const result = session.messages.find((message) => message.role === "toolResult" && message.toolName === "pi_web_send_media");
      expect(result).toMatchObject({ isError: false });
      if (result?.role !== "toolResult") throw new Error("Expected sent-media tool result");
      const media = chatMediaFromToolDetails(result.toolName, result.details);
      expect(media).toMatchObject([{ kind: "audio" }]);
      expect(media?.[0]?.ref).toMatch(/^sha256:[a-f0-9]{64}$/u);
      expect(session.messages.some((message) => message.role === "toolResult" && message.content.some((part) => part.type === "image"))).toBe(false);
    } finally {
      await session?.abort();
      session?.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("hydrates the original CAS image for the provider after an unchanged raw user-text save and reopen", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-web-edited-media-sdk-"));
    let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
    try {
      const store = new LocalCasMediaStore({ dataDir: join(directory, "data") });
      const stored = await store.putImage({ bytes: Buffer.from(PNG, "base64"), mimeType: "image/png", originalName: "photo.png" });
      const reference = imageMediaReferenceMarkdown(stored);
      const text = `Caption\n\n${reference}\n\nFollowing text`;
      const manager = SessionManager.create(directory, join(directory, "sessions"));
      const userId = manager.appendMessage({ role: "user", content: [
        { type: "text", text: "Caption" }, { type: "text", text: reference }, { type: "text", text: "Following text" },
      ], timestamp: 1 });
      manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Original answer" }],
        api: "anthropic-messages", provider: testModel().provider, model: testModel().id, stopReason: "stop", timestamp: 2,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      });
      const file = manager.getSessionFile();
      if (file === undefined) throw new Error("Expected persistent fixture history");
      const user = manager.getBranch().find((entry) => entry.id === userId);
      if (user?.type !== "message") throw new Error("Expected user entry");
      const [displayed] = normalizeMessages([{ ...user.message, entryId: userId }]);
      expect(displayed?.parts.some((part) => part.type === "media")).toBe(true);
      expect(displayed?.editText).toBe(text);
      if (displayed?.editText === undefined) throw new Error("Expected raw editable text");
      await rewriteSessionMessageText(file, userId, undefined, displayed.editText, manager.getLeafId());
      const reopened = SessionManager.open(file, join(directory, "sessions"));
      expect(reopened.getBranch().find((entry) => entry.id === userId)).toMatchObject({ message: { content: [{ type: "text", text }] } });
      const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: "off" });
      const loader = new DefaultResourceLoader({
        cwd: directory, agentDir: directory, settingsManager,
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        ...createMediaReferenceResourceLoaderOptions({
          mediaStore: store, hydratedImageCache: createHydratedImageCache(), hydratedImageCoordinator: createHydratedImageCoordinator(),
        }),
      });
      await loader.reload();
      const modelRuntime = await createTestModelRuntime();
      await modelRuntime.setRuntimeApiKey(testModel().provider, "isolated-test-key");
      ({ session } = await createAgentSession({ cwd: directory, agentDir: directory, settingsManager, resourceLoader: loader,
        sessionManager: reopened, modelRuntime, model: testModel(), noTools: "all" }));
      const errors: unknown[] = [];
      await session.bindExtensions({ onError: (error) => errors.push(error) });
      const requests: unknown[] = [];
      session.agent.streamFunction = (_model, context) => {
        requests.push(structuredClone(context.messages));
        return completedResponse(3);
      };
      await session.prompt("Use the original image");
      expect(requests).toHaveLength(1);
      expect(JSON.stringify(requests[0])).toContain('"type":"image"');
      expect(JSON.stringify(requests[0])).toContain(PNG);
      expect(errors).toEqual([]);
      const history = await readFile(file, "utf8");
      expect(history).toContain(JSON.stringify({ type: "text", text }));
      expect(history).not.toContain(PNG);
      expect(reopened.getEntries().filter((entry) => entry.type === "message" && entry.id === userId)).toHaveLength(1);
      expect(session.messages[0]).toMatchObject({ role: "user", content: [{ type: "text", text }] });
    } finally {
      await session?.abort();
      session?.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each((["turn_end", "agent_before_settle"] as const).flatMap((boundary) =>
    (["custom_message", "context_edit"] as const).flatMap((draftType) =>
      [false, true].map((storageFails) => ({ boundary, draftType, storageFails })),
    ),
  ))("externalizes $boundary $draftType drafts before JSONL append (storageFails=$storageFails)", async ({ boundary, draftType, storageFails }) => {
    const directory = await mkdtemp(join(tmpdir(), "pi-web-boundary-media-"));
    let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
    try {
      const store = new LocalCasMediaStore({ dataDir: join(directory, "data") });
      const putImage = vi.spyOn(store, "putImage");
      if (storageFails) putImage.mockRejectedValue(new Error("isolated disk failure"));
      const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: "off" });
      const manager = SessionManager.create(directory, join(directory, "sessions"));
      const media = createMediaReferenceResourceLoaderOptions({
        mediaStore: store, hydratedImageCache: createHydratedImageCache(), hydratedImageCoordinator: createHydratedImageCoordinator(),
      });
      let dispatched = false;
      let proposed: SessionBoundaryDraft | undefined;
      const writer: ExtensionFactory = (pi) => {
        // Register late as well as loading after the guard. Host ordering must
        // still put this handler before the media boundary on every dispatch.
        pi.on("session_start", () => {
          const appendDraft = (event: BoundaryState): BoundaryResult | undefined => {
            if (dispatched) return;
            dispatched = true;
            const target = manager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "user");
            if (target === undefined) throw new Error("Expected a persisted user message");
            proposed = draftType === "custom_message"
              ? { type: "custom_message", customType: "boundary-image", display: false, details: { retained: true },
                content: [{ type: "text", text: "Boundary caption", textSignature: "opaque" }, { type: "image", data: PNG, mimeType: "image/png" }] }
              : { type: "context_edit", targetId: target.id, replacement: {
                content: [{ type: "text", text: "Boundary caption", textSignature: "opaque" }, { type: "image", data: PNG, mimeType: "image/png" }],
              } };
            return { entries: [...event.entries, { type: "custom", customType: "boundary-metadata", data: { retained: true } }, proposed,
              ...(draftType === "context_edit" ? [{ type: "custom_message" as const, customType: "boundary-continuation", content: "Continue", display: false }] : []),
            ], continue: true };
          };
          if (boundary === "turn_end") pi.on("turn_end", appendDraft);
          else pi.on("agent_before_settle", appendDraft);
        });
      };
      const loader = new DefaultResourceLoader({
        cwd: directory, agentDir: directory, settingsManager,
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        ...media,
        extensionFactories: [...media.extensionFactories, writer],
      });
      // Reload creates fresh registration maps. The override must run on both
      // initial load and replacement, not just mutate the first runner's order.
      await loader.reload();
      await loader.reload();
      expect(loader.getExtensions().errors).toEqual([]);
      expect(loader.getExtensions().extensions.at(-1)?.path).toBe("<inline:pi-web-media-references>");
      const modelRuntime = await createTestModelRuntime();
      await modelRuntime.setRuntimeApiKey(testModel().provider, "isolated-test-key");
      ({ session } = await createAgentSession({
        cwd: directory, agentDir: directory, settingsManager, resourceLoader: loader,
        sessionManager: manager, modelRuntime, model: testModel(), noTools: "all",
      }));
      const errors: unknown[] = [];
      await session.bindExtensions({ onError: (error) => errors.push(error) });
      let requests = 0;
      const providerContexts: unknown[] = [];
      session.agent.streamFunction = (_model, context) => {
        requests++;
        providerContexts.push(structuredClone(context.messages));
        return completedResponse(requests);
      };
      const appendedSnapshots: string[] = [];
      const persistedAtNotification: string[] = [];
      const file = manager.getSessionFile();
      if (file === undefined) throw new Error("Expected persistent fixture history");
      session.subscribe((event) => {
        if (event.type !== "entry_appended") return;
        if (event.entry.type !== "context_edit" && !(event.entry.type === "custom_message" && event.entry.customType === "boundary-image")) return;
        appendedSnapshots.push(JSON.stringify(event.entry));
        // Read the actual file at the notification boundary, not just after
        // settlement: a post-append scrub would already be too late here.
        persistedAtNotification.push(readFileSync(file, "utf8"));
      });
      await session.prompt("Inspect boundary media");
      expect(dispatched).toBe(true);
      expect(requests).toBe(2);
      expect(errors).toEqual([]);
      expect(putImage).toHaveBeenCalledTimes(1);
      const history = await readFile(file, "utf8");
      const expectedText = storageFails ? "PI WEB image was not persisted: isolated disk failure" : "pi-web-media:sha256:";
      for (const serialized of [history, JSON.stringify(manager.getEntries()), ...appendedSnapshots, ...persistedAtNotification]) {
        expect(serialized).not.toContain(PNG);
        expect(serialized).not.toContain('"type":"image"');
      }
      expect(appendedSnapshots).toHaveLength(1);
      expect(persistedAtNotification[0]).toContain(expectedText);
      expect(history).toContain(expectedText);
      expect(history).toContain("Boundary caption");
      expect(history).toContain('"textSignature":"opaque"');
      expect(manager.getEntries()).toContainEqual(expect.objectContaining({ type: "custom", customType: "boundary-metadata", data: { retained: true } }));
      const saved = manager.getEntries().find((entry) => entry.type === draftType);
      if (draftType === "custom_message") expect(saved).toMatchObject({ display: false, details: { retained: true } });
      else {
        const expectedTarget: unknown = expect.any(String);
        expect(saved).toMatchObject({ targetId: expectedTarget });
      }
      expect(JSON.stringify(proposed)).toContain(PNG); // No mutation of extension-owned drafts.
      expect(JSON.stringify(providerContexts[1])).toContain(storageFails ? expectedText : '"type":"image"');
      if (storageFails) expect(JSON.stringify(providerContexts[1])).not.toContain(PNG);
      else {
        const digest = createHash("sha256").update(Buffer.from(PNG, "base64")).digest("hex");
        expect((await store.fetchImage(`sha256:${digest}`)).bytes).toEqual(Buffer.from(PNG, "base64"));
      }
    } finally {
      await session?.abort();
      session?.dispose();
      vi.restoreAllMocks();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("refuses to load if the persistence guard is missing, duplicated, or incomplete", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-web-media-order-"));
    try {
      const store: ProviderImageMediaStore = { putImage: vi.fn(), fetchImage: vi.fn() };
      const media = createMediaReferenceResourceLoaderOptions({ mediaStore: store });
      const loader = new DefaultResourceLoader({
        cwd: directory, agentDir: directory, settingsManager: SettingsManager.inMemory(),
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        ...media,
      });
      await loader.reload();
      const registrations = loader.getExtensions();
      const guard = registrations.extensions[0];
      if (guard === undefined) throw new Error("Expected media guard");
      expect(() => media.extensionsOverride({ ...registrations, extensions: [] })).toThrow("refusing to load extensions");
      expect(() => media.extensionsOverride({ ...registrations, extensions: [guard, guard] })).toThrow("refusing to load extensions");
      for (const event of ["tool_result", "message_end", "turn_end", "agent_before_settle"]) {
        const handlers = new Map(guard.handlers);
        handlers.delete(event);
        expect(() => media.extensionsOverride({ ...registrations, extensions: [{ ...guard, handlers }] })).toThrow("refusing to load extensions");
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

function completedResponse(timestamp: number) {
  const message: AssistantMessage = {
    role: "assistant", api: "anthropic-messages", provider: testModel().provider, model: testModel().id,
    content: [{ type: "text", text: "Done" }],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp,
  };
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "done", reason: "stop", message });
  stream.end(message);
  return stream;
}
