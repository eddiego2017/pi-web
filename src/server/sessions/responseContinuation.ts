import type { ExtensionAPI } from "../../piSdk.js";
import { isRecord } from "./sessionFileFormat.js";

const customType = "pi-web.continue";
const instruction = "Continue your previous response from where it stopped. Do not repeat the answer or add an introduction.";

function responseText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part: unknown) => isRecord(part) && part["type"] === "text" && typeof part["text"] === "string" ? [part["text"]] : []).join("");
}

export function continuationRequest(branch: readonly unknown[], entryId: string) {
  let message: unknown;
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (!isRecord(entry)) continue;
    if (entry["type"] === "custom_message" || entry["type"] === "compaction" || entry["type"] === "branch_summary") break;
    if (entry["type"] !== "message") continue;
    if (entry["id"] === entryId) message = entry["message"];
    break;
  }
  if (!isRecord(message) || message["role"] !== "assistant" || !responseText(message["content"]).trim()) {
    throw new Error("Only the latest assistant response with text can be continued. Refresh the conversation and try again.");
  }
  return { customType, content: instruction, display: false, details: { assistantEntryId: entryId } };
}

// Providers omit interrupted assistant messages. Recover only their text at
// request time, so later edits never leave a second, stale copy in history.
export function continuationContext(pi: ExtensionAPI): void {
  pi.on("context", ({ messages }) => {
    if (!messages.some((message) => message.role === "custom" && message.customType === customType)) return;
    return { messages: messages.map((message, index) => {
      if (message.role !== "custom" || message.customType !== customType) return message;
      const previous = messages[index - 1];
      if (previous?.role !== "assistant" || (previous.stopReason !== "aborted" && previous.stopReason !== "error")) return message;
      const partial = responseText(previous.content);
      return { ...message, content: `Your interrupted response so far:\n\n${partial}\n\n${instruction}` };
    }) };
  });
}
