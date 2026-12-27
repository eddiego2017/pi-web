import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { SessionManager } from "../../piSdk.js";
import { parentSessionContextSection } from "./parentSessionContext.js";

const line = (id: string) => `<pi_web_session_context>\nParent session ID: ${id}\n</pi_web_session_context>`;

async function sourceSession(addendum?: string) {
  const directory = await mkdtemp(join(tmpdir(), "pi-web-parent-context-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const source = SessionManager.create(directory, directory);
  source.appendMessage({ role: "system", content: "Prompt", ...(addendum === undefined ? {} : { sections: { addendum } }), timestamp: 1 });
  source.appendMessage({ role: "user", content: "Question", timestamp: 2 });
  source.appendMessage({
    role: "assistant", content: [{ type: "text", text: "Answer" }], api: "anthropic-messages", provider: "test", model: "test",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: 3,
  });
  const file = source.getSessionFile();
  const leaf = source.getLeafId();
  if (file === undefined || leaf === null) throw new Error("Expected a saved source session");
  // The copy must be created in a later millisecond than the copied entries.
  await new Promise((resolve) => setTimeout(resolve, 5));
  return { directory, file, leaf, id: source.getSessionId() };
}

describe("parentSessionContextSection", () => {
  it("names the parent of a spawned session, also after it has its own history", async () => {
    const source = await sourceSession();
    const child = SessionManager.create(source.directory, source.directory, { parentSession: source.file });
    expect(await parentSessionContextSection(child)).toBe(line(source.id));
    child.appendMessage({ role: "user", content: "Child task", timestamp: 4 });
    expect(await parentSessionContextSection(child)).toBe(line(source.id));
  });

  it.each([
    { label: "adds nothing to a fork of an ordinary session", addendum: undefined, expected: undefined },
    { label: "keeps the parent already named in a fork's copied prompt", addendum: `<addendum>\n${line("original-parent")}\n</addendum>`, expected: line("original-parent") },
  ])("$label, including after reopening", async ({ addendum, expected }) => {
    const source = await sourceSession(addendum);
    const fork = SessionManager.open(source.file, source.directory);
    const file = fork.createBranchedSession(source.leaf);
    if (file === undefined) throw new Error("Expected a saved fork");
    expect(fork.getHeader()?.parentSession).toBe(source.file);
    expect(await parentSessionContextSection(fork)).toBe(expected);
    fork.appendMessage({ role: "user", content: "Side question", timestamp: 4 });
    expect(await parentSessionContextSection(SessionManager.open(file, source.directory))).toBe(expected);
  });
});
