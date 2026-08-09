import { readFile, stat } from "node:fs/promises";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { CHAT_MEDIA_TOOL_NAME, MAX_CHAT_MEDIA_ITEMS_PER_CALL, mediaPreviewTypeForPath, type ChatMediaItem, type ChatMediaToolDetails } from "../../shared/chatMedia.js";
import type { MediaStore } from "../media/mediaStore.js";
import { MAX_AUDIO_PREVIEW_BYTES, MAX_AUDIO_PREVIEW_LABEL, MAX_IMAGE_PREVIEW_BYTES, MAX_IMAGE_PREVIEW_LABEL } from "../../shared/workspaceFiles.js";
import { resolveInsideWorkspace } from "../workspaces/pathSafety.js";

const SendMediaParams = Type.Object({
  paths: Type.Array(
    Type.String({ description: "Workspace-relative path of an image or audio file to show in the chat" }),
    { minItems: 1, maxItems: MAX_CHAT_MEDIA_ITEMS_PER_CALL },
  ),
});

const MEDIA_LIMITS = {
  image: { maxBytes: MAX_IMAGE_PREVIEW_BYTES, label: MAX_IMAGE_PREVIEW_LABEL },
  audio: { maxBytes: MAX_AUDIO_PREVIEW_BYTES, label: MAX_AUDIO_PREVIEW_LABEL },
} as const;

/**
 * Custom tool that lets the LLM surface workspace image/audio files as media
 * bubbles in the pi-web chat. With the production media store, image/audio
 * bytes are persisted in the local CAS and only opaque references are stored
 * in the transcript. The optional no-store path remains for isolated tests and
 * older embedding call sites.
 */
export function createSendMediaToolDefinition(cwd: string, mediaStore?: MediaStore) {
  return defineTool<typeof SendMediaParams, ChatMediaToolDetails>({
    name: CHAT_MEDIA_TOOL_NAME,
    label: "Send media",
    description: "Show image or audio files from the workspace to the user as media bubbles in the chat. Images render inline; audio renders as a playable bubble. Files must exist inside the workspace.",
    promptSnippet: `${CHAT_MEDIA_TOOL_NAME}: show workspace image/audio files to the user as chat media bubbles`,
    promptGuidelines: [
      `When the user should see an image or hear an audio file (generated or existing in the workspace), call ${CHAT_MEDIA_TOOL_NAME} with the file paths instead of only mentioning the paths in text.`,
    ],
    parameters: SendMediaParams,
    async execute(_toolCallId, params) {
      // Failures throw: the agent loop turns the thrown message into an error
      // tool result the model sees, so the agent can adapt (fix a path, convert
      // an unsupported format) rather than fail silently.
      const media: ChatMediaItem[] = [];
      for (const path of params.paths) {
        media.push(await resolveMediaItem(cwd, path, mediaStore));
      }
      const summary = media.map((item) => `${item.kind}: ${item.path ?? item.name ?? item.ref ?? "media"}`).join(", ");
      return {
        content: [{ type: "text", text: `Sent ${String(media.length)} media file(s) to the chat (${summary}).` }],
        details: { media },
      };
    },
  });
}

async function resolveMediaItem(cwd: string, path: string, mediaStore?: MediaStore): Promise<ChatMediaItem> {
  const { target, relativePath } = await resolveInsideWorkspaceAllowingAbsolute(cwd, path);
  const media = mediaPreviewTypeForPath(relativePath);
  if (media === undefined) throw new Error(`Unsupported media type: ${path} (supported: images and audio files)`);
  const s = await stat(target);
  if (!s.isFile()) throw new Error(`Not a file: ${path}`);
  const limit = MEDIA_LIMITS[media.kind];
  if (s.size > limit.maxBytes) throw new Error(`File is too large to send (${media.kind} limit ${limit.label}): ${path}`);
  if (mediaStore !== undefined) {
    try {
      const stored = await mediaStore.putMedia({ kind: media.kind, bytes: await readFile(target), mimeType: media.mimeType, originalName: relativePath.split("/").pop() });
      return { ref: stored.ref, name: stored.name, kind: stored.kind, mimeType: stored.mimeType, size: stored.size };
    } catch (error) {
      throw new Error(`Unable to persist ${media.kind} media: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  return { path: relativePath, kind: media.kind, mimeType: media.mimeType, size: s.size };
}

/**
 * Agents frequently produce absolute paths for files they just wrote. Accept
 * them when they point inside the workspace by rebasing onto the root;
 * `resolveInsideWorkspace` still enforces containment (including symlink
 * escapes) on the resulting relative path.
 */
async function resolveInsideWorkspaceAllowingAbsolute(cwd: string, path: string): Promise<{ target: string; relativePath: string }> {
  const relative = path.startsWith("/") && path.startsWith(`${cwd.replace(/\/$/, "")}/`)
    ? path.slice(cwd.replace(/\/$/, "").length + 1)
    : path;
  return resolveInsideWorkspace(cwd, relative);
}
