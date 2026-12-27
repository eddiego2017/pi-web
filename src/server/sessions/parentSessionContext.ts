import type { SessionManager } from "../../piSdk.js";
import { readSessionHeaderSummary } from "./sessionFileHeader.js";

const PARENT_LINE = /<pi_web_session_context>\nParent session ID: ([^\n]+)\n<\/pi_web_session_context>/;

/**
 * The system prompt section naming a session's parent.
 *
 * A fork copies its source's history, so its prompt must stay identical to the
 * source's or the provider cannot reuse the cached conversation. It keeps the
 * parent named in the copied history, if any, instead of naming its source.
 */
export async function parentSessionContextSection(manager: Pick<SessionManager, "getHeader" | "getBranch" | "getEntries">): Promise<string | undefined> {
  const header = manager.getHeader();
  if (header?.parentSession === undefined) return undefined;
  // Only copied entries can predate the session itself.
  const isFork = manager.getEntries().some((entry) => entry.timestamp < header.timestamp);
  const parentId = isFork ? parentIdInPrompt(manager) : (await readSessionHeaderSummary(header.parentSession))?.id;
  return parentId === undefined ? undefined : `<pi_web_session_context>\nParent session ID: ${parentId}\n</pi_web_session_context>`;
}

function parentIdInPrompt(manager: Pick<SessionManager, "getBranch">): string | undefined {
  let parentId: string | undefined;
  for (const entry of manager.getBranch()) {
    if (entry.type !== "message" || entry.message.role !== "system") continue;
    const addendum = entry.message.sections?.["addendum"];
    if (addendum !== undefined) parentId = addendum === null ? undefined : PARENT_LINE.exec(addendum)?.[1];
  }
  return parentId;
}
