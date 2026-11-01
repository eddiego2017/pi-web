import { randomUUID } from "node:crypto";
import { readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { isRecord } from "./sessionFileFormat.js";

/** Rewrite raw history, not Pi's branch-local model-only context_edit entries. */
export async function rewriteSessionMessageText(path: string, entryId: string, partIndex: number | undefined, text: string, expectedLeafId?: string | null): Promise<void> {
  const original = await readFile(path, "utf8");
  if (expectedLeafId !== undefined) {
    let leaf: string | null = null;
    for (const line of original.split("\n")) {
      if (line.trim() === "") continue;
      const entry: unknown = JSON.parse(line);
      if (isRecord(entry) && entry["type"] !== "session" && typeof entry["id"] === "string") leaf = entry["id"];
    }
    if (leaf !== expectedLeafId) throw new Error("The session file changed before editing. Refresh and try again.");
  }
  const replacement = editedSessionMessageText(original, entryId, partIndex, text);
  const mode = (await stat(path)).mode & 0o777;
  const suffix = randomUUID();
  const temporary = `${path}.pi-web-edit-${suffix}.tmp`;
  // Keep the complete pre-edit tree recoverable, including abandoned branches.
  const backup = `${path}.pi-web-edit-${suffix}.bak`;
  await writeFile(backup, original, { encoding: "utf8", flag: "wx", mode: 0o600 });
  try {
    await writeFile(temporary, replacement, { encoding: "utf8", flag: "wx", mode });
    if (await readFile(path, "utf8") !== original) throw new Error("The session file changed during editing. Refresh and try again.");
    await rename(temporary, path);
  } catch (error: unknown) {
    try { await unlink(temporary); }
    catch (cleanup: unknown) {
      if (!isRecord(cleanup) || cleanup["code"] !== "ENOENT") throw new AggregateError([error, cleanup], "Message edit and temporary-file cleanup failed", { cause: cleanup });
    }
    throw error;
  }
}

export function editedSessionMessageText(original: string, entryId: string, partIndex: number | undefined, text: string): string {
  let matches = 0;
  const lines = original.split("\n").map((line) => {
    if (line.trim() === "") return line;
    const entry: unknown = JSON.parse(line);
    if (!isRecord(entry) || entry["id"] !== entryId) return line;
    matches += 1;
    if (entry["type"] !== "message" || !isRecord(entry["message"])) throw new Error("Entry is not an editable message");
    const message = entry["message"];
    if (message["role"] === "assistant") message["content"] = editAssistantContent(message["content"], partIndex, text);
    else if (message["role"] === "user") {
      if (partIndex !== undefined) throw new Error("User edits replace all text, not an indexed part");
      message["content"] = editUserContent(message["content"], text);
    } else throw new Error("Only user and assistant messages can be edited");
    return JSON.stringify(entry);
  });
  if (matches !== 1) throw new Error("Editable entry must occur exactly once");
  return lines.join("\n");
}

function editUserContent(content: unknown, text: string): unknown {
  if (typeof content === "string") return text;
  if (!Array.isArray(content)) throw new Error("User message has no editable content");
  const next: unknown[] = [];
  let inserted = false;
  for (const part of content) {
    if (isRecord(part) && part["type"] === "text") {
      if (!inserted && text !== "") next.push({ type: "text", text });
      inserted = true;
    } else next.push(part);
  }
  if (!inserted && text !== "") next.unshift({ type: "text", text });
  return next;
}

function editAssistantContent(content: unknown, partIndex: number | undefined, text: string): unknown {
  if (typeof content === "string") {
    if (partIndex !== undefined && partIndex !== 0) throw new Error("Editable part not found");
    return text;
  }
  if (!Array.isArray(content) || partIndex === undefined || !Number.isSafeInteger(partIndex) || partIndex < 0) throw new Error("partIndex must identify an assistant text or thinking part");
  const part: unknown = content[partIndex];
  if (!isRecord(part) || (part["type"] !== "text" && part["type"] !== "thinking")) throw new Error("partIndex must identify an assistant text or thinking part");
  const edited = { ...part };
  if (part["type"] === "thinking") {
    edited["thinking"] = text;
    delete edited["text"];
    delete edited["thinkingSignature"];
    delete edited["redacted"];
  } else {
    edited["text"] = text;
    delete edited["textSignature"];
  }
  const parts: readonly unknown[] = content;
  const next = [...parts];
  next[partIndex] = edited;
  return next;
}
