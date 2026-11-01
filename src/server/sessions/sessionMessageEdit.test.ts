import * as fsPromises from "node:fs/promises";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { editedSessionMessageText, rewriteSessionMessageText } from "./sessionMessageEdit.js";
import { SessionManager } from "../../piSdk.js";

// Copy the frozen Node namespace so the atomic-rename failure can be injected.
vi.mock("node:fs/promises", async (importOriginal) => ({ ...(await importOriginal<typeof fsPromises>()) }));
afterEach(() => { vi.restoreAllMocks(); });

const user = { type: "message", id: "user", parentId: null, message: { role: "user", content: [
  { type: "text", text: "old" }, { type: "image", mimeType: "image/png", data: "original" }, { type: "text", text: "tail" },
] } };
const assistant = { type: "message", id: "assistant", parentId: "user", message: { role: "assistant", content: [
  { type: "toolCall", name: "write", id: "call", arguments: { path: "file" } },
  { type: "thinking", thinking: "plan", thinkingSignature: "signed", redacted: true },
  { type: "text", text: "answer", textSignature: "signed" },
] } };
const original = `${JSON.stringify(user)}\n${JSON.stringify(assistant)}\n`;

describe("raw persisted message edits", () => {
  it("uses raw part indexes, strips only edited attestations, and preserves IDs/nontext/other branches", () => {
    const edited = editedSessionMessageText(original, "assistant", 1, "new plan");
    expect(edited).toContain(JSON.stringify(user));
    expect(JSON.parse(edited.split("\n")[1] ?? "")).toEqual({ ...assistant, message: { role: "assistant", content: [
      assistant.message.content[0], { type: "thinking", thinking: "new plan" }, assistant.message.content[2],
    ] } });
    const userEdited = editedSessionMessageText(original, "user", undefined, "new prompt");
    expect(JSON.parse(userEdited.split("\n")[0] ?? "")).toEqual({ ...user, message: { role: "user", content: [
      { type: "text", text: "new prompt" }, user.message.content[1],
    ] } });
    expect(userEdited).toContain(JSON.stringify(assistant));
  });

  it.each([
    ["assistant", 0], ["assistant", -1], ["assistant", 99], ["assistant", undefined], ["user", 0], ["missing", undefined],
  ] as const)("rejects invalid target %s/%s without producing replacement history", (id, index) => {
    expect(() => editedSessionMessageText(original, id, index, "replacement")).toThrow();
  });

  it("keeps durable image-reference text in the saved transcript and canonical SDK context after unchanged save", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-web-reference-edit-"));
    try {
      const reference = `![PI WEB image: image.png](pi-web-media:sha256:${"a".repeat(64)} "image/png 68")`;
      const text = `Caption\n\n${reference}\n\nFollowing text`;
      const manager = SessionManager.create(directory, directory);
      const entryId = manager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
      manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Answer" }], timestamp: 2,
        api: "anthropic-messages", provider: "fixture", model: "fixture", stopReason: "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      });
      const path = manager.getSessionFile();
      if (path === undefined) throw new Error("Missing persisted fixture");
      const before = await readFile(path, "utf8");
      await rewriteSessionMessageText(path, entryId, undefined, text, manager.getLeafId());
      expect(await readFile(path, "utf8")).toBe(before);
      const reopened = SessionManager.open(path, directory);
      expect(reopened.buildSessionContext().messages[0]).toEqual({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("fails closed on malformed history and duplicate entry IDs", () => {
    expect(() => editedSessionMessageText(`${original}not-json\n`, "user", undefined, "new")).toThrow();
    expect(() => editedSessionMessageText(`${original}${JSON.stringify(user)}\n`, "user", undefined, "new")).toThrow();
  });

  it("preserves the original and backup and removes the temporary file when atomic replacement fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-web-message-edit-failure-"));
    const path = join(directory, "session.jsonl");
    try {
      await writeFile(path, original, "utf8");
      vi.spyOn(fsPromises, "rename").mockRejectedValueOnce(new Error("replacement denied"));
      await expect(rewriteSessionMessageText(path, "assistant", 2, "updated", "assistant")).rejects.toThrow("replacement denied");
      expect(await readFile(path, "utf8")).toBe(original);
      const files = await readdir(directory);
      const backup = files.find((file) => file.endsWith(".bak"));
      if (backup === undefined) throw new Error("Expected recovery backup");
      expect(await readFile(join(directory, backup), "utf8")).toBe(original);
      expect(files.some((file) => file.endsWith(".tmp"))).toBe(false);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("keeps a byte-for-byte recovery copy and leaves no temporary transcript after a successful replacement", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-web-message-edit-"));
    const path = join(directory, "session.jsonl");
    try {
      await writeFile(path, original, "utf8");
      await expect(rewriteSessionMessageText(path, "assistant", 2, "updated", "stale")).rejects.toThrow("changed");
      expect(await readFile(path, "utf8")).toBe(original);
      expect(await readdir(directory)).toEqual(["session.jsonl"]);
      await rewriteSessionMessageText(path, "assistant", 2, "updated", "assistant");
      expect(await readFile(path, "utf8")).toBe(editedSessionMessageText(original, "assistant", 2, "updated"));
      const files = await readdir(directory);
      const backup = files.find((file) => file.endsWith(".bak"));
      if (backup === undefined) throw new Error("Expected recoverable original");
      expect(await readFile(join(directory, backup), "utf8")).toBe(original);
      if (process.platform !== "win32") expect((await stat(join(directory, backup))).mode & 0o777).toBe(0o600);
      expect(files.some((file) => file.endsWith(".tmp"))).toBe(false);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
