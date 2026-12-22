import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import privateInputExtension from "../../../pi-packages/private-input/extensions/index.js";
import { createToolSearchExtension, DefaultResourceLoader, getDocsPath, SessionManager, SettingsManager, type ToolDefinition } from "../../piSdk.js";
import { createPiWebCustomToolDefinitions, PiSessionService } from "./piSessionService.js";
import { CapturingSessionEventHub, createTestModelRuntime, emptyArchiveStore, sessionGateway } from "./piSessionService.testSupport.js";
import { createSendMediaToolDefinition } from "./sendMediaTool.js";
import { SLIM_TOOLS, slimTool, stockFingerprint } from "./slimPrompts.js";

const directories: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "pi-web-slim-prompts-"));
  directories.push(path);
  return path;
}

/** The tools as upstream defines them, before PI WEB shortens their wording. */
async function stockTools(): Promise<ToolDefinition[]> {
  const directory = await temporaryDirectory();
  const unused = () => Promise.reject(new Error("These tools are described, not run"));
  const loader = new DefaultResourceLoader({
    cwd: directory, agentDir: directory, settingsManager: SettingsManager.inMemory({}),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    agentsFilesOverride: () => ({ agentsFiles: [] }),
    extensionFactories: [createToolSearchExtension(), privateInputExtension],
  });
  await loader.reload();
  return [
    ...createPiWebCustomToolDefinitions(directory, true, unused, {
      spawn: unused, stop: unused, resume: unused, archive: unused, list: unused, join: unused, check: unused, read: unused,
    }, true, { send: unused }),
    createSendMediaToolDefinition(directory),
    ...loader.getExtensions().extensions.flatMap(({ tools }) => [...tools.values()].map(({ definition }) => definition)),
  ];
}

/** Split a JSON Schema into its descriptions and everything else. */
function splitDescriptions(schema: unknown): { descriptions: string[]; rest: unknown } {
  const descriptions: string[] = [];
  const rest: unknown = JSON.parse(JSON.stringify(schema), (key, value: unknown) => {
    if (key !== "description" || typeof value !== "string") return value;
    descriptions.push(value);
    return undefined;
  });
  return { descriptions: descriptions.sort(), rest };
}

describe("slim tool wording", () => {
  it("was written for the current stock tools", async () => {
    const tools = await stockTools();
    const current = Object.fromEntries(tools.filter(({ name }) => name in SLIM_TOOLS).map((tool) => [tool.name, stockFingerprint(tool)]));
    const recorded = Object.fromEntries(Object.entries(SLIM_TOOLS).map(([name, { stock }]) => [name, stock]));

    // A difference names a tool that upstream changed. Sessions already use its
    // stock text again; update the entry, then record the fingerprint shown here.
    expect(current).toEqual(recorded);
  });

  it("changes descriptions only", async () => {
    const wording = { description: "", parameters: {}, promptSnippet: "", promptGuidelines: [] };
    for (const tool of await stockTools()) {
      const slim = slimTool(tool);
      const { descriptions, rest } = splitDescriptions(slim.parameters);

      expect(rest, tool.name).toEqual(splitDescriptions(tool.parameters).rest);
      // Every listed path must exist in the schema, or its text never reaches the model.
      expect(descriptions, tool.name).toEqual(Object.values(SLIM_TOOLS[tool.name]?.parameters ?? {}).sort());
      // Functions compare by identity, so this covers `execute` too.
      expect({ ...slim, ...wording }, tool.name).toEqual({ ...tool, ...wording });
    }
  });

  it("keeps the stock tool when upstream changes it", async () => {
    for (const tool of await stockTools()) {
      const changed = { ...tool, description: `${tool.description} Changed upstream.` };
      expect(slimTool(changed)).toBe(changed);
    }
  });
});

describe("prompt sent by a hosted session", () => {
  it.each([{ customPrompt: false }, { customPrompt: true }])("uses the slim text (SYSTEM.md: $customPrompt)", async ({ customPrompt }) => {
    const home = await temporaryDirectory();
    vi.stubEnv("HOME", home);
    const agentDir = join(home, "agent");
    const cwd = join(home, "project");
    const addSkill = async (root: string, name: string, frontmatter = "") => {
      const file = join(root, name, "SKILL.md");
      await mkdir(join(root, name), { recursive: true });
      await writeFile(file, `---\nname: ${name}\ndescription: Use for ${name}\n${frontmatter}---\n`);
      return file;
    };
    await mkdir(cwd);
    await addSkill(join(agentDir, "skills"), "usual");
    await addSkill(join(agentDir, "skills"), "hidden", "disable-model-invocation: true\n");
    const elsewhere = await addSkill(join(home, ".agents", "skills"), "elsewhere");
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["+tool_search"] }));
    if (customPrompt) await writeFile(join(agentDir, "SYSTEM.md"), "Custom instructions");

    const requests: TranscriptContext["messages"][] = [];
    const modelRuntime = await createTestModelRuntime();
    modelRuntime.registerProvider("slim-fixture", {
      api: "anthropic-messages", apiKey: "isolated-test-key", baseUrl: "https://provider.invalid",
      models: [{ id: "slim-model", name: "Slim fixture", reasoning: false, input: ["text"],
        contextWindow: 128_000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple: (model, context) => {
        requests.push(structuredClone(context.messages));
        const message: AssistantMessage = {
          role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [{ type: "text", text: "Done" }],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop", timestamp: Date.now(),
        };
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
        return stream;
      },
    });
    const initialModel = modelRuntime.getModel("slim-fixture", "slim-model");
    if (initialModel === undefined) throw new Error("Missing fixture model");
    const service = new PiSessionService(new CapturingSessionEventHub(), {
      agentDir, modelRuntime, askUserEnabled: true, archiveStore: emptyArchiveStore(), heartbeatIntervalMs: 60_000,
      sessionManager: { ...sessionGateway([]), create: (path) => SessionManager.inMemory(path) },
    });
    try {
      const { id } = await service.start(cwd, { initialModel });
      await service.prompt({ id, cwd }, "Hello");
      await vi.waitFor(() => { expect(requests).toHaveLength(1); });
    } finally {
      await service.dispose();
    }

    const messages = requests[0] ?? [];
    const prompt = getCurrentSystemPrompt(messages);
    const tools = new Map(getCurrentTools(messages).map(({ name, description }) => [name, description]));
    // PI WEB passes ask_user to the SDK; an extension registers tool_search.
    for (const name of ["ask_user", "tool_search"]) expect(tools.get(name)).toBe(SLIM_TOOLS[name]?.description);
    expect(prompt).toContain("- usual: Use for usual");
    expect(prompt).toContain(`- elsewhere (${elsewhere}): Use for elsewhere`);
    expect(prompt).not.toContain("Use for hidden");
    // Only Pi's own skills and docs sections contain these.
    expect(prompt).not.toMatch(/<available_skills>|README\.md/u);
    expect(prompt.includes(getDocsPath())).toBe(!customPrompt);
    expect(prompt.includes("When you have to wait for the user")).toBe(!customPrompt);
  }, 30_000);
});
