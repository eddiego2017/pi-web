import type { ChatMediaKind } from "../../shared/chatMedia.js";

const mediaTypes = new Map<string, { kind: ChatMediaKind; extension: string }>([
  ["image/avif", { kind: "image", extension: "avif" }],
  ["image/bmp", { kind: "image", extension: "bmp" }],
  ["image/gif", { kind: "image", extension: "gif" }],
  ["image/x-icon", { kind: "image", extension: "ico" }],
  ["image/jpeg", { kind: "image", extension: "jpg" }],
  ["image/png", { kind: "image", extension: "png" }],
  ["image/svg+xml", { kind: "image", extension: "svg" }],
  ["image/webp", { kind: "image", extension: "webp" }],
  ["audio/aac", { kind: "audio", extension: "aac" }],
  ["audio/flac", { kind: "audio", extension: "flac" }],
  ["audio/mp4", { kind: "audio", extension: "m4a" }],
  ["audio/mpeg", { kind: "audio", extension: "mp3" }],
  ["audio/ogg", { kind: "audio", extension: "ogg" }],
  ["audio/wav", { kind: "audio", extension: "wav" }],
  ["audio/webm", { kind: "audio", extension: "weba" }],
]);

export function mediaKindForMimeType(mimeType: string): ChatMediaKind | undefined {
  return mediaTypes.get(mimeType)?.kind;
}

export function extensionForMimeType(mimeType: string): string {
  return mediaTypes.get(mimeType)?.extension ?? "bin";
}
