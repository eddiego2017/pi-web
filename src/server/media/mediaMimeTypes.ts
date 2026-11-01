import type { ChatMediaKind } from "../../shared/chatMedia.js";

const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/x-icon",
  "image/jpeg",
  "image/png",
  "image/svg+xml",
  "image/webp",
]);

const SUPPORTED_AUDIO_MIME_TYPES = new Set([
  "audio/aac",
  "audio/flac",
  "audio/mp4",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
]);

export function mediaKindForMimeType(mimeType: string): ChatMediaKind | undefined {
  if (SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)) return "image";
  if (SUPPORTED_AUDIO_MIME_TYPES.has(mimeType)) return "audio";
  return undefined;
}
