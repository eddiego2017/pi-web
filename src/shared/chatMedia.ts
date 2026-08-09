/**
 * Chat media bubbles: types shared by the sessiond-side `pi_web_send_media`
 * tool and the web client that renders its tool details as image/audio bubbles.
 */

import { isLocalMediaRef } from "./mediaReferences.js";

export const CHAT_MEDIA_TOOL_NAME = "pi_web_send_media";

export const MAX_CHAT_MEDIA_ITEMS_PER_CALL = 10;

export type ChatMediaKind = "image" | "audio";

export interface ChatMediaItem {
  /** Workspace-relative path for ephemeral media, normalized with forward slashes. */
  path?: string;
  /** Durable PI WEB-managed content-addressed media reference. */
  ref?: string;
  /** Display filename when the reference does not carry a useful leaf name. */
  name?: string;
  kind: ChatMediaKind;
  mimeType: string;
  size: number;
}

export interface ChatMediaToolDetails {
  media: ChatMediaItem[];
}

const IMAGE_PREVIEW_MIME_TYPES: Record<string, string | undefined> = {
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
};

const AUDIO_PREVIEW_MIME_TYPES: Record<string, string | undefined> = {
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".oga": "audio/ogg",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".weba": "audio/webm",
};

function extensionOf(path: string): string {
  const leaf = path.split("/").pop() ?? path;
  const dot = leaf.lastIndexOf(".");
  return dot <= 0 ? "" : leaf.slice(dot).toLowerCase();
}

export function imageMimeTypeForPath(path: string): string | undefined {
  return IMAGE_PREVIEW_MIME_TYPES[extensionOf(path)];
}

export function audioMimeTypeForPath(path: string): string | undefined {
  return AUDIO_PREVIEW_MIME_TYPES[extensionOf(path)];
}

export function mediaPreviewTypeForPath(path: string): { kind: ChatMediaKind; mimeType: string } | undefined {
  const image = imageMimeTypeForPath(path);
  if (image !== undefined) return { kind: "image", mimeType: image };
  const audio = audioMimeTypeForPath(path);
  if (audio !== undefined) return { kind: "audio", mimeType: audio };
  return undefined;
}

/**
 * Extract media items from a `pi_web_send_media` tool result's details.
 * Details cross the sessiond/web boundary and may come from a different
 * version, so parse defensively: malformed entries are skipped.
 */
export function chatMediaFromToolDetails(toolName: string, details: unknown): ChatMediaItem[] | undefined {
  if (toolName !== CHAT_MEDIA_TOOL_NAME) return undefined;
  if (!isRecord(details)) return undefined;
  const media = details["media"];
  if (!Array.isArray(media)) return undefined;
  const items = media.flatMap((entry): ChatMediaItem[] => {
    const item = parseChatMediaItem(entry);
    return item === undefined ? [] : [item];
  });
  return items.length > 0 ? items : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseChatMediaItem(value: unknown): ChatMediaItem | undefined {
  if (!isRecord(value)) return undefined;
  const path = value["path"];
  const ref = value["ref"];
  const name = value["name"];
  const kind = value["kind"];
  const mimeType = value["mimeType"];
  const size = value["size"];
  const validPath = typeof path === "string" && path !== "";
  const validRef = typeof ref === "string" && isLocalMediaRef(ref);
  if (!validPath && !validRef) return undefined;
  if (kind !== "image" && kind !== "audio") return undefined;
  if (typeof mimeType !== "string" || mimeType === "") return undefined;
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return undefined;
  return {
    ...(validPath ? { path } : {}),
    ...(validRef ? { ref } : {}),
    ...(typeof name === "string" && name !== "" ? { name } : {}),
    kind,
    mimeType,
    size,
  };
}
