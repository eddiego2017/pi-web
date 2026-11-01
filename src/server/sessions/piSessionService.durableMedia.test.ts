import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalCasMediaStore } from "../media/localCasMediaStore.js";
import { PiSessionService } from "./piSessionService.js";
import { CapturingSessionEventHub, emptyArchiveStore, fakeRuntime, fakeSessionManager, runtimeCreator, sessionGateway, sessionRecord, sessionRef, testModelRuntime } from "./piSessionService.testSupport.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=";

describe("PiSessionService durable prompt media", () => {
  it("externalizes prompt images before SDK queueing and optimistic browser echoes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-web-prompt-cas-"));
    const fake = fakeRuntime("session-1", { sessionManager: fakeSessionManager(directory), sessionName: "Media fixture" });
    const events = new CapturingSessionEventHub();
    const service = new PiSessionService(events, {
      agentDir: join(directory, "agent"), modelRuntime: testModelRuntime,
      archiveStore: emptyArchiveStore(),
      mediaStore: new LocalCasMediaStore({ dataDir: join(directory, "data") }),
      createAgentRuntime: runtimeCreator(fake.runtime),
      sessionManager: sessionGateway([sessionRecord("session-1", directory)]), heartbeatIntervalMs: 60_000,
    });
    try {
      await service.prompt(sessionRef("session-1", directory), "Look", undefined, [{ kind: "image", mimeType: "image/png", data: PNG, name: "shot.png" }]);
      expect(fake.calls.prompt).toHaveLength(1);
      expect(fake.calls.prompt[0]?.text).toContain("pi-web-media:sha256:");
      expect(JSON.stringify(fake.calls.prompt)).not.toContain(PNG);
      const echo = events.sessionEvents.find(({ event }) => event.type === "message.append");
      expect(JSON.stringify(echo)).toContain("pi-web-media:sha256:");
      expect(JSON.stringify(echo)).not.toContain(PNG);
    } finally {
      await service.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
