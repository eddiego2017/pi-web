import { constants } from "node:fs";
import { open, realpath, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { pipeline, Readable, Transform } from "node:stream";
import type { FileContentMediaType, PiWebPathAccessConfig } from "../../shared/apiTypes.js";
import { classifyWorkspaceFile, MAX_AUDIO_PREVIEW_BYTES, MAX_AUDIO_PREVIEW_LABEL, MAX_INLINE_PREVIEW_BYTES, MAX_INLINE_PREVIEW_LABEL, workspaceAudioPreviewMimeType, workspaceFileName } from "../../shared/workspaceFiles.js";
import { parseSingleByteRange } from "../httpByteRange.js";
import { resolveWorkspacePathAccessTarget } from "./pathAccessPolicy.js";

export interface WorkspaceFilePreview {
  path: string;
  filename: string;
  mediaType?: FileContentMediaType;
  /** Response byte count, including the representation length for HEAD. */
  size: number;
  modifiedAt: string;
  acceptRanges?: "bytes";
  statusCode?: 206 | 416;
  contentRange?: string;
  /**
   * Bytes taken from the descriptor that was validated: an exact snapshot for
   * document/image previews, a size-bound stream for audio/downloads, or an
   * empty buffer for HEAD and unsatisfiable ranges.
   */
  body: Buffer | Readable;
}

export interface ReadWorkspaceFilePreviewOptions {
  download?: boolean;
  head?: boolean;
  /** Single byte ranges apply only to inline audio, never downloads. */
  range?: string;
  /** One-request image preview, including paths outside configured roots. Never grants download access. */
  explicitlyRequestedImage?: boolean;
}

export async function readWorkspaceFilePreview(
  rootPath: string,
  path: string | undefined,
  pathAccess?: PiWebPathAccessConfig,
  options: ReadWorkspaceFilePreviewOptions = {},
): Promise<WorkspaceFilePreview> {
  if (path === undefined || path === "") throw new Error("path query parameter is required");
  const explicitImage = options.explicitlyRequestedImage === true;
  if (explicitImage && options.download === true) throw new Error("Explicit image previews cannot be downloaded");
  const { target, displayPath } = explicitImage
    ? await resolveExplicitImageTarget(rootPath, path)
    : await resolveWorkspacePathAccessTarget(rootPath, path, pathAccess);
  if (explicitImage && classifyWorkspaceFile(displayPath)?.mediaType !== "image") {
    throw new Error("Explicit image preview requires an image file");
  }
  // Reject devices/directories before opening, and use nonblocking mode so a
  // regular file replaced by a FIFO cannot hang before descriptor validation.
  if (!(await stat(target)).isFile()) throw new Error("Path is not a file");

  // Serve only from this descriptor. Path resolution is a snapshot: a rename,
  // symlink swap, or resize after validation must not be able to change which
  // bytes this response carries, how many of them it carries, or whether they
  // are still inside the workspace or an allowed root.
  const handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK);
  let streamOwnsHandle = false;
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new Error("Path is not a file");
    const metadata = { path: displayPath, filename: workspaceFileName(displayPath), modifiedAt: stats.mtime.toISOString() };

    // Download mode serves any file as an opaque octet-stream attachment. No
    // size cap: the response is streamed, and the browser writes it straight to
    // disk. The stream still cannot exceed the validated size.
    if (options.download === true) {
      if (stats.size === 0 || options.head === true) return { ...metadata, size: stats.size, body: Buffer.alloc(0) };
      streamOwnsHandle = true;
      return { ...metadata, size: stats.size, body: validatedFileStream(handle, stats.size) };
    }

    if (workspaceAudioPreviewMimeType(displayPath) !== undefined) {
      if (stats.size > MAX_AUDIO_PREVIEW_BYTES) throw new Error(`Audio is too large to preview (limit ${MAX_AUDIO_PREVIEW_LABEL})`);
      const { range, unsatisfiable } = parseSingleByteRange(options.range, stats.size);
      const audio = { ...metadata, acceptRanges: "bytes" as const };
      if (unsatisfiable) {
        return { ...audio, statusCode: 416, contentRange: `bytes */${String(stats.size)}`, size: 0, body: Buffer.alloc(0) };
      }
      const start = range?.start ?? 0;
      const size = range === undefined ? stats.size : range.end - range.start + 1;
      const response = {
        ...audio,
        ...(range === undefined ? {} : { statusCode: 206 as const, contentRange: `bytes ${String(range.start)}-${String(range.end)}/${String(stats.size)}` }),
        size,
      };
      if (size === 0 || options.head === true) return { ...response, body: Buffer.alloc(0) };
      streamOwnsHandle = true;
      return { ...response, body: validatedFileStream(handle, size, start) };
    }

    const classification = classifyWorkspaceFile(displayPath);
    if (classification === undefined || !("previewMimeType" in classification)) throw new Error("Inline preview is not supported for this file type");
    if (stats.size > MAX_INLINE_PREVIEW_BYTES) throw new Error(`File is too large to preview (limit ${MAX_INLINE_PREVIEW_LABEL})`);
    if (options.head === true) return { ...metadata, mediaType: classification.mediaType, size: stats.size, body: Buffer.alloc(0) };
    const body = await readValidatedSnapshot(handle, stats.size);
    return { ...metadata, mediaType: classification.mediaType, size: body.byteLength, body };
  } finally {
    if (!streamOwnsHandle) await handle.close();
  }
}

async function resolveExplicitImageTarget(rootPath: string, path: string): Promise<{ target: string; displayPath: string }> {
  const workspaceRoot = await realpath(rootPath);
  if (!(await stat(workspaceRoot)).isDirectory()) throw new Error("Workspace path must be a directory");
  const expanded = path === "~" ? homedir() : path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : path;
  const target = await realpath(resolve(workspaceRoot, expanded));
  // Classify and serve using the canonical filename, not a symlink's extension.
  return { target, displayPath: target };
}

/**
 * Read exactly the validated number of bytes. Growth after validation is
 * ignored, and a file that shrank fails the request before any header is sent
 * instead of desynchronizing the advertised length.
 */
async function readValidatedSnapshot(handle: FileHandle, size: number): Promise<Buffer> {
  if (size === 0) return Buffer.alloc(0);
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
    if (bytesRead === 0) throw new Error("File changed while it was being read");
    offset += bytesRead;
  }
  return buffer;
}

/**
 * Stream the validated byte range from the open descriptor. Extra bytes written
 * after validation are never sent, and a short read fails the response instead
 * of silently truncating an advertised `Content-Length`.
 */
function validatedFileStream(handle: FileHandle, size: number, start = 0): Readable {
  const source = handle.createReadStream({ start, end: start + size - 1, autoClose: true });
  let streamed = 0;
  const exactLength = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      streamed += chunk.byteLength;
      done(null, chunk);
    },
    flush(done) {
      done(streamed === size ? null : new Error("File changed while it was being read"));
    },
  });
  // The callback keeps a teardown failure from becoming an unhandled error; the
  // returned stream still emits it, which fails the in-flight response.
  return pipeline(source, exactLength, () => { /* surfaced on the returned stream */ });
}
