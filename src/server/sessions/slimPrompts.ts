/**
 * Shorter wording for the stock text that every model request carries.
 *
 * The stock wording stays where upstream maintains it, so upstream edits merge
 * without conflicts. Each entry records a fingerprint of the stock tool it was
 * written for. When upstream changes that tool, sessions go back to the stock
 * text and slimPrompts.test.ts names the tool. Compare the new stock wording,
 * update the entry, then record the new fingerprint.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { getDocsPath, type InlineExtension, type LoadExtensionsResult, type Skill, type ToolDefinition } from "../../piSdk.js";
import { isRecord } from "./sessionFileFormat.js";

interface SlimTool {
  /** {@link stockFingerprint} of the stock tool this wording replaces. */
  stock: string;
  description: string;
  /** Parameter descriptions to send, keyed by path (`[]` for array items). Others are dropped. */
  parameters?: Record<string, string>;
}

const CHILD_ID = "Direct child id.";
const MODEL = "Exact provider/model-id. Only when asked to choose a model; default: inherit.";
const THINKING_LEVEL = "Only when asked to choose a level; default: inherit.";

export const SLIM_TOOLS: Readonly<Record<string, SlimTool>> = {
  edit: {
    stock: "23d52ce87b36",
    description: "Replace exact text in one file. Put all changes to the file in one call. Each oldText must match exactly once in the original file; edits must not overlap, so merge nearby changes. Keep oldText short.",
  },
  tool_search: {
    stock: "8ed4473fe9b3",
    description: "Find and load tools that are not listed here, such as scheduled tasks and MCP tools. Matches become callable on the next turn.",
    parameters: { limit: "Default 8." },
  },
  request_private_input: {
    stock: "729e78b82768",
    description: "Let the user enter a secret privately into a new file; you never see the value. Use this for any secret. Ends the run: call alone and last. A follow-up reports the outcome; do not read the file to check.",
    parameters: {
      destination: "New file; the parent directory must exist.",
      purpose: "What to enter and why. Never include the secret.",
    },
  },
  request_human_intervention: {
    stock: "c3edd9c66c02",
    description: "Mark this session as waiting for the user to perform an action (not to answer a question or approve). Use it when work cannot continue without that action. Ends the run: put the steps in chat first, then call alone and last.",
    parameters: { reason: "The action, in one short sentence." },
  },
  archive_self: {
    stock: "2174b30a473d",
    description: "Archive this session and its children. Only on an explicit user request to archive it. Children must be idle. Ends the run: call alone and last.",
  },
  send_session_message: {
    stock: "fffb27a9f7f3",
    description: "Send an instruction to any session in this project, including children. Starts an idle session, steers a busy one. Returns no results.",
  },
  spawn_session: {
    stock: "8b32e890ce67",
    description: "Start an independent session whose output you cannot see. Only when a separate session is explicitly requested.",
    parameters: { cwd: "A workspace of this project; default: current.", model: MODEL, thinkingLevel: THINKING_LEVEL },
  },
  spawn_subsession: {
    stock: "9c2a28dca16e",
    description: "Start a tracked child session in this workspace for part of this task; returns immediately. Continue independent work, then call yield_to_subsessions.",
    parameters: { model: MODEL, thinkingLevel: THINKING_LEVEL },
  },
  list_subsessions: {
    stock: "e267c2fb2f48",
    description: "List child statuses. Do not poll.",
  },
  check_subsession: {
    stock: "59378383102e",
    description: "Get a child's status and, once it is idle or errored, its latest output. Marks its notice read. Do not poll.",
    parameters: { sessionId: CHILD_ID },
  },
  read_subsession: {
    stock: "7ceb021e8f17",
    description: "Read the transcript of a child that is not working. Do not poll.",
    parameters: {
      sessionId: CHILD_ID,
      roles: "Default: all.",
      include: "Default: all.",
      search: "Case-insensitive substring of text or tool name.",
      maxChars: "Truncate each value; default: no limit.",
      includeToolArgs: "Include raw tool arguments.",
      before: "Page backward: the previous start index.",
      limit: "Most recent matches; default 50.",
    },
  },
  manage_subsession: {
    stock: "d03b86c0cbac",
    description: "Control a direct child. stop: interrupt its run. resume: continue its conversation (child must not be working). archive: child must be idle.",
    parameters: { sessionId: CHILD_ID, prompt: "resume only: new instructions." },
  },
  yield_to_subsessions: {
    stock: "943ed258707f",
    description: "Wait for children: returns unread idle/error notices, or ends the run until one arrives. A notice does not mean the task is done; read the output with check_subsession. Call alone and last; do not poll.",
  },
  ask_user: {
    stock: "9bc40970bfee",
    description: "Ask the user in a browser form. Use it for any answer, decision or approval you need; group related questions. Show a proposal, draft or plan in context, not in reply text. Ends the run: call alone and last. Answers come as a follow-up and may be missing.",
    parameters: {
      context: "Markdown shown above the questions. Put any proposal, draft or plan to review here, not in reply text.",
      questions: "In reading order.",
      "questions[].id": "Unique answer key.",
      "questions[].question": "One plain-text line.",
      "questions[].detail": "Context shown below.",
      "questions[].options": "Omit for free text; a Custom choice is always added.",
      "questions[].options[].value": "Value returned to you.",
      "questions[].options[].label": "A few words.",
      "questions[].multiple": "Allow several options.",
    },
  },
  pi_web_send_media: {
    stock: "d31e1a43d7d1",
    description: "Show workspace images or audio to the user in chat. Use it instead of only naming the file.",
    parameters: { "paths[]": "Workspace-relative path." },
  },
};

export function stockFingerprint(tool: ToolDefinition): string {
  const text = JSON.stringify([tool.description, tool.promptSnippet, tool.promptGuidelines, tool.parameters]);
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/**
 * Swap in the short wording, leaving the schema and behavior alone. The prompt
 * snippet and guidelines go too, because the short description covers them.
 */
export function slimTool(tool: ToolDefinition): ToolDefinition {
  const slim = SLIM_TOOLS[tool.name];
  if (slim === undefined || slim.stock !== stockFingerprint(tool)) return tool;
  const parameters = structuredClone(tool.parameters);
  replaceDescriptions(parameters, slim.parameters ?? {}, "");
  const slimmed = { ...tool, description: slim.description, parameters };
  delete slimmed.promptSnippet;
  delete slimmed.promptGuidelines;
  return slimmed;
}

function replaceDescriptions(schema: unknown, descriptions: Record<string, string>, path: string): void {
  if (!isRecord(schema)) return;
  const description = descriptions[path];
  if (description === undefined) delete schema["description"];
  else schema["description"] = description;
  if (isRecord(schema["properties"])) {
    for (const [name, child] of Object.entries(schema["properties"])) {
      replaceDescriptions(child, descriptions, path === "" ? name : `${path}.${name}`);
    }
  }
  replaceDescriptions(schema["items"], descriptions, `${path}[]`);
}

/** Apply {@link slimTool} to tools that extensions registered while loading. */
export function slimExtensionTools(base: LoadExtensionsResult): LoadExtensionsResult {
  for (const { tools } of base.extensions) {
    // Pi's registerTool() keeps writing to this map, so update it in place.
    for (const [name, registered] of tools) tools.set(name, { ...registered, definition: slimTool(registered.definition) });
  }
  return base;
}

/** Shorten the parts of Pi's default prompt that repeat tool definitions, list paths, or point to its docs. */
export function createSlimPromptExtension(agentDir: string): InlineExtension {
  return {
    name: "pi-web-slim-prompts",
    factory: (pi) => {
      pi.on("before_agent_start", ({ systemPromptOptions: options }) => {
        const { customPrompt, promptGuidelines, sections, selectedTools } = options;
        // A SYSTEM.md already replaces Pi's tools, rules and docs sections.
        if (customPrompt === undefined || customPrompt === "") {
          sections["tools"] ??= `Each tool is described in its definition.${selectedTools.includes("tool_search") ? " Load others with tool_search." : ""}`;
          sections["docs"] ??= `For questions about pi itself (extensions, skills, SDK, models, settings), first read the relevant file in ${getDocsPath()}/. Examples are in ../examples/.`;
          // Without this, weaker models ask in reply text, which does not mark the session as waiting.
          if (selectedTools.includes("ask_user") && selectedTools.includes("request_human_intervention")) {
            promptGuidelines.push("When you have to wait for the user, do not only say so in your reply. Call ask_user for an answer, choice or approval, or request_human_intervention for an action.");
          }
          // Normally part of the environment facts, which this setup turns off.
          promptGuidelines.push("In chat, a Markdown link to a workspace file, such as `[Report](./reports/report.pdf)`, opens that file. Paths start at the workspace root.");
        }
        const skills = options.skills.filter((skill) => !skill.disableModelInvocation);
        if (skills.length > 0 && (selectedTools.includes("read") || selectedTools.includes("bash"))) {
          sections["skills"] ??= skillsSection(skills, agentDir);
        }
      });
    },
  };
}

function skillsSection(skills: readonly Skill[], agentDir: string): string {
  const usualPath = (name: string) => join(agentDir, "skills", name, "SKILL.md");
  return [
    "When a task matches a skill, read its file first. Paths inside it are relative to its folder.",
    `File: ${usualPath("<name>")} unless shown.`,
    ...skills.map(({ name, description, filePath }) =>
      `- ${name}${filePath === usualPath(name) ? "" : ` (${filePath})`}: ${description.replace(/\s+/gu, " ").trim()}`),
  ].join("\n");
}
