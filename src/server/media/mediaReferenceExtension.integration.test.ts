import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "../../piSdk.js";
import { describe, expect, it } from "vitest";
import { chatMediaFromToolDetails } from "../../shared/chatMedia.js";
import { createTestModelRuntime, testModel } from "../sessions/piSessionService.testSupport.js";
import { createSendMediaToolDefinition } from "../sessions/sendMediaTool.js";
import { LocalCasMediaStore } from "./localCasMediaStore.js";
import { createMediaReferenceExtension } from "./mediaReferenceExtension.js";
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
        extensionFactories: [createMediaReferenceExtension({
          mediaStore: store, hydratedImageCache: createHydratedImageCache(), hydratedImageCoordinator: createHydratedImageCoordinator(),
        })],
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
});
