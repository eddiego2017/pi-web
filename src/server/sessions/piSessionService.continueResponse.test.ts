import { describe, expect, it } from "vitest";
import { PiSessionService } from "./piSessionService.js";
import { CapturingSessionEventHub, emptyArchiveStore, fakeRuntime, fakeSessionManager, runtimeCreator, sessionGateway, sessionRecord, sessionRef, testModelRuntime } from "./piSessionService.testSupport.js";

const ref = sessionRef("continue-session");
const assistant = { id: "answer", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Partial" }] } };

describe("continuation eligibility", () => {
  it.each(["external append", "older reply", "new prompt", "streaming", "queued", "textless failure"])("rejects %s before writing", async (scenario) => {
    const branch = [assistant];
    if (scenario === "older reply") branch.push({ ...assistant, id: "newer" });
    if (scenario === "new prompt") branch.push({ ...assistant, id: "prompt", message: { role: "user", content: [] } });
    if (scenario === "textless failure") branch.push({ ...assistant, id: "failure", message: { role: "assistant", content: [] } });
    const fake = fakeRuntime(ref.id, {
      isStreaming: scenario === "streaming", pendingMessageCount: scenario === "queued" ? 1 : 0,
      sessionManager: fakeSessionManager("/workspace", { getBranch: () => branch, getLeafId: () => branch.at(-1)?.id ?? null }),
    });
    const service = new PiSessionService(new CapturingSessionEventHub(), {
      agentDir: "/tmp/pi-web-test-agent", modelRuntime: testModelRuntime, archiveStore: emptyArchiveStore(),
      createAgentRuntime: runtimeCreator(fake.runtime), sessionManager: { ...sessionGateway([sessionRecord(ref.id)]),
        readBranch: () => Promise.resolve(scenario === "external append" ? [...branch, { ...assistant, id: "external" }] : branch) },
    });
    try {
      await expect(service.continueResponse(ref, "answer")).rejects.toThrow(/session changed|latest assistant|current session activity/i);
      expect(fake.calls.sendCustomMessage).toEqual([]);
    } finally { await service.dispose(); }
  });
});
