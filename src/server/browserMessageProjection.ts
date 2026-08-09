import type { MessagePage, SessionUiEvent } from "../shared/apiTypes.js";
import { imageMediaReferenceMarkdown } from "../shared/mediaReferences.js";

/**
 * Remove provider-only thinking data at the browser transport boundary. The
 * runtime message remains unchanged because only affected messages and content
 * blocks are copied.
 */
export function projectBrowserMessage(message: unknown): unknown {
  if (!isRecord(message)) return message;
  const originalContent = message["content"];
  if (!isUnknownArray(originalContent)) return message;

  let imageReferenceUsed = false;
  const content = mapChanged(originalContent, (part) => {
    if (isRecord(part) && part["type"] === "thinking" && Object.hasOwn(part, "thinkingSignature")) {
      const projected = { ...part };
      delete projected["thinkingSignature"];
      return projected;
    }
    // Defense-in-depth for old or foreign runtime messages: browser history
    // must never transport persisted image base64 once a durable media reference
    // is available in tool details.
    if (isRecord(part) && part["type"] === "image" && typeof part["data"] === "string") {
      const reference = imageReferenceUsed ? undefined : firstImageReference(message);
      imageReferenceUsed = reference !== undefined;
      return reference ?? { type: "text", text: "[image omitted from browser transcript]" };
    }
    return part;
  });

  return content === originalContent ? message : { ...message, content };
}

export function projectBrowserMessageResponse(response: MessagePage): MessagePage {
  const messages = mapChanged(response.messages, projectBrowserMessage);
  return messages === response.messages ? response : { ...response, messages };
}

export function projectBrowserSessionEvent(event: SessionUiEvent): SessionUiEvent {
  if (event.type !== "message.end" && event.type !== "message.append") return event;
  if (event.message === undefined || typeof event.message === "string") return event;
  const message = projectBrowserMessage(event.message);
  return message === event.message ? event : { ...event, message };
}

function mapChanged<T>(values: T[], project: (value: T) => T): T[] {
  let projectedValues: T[] | undefined;
  let index = 0;
  for (const value of values) {
    const projected = project(value);
    if (projectedValues === undefined) {
      if (projected === value) {
        index += 1;
        continue;
      }
      projectedValues = values.slice(0, index);
    }
    projectedValues.push(projected);
    index += 1;
  }
  return projectedValues ?? values;
}

function firstImageReference(message: Record<string, unknown>): { type: "text"; text: string } | undefined {
  const details = message["details"];
  if (!isRecord(details) || !Array.isArray(details["media"])) return undefined;
  const mediaItems: unknown[] = details["media"];
  const media = mediaItems.find((item) => isRecord(item) && item["kind"] === "image" && typeof item["ref"] === "string");
  if (!isRecord(media)) return undefined;
  const ref = media["ref"];
  const name = media["name"];
  const mimeType = media["mimeType"];
  const size = media["size"];
  if (typeof ref !== "string" || typeof mimeType !== "string" || typeof size !== "number") return undefined;
  try {
    return { type: "text", text: imageMediaReferenceMarkdown({ ref, name: typeof name === "string" ? name : "image", mimeType, size }) };
  } catch {
    return undefined;
  }
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
