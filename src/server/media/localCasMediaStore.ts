import { createHash, randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, open, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ChatMediaKind } from "../../shared/chatMedia.js";
import { mediaRefFromSha256, sha256FromMediaRef } from "../../shared/mediaReferences.js";
import { mediaKindForMimeType } from "./mediaMimeTypes.js";
import type { FetchedMedia, MediaStore, StoredImage, StoredMedia, StoreImageInput, StoreMediaInput } from "./mediaStore.js";

export const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_AUDIO_BYTES = 50 * 1024 * 1024;

const PROVIDER_IMAGE_MIME_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export interface LocalCasMediaStoreOptions {
  dataDir: string;
  maxImageBytes?: number;
  maxAudioBytes?: number;
}

export interface ResolvedMedia {
  path: string;
  sha256: string;
  kind: ChatMediaKind;
  mimeType: string;
  size: number;
}

export class MediaNotFoundError extends Error {
  constructor(options?: ErrorOptions) {
    super("Media blob not found", options);
    this.name = "MediaNotFoundError";
  }
}

export class MediaStoreCorruptionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MediaStoreCorruptionError";
  }
}

export class LocalCasMediaStore implements MediaStore {
  private readonly dataDir: string;
  private readonly mediaDir: string;
  private readonly blobSetsDir: string;
  private readonly blobsDir: string;
  private readonly maxBytes: Readonly<Record<ChatMediaKind, number>>;
  private readonly digestLocks = new Map<string, Promise<void>>();

  constructor(options: LocalCasMediaStoreOptions) {
    this.dataDir = options.dataDir;
    this.mediaDir = join(this.dataDir, "media");
    this.blobSetsDir = join(this.mediaDir, "blobs");
    this.blobsDir = join(this.blobSetsDir, "sha256");
    this.maxBytes = {
      image: positiveLimit(options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES, "maxImageBytes"),
      audio: positiveLimit(options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES, "maxAudioBytes"),
    };
  }

  async putMedia(input: StoreMediaInput): Promise<StoredMedia> {
    assertSupportedMediaType(input.kind, input.mimeType);
    const limit = this.maxBytes[input.kind];
    if (input.bytes.byteLength > limit) throw new Error(`${mediaKindLabel(input.kind)} exceeds the local media limit (${String(limit)} bytes)`);
    input.signal?.throwIfAborted();
    const sha256 = sha256For(input.bytes);
    await this.withDigestLock(sha256, async () => {
      await this.writeBlob(sha256, input.kind, input.mimeType, input.bytes, input.signal);
      await rm(this.orphanMarkerPath(sha256), { force: true });
    });
    return {
      ref: mediaRefFromSha256(sha256),
      name: safeMediaName(input.originalName, input.kind, input.mimeType),
      kind: input.kind,
      mimeType: input.mimeType,
      size: input.bytes.byteLength,
      sha256,
    };
  }

  async fetchMedia(ref: string, options: { signal?: AbortSignal | undefined } = {}): Promise<FetchedMedia> {
    options.signal?.throwIfAborted();
    const inspected = await this.inspectMedia(ref);
    options.signal?.throwIfAborted();
    return { bytes: inspected.bytes, kind: inspected.media.kind, mimeType: inspected.media.mimeType };
  }

  async resolveMedia(ref: string): Promise<ResolvedMedia> {
    const inspected = await this.inspectMedia(ref);
    return inspected.media;
  }

  async putImage(input: StoreImageInput): Promise<StoredImage> {
    if (!PROVIDER_IMAGE_MIME_TYPES.has(input.mimeType)) throw new Error(`Unsupported image media type: ${input.mimeType}`);
    const stored = await this.putMedia({ ...input, kind: "image" });
    return storedImageFromMedia(stored);
  }

  async fetchImage(ref: string, options: { signal?: AbortSignal | undefined } = {}): Promise<{ bytes: Buffer; mimeType: string }> {
    const fetched = await this.fetchMedia(ref, options);
    if (fetched.kind !== "image" || !PROVIDER_IMAGE_MIME_TYPES.has(fetched.mimeType)) {
      throw new MediaStoreCorruptionError(`Stored provider image has an unsupported content type: ${fetched.mimeType || "unknown"}`);
    }
    return { bytes: fetched.bytes, mimeType: fetched.mimeType };
  }

  async resolveImage(ref: string): Promise<Omit<ResolvedMedia, "kind">> {
    const media = await this.resolveMedia(ref);
    if (media.kind !== "image" || !PROVIDER_IMAGE_MIME_TYPES.has(media.mimeType)) {
      throw new MediaStoreCorruptionError(`Stored provider image has an unsupported content type: ${media.mimeType || "unknown"}`);
    }
    return resolvedImageFromMedia(media);
  }

  async withDigestLock<T>(sha256: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.digestLocks.get(sha256) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.digestLocks.set(sha256, current);
    await previous;
    try {
      return await operation();
    } finally {
      release?.();
      if (this.digestLocks.get(sha256) === current) this.digestLocks.delete(sha256);
    }
  }

  private async inspectMedia(ref: string): Promise<{ media: ResolvedMedia; bytes: Buffer }> {
    const sha256 = digestFromRef(ref);
    const path = this.blobPath(sha256);
    const mimePath = this.mimePath(sha256);
    const [blobFile, mimeFile] = await Promise.all([lstatIfPresent(path), lstatIfPresent(mimePath)]);
    if (blobFile === undefined && mimeFile === undefined) throw new MediaNotFoundError();
    if (blobFile === undefined || mimeFile === undefined) throw new MediaStoreCorruptionError("Stored media is incomplete");
    if (!blobFile.isFile() || !mimeFile.isFile()) throw new MediaStoreCorruptionError("Stored media contains a non-file entry");

    if (mimeFile.size > 256) throw new MediaStoreCorruptionError("Stored media metadata exceeds its size limit");
    let mimeType: string;
    try {
      mimeType = (await readFile(mimePath, "utf8")).trim();
    } catch (error) {
      throw new MediaStoreCorruptionError("Stored media metadata could not be read", { cause: error });
    }
    const kind = mediaKindForMimeType(mimeType);
    if (kind === undefined) throw new MediaStoreCorruptionError(`Stored media has an unsupported content type: ${mimeType || "unknown"}`);
    if (blobFile.size > this.maxBytes[kind]) throw new MediaStoreCorruptionError("Stored media exceeds the configured media limit");
    let bytes: Buffer;
    try {
      bytes = await readFile(path);
    } catch (error) {
      throw new MediaStoreCorruptionError("Stored media could not be read", { cause: error });
    }
    if (bytes.byteLength !== blobFile.size) throw new MediaStoreCorruptionError("Stored media changed during integrity verification");
    if (bytes.byteLength > this.maxBytes[kind]) throw new MediaStoreCorruptionError("Stored media exceeds the configured media limit");
    if (sha256For(bytes) !== sha256) throw new MediaStoreCorruptionError("Stored media failed integrity verification");
    return { media: { path, sha256, kind, mimeType, size: bytes.byteLength }, bytes };
  }

  private async writeBlob(sha256: string, kind: ChatMediaKind, mimeType: string, bytes: Buffer, signal?: AbortSignal): Promise<void> {
    const dir = this.blobDir(sha256);
    const path = this.blobPath(sha256);
    const mimePath = this.mimePath(sha256);
    await this.ensureBlobDirectory(dir);
    if (await pathExists(path)) {
      await assertExistingBlob(path, sha256, bytes.byteLength);
    } else {
      signal?.throwIfAborted();
      try {
        await writeExclusiveFile(path, bytes);
      } catch (error) {
        if (!isNodeError(error, "EEXIST")) throw error;
      }
      await assertExistingBlob(path, sha256, bytes.byteLength);
    }
    await writeMetadataFile(mimePath, `${mimeType}\n`, kind);
  }

  private async ensureBlobDirectory(dir: string): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    for (const managedDir of [this.mediaDir, this.blobSetsDir, this.blobsDir, dir]) {
      await ensurePrivateDirectory(managedDir);
    }
  }

  private blobDir(sha256: string): string {
    return join(this.blobsDir, sha256.slice(0, 2));
  }

  private blobPath(sha256: string): string {
    return join(this.blobDir(sha256), sha256);
  }

  private mimePath(sha256: string): string {
    return `${this.blobPath(sha256)}.mime`;
  }

  private orphanMarkerPath(sha256: string): string {
    return `${this.blobPath(sha256)}.orphan.json`;
  }
}

async function assertExistingBlob(path: string, sha256: string, expectedSize: number): Promise<void> {
  let bytes: Buffer;
  try {
    const file = await lstat(path);
    if (!file.isFile()) throw new MediaStoreCorruptionError("Stored media blob is not a file");
    if (file.size !== expectedSize) throw new MediaStoreCorruptionError("Stored media failed integrity verification");
    await chmod(path, 0o600);
    bytes = await readFile(path);
  } catch (error) {
    if (error instanceof MediaStoreCorruptionError) throw error;
    throw new MediaStoreCorruptionError("Stored media blob could not be read", { cause: error });
  }
  if (bytes.byteLength !== expectedSize || sha256For(bytes) !== sha256) {
    throw new MediaStoreCorruptionError("Stored media failed integrity verification");
  }
}

async function writeMetadataFile(path: string, content: string, kind: ChatMediaKind): Promise<void> {
  if (!await pathExists(path)) {
    try {
      await writeExclusiveFile(path, content);
      return;
    } catch (error) {
      if (!isNodeError(error, "EEXIST")) throw error;
    }
  }
  let current: string;
  try {
    const file = await lstat(path);
    if (!file.isFile()) throw new MediaStoreCorruptionError("Stored media metadata is not a file");
    await chmod(path, 0o600);
    current = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof MediaStoreCorruptionError) throw error;
    throw new MediaStoreCorruptionError("Stored media metadata could not be read", { cause: error });
  }
  if (current !== content) throw new MediaStoreCorruptionError(`Stored ${kind} MIME metadata does not match existing blob`);
}

async function writeExclusiveFile(path: string, content: Buffer | string): Promise<void> {
  const tempPath = `${path}.${String(process.pid)}.${randomUUID()}.tmp`;
  try {
    const handle = await open(tempPath, "wx", 0o600);
    try {
      await handle.writeFile(content, typeof content === "string" ? "utf8" : undefined);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(tempPath, path);
  } finally {
    await rm(tempPath, { force: true });
  }
}

async function ensurePrivateDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!isNodeError(error, "EEXIST")) throw error;
  }
  const entry = await lstat(path);
  if (!entry.isDirectory()) throw new MediaStoreCorruptionError("Stored media directory is not a directory");
  await chmod(path, 0o700);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return false;
    throw error;
  }
}

async function lstatIfPresent(path: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return undefined;
    throw new MediaStoreCorruptionError("Stored media could not be inspected", { cause: error });
  }
}

function digestFromRef(ref: string): string {
  try {
    return sha256FromMediaRef(ref);
  } catch (error) {
    throw new MediaNotFoundError({ cause: error });
  }
}

function storedImageFromMedia(media: StoredMedia): StoredImage {
  return { ref: media.ref, name: media.name, mimeType: media.mimeType, size: media.size, sha256: media.sha256 };
}

function resolvedImageFromMedia(media: ResolvedMedia): Omit<ResolvedMedia, "kind"> {
  return { path: media.path, sha256: media.sha256, mimeType: media.mimeType, size: media.size };
}

function positiveLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Local media ${name} must be a positive integer`);
  return value;
}

function sha256For(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function assertSupportedMediaType(kind: ChatMediaKind, mimeType: string): void {
  if (mediaKindForMimeType(mimeType) === kind) return;
  throw new Error(`Unsupported ${kind} media type: ${mimeType}`);
}

function safeMediaName(originalName: string | undefined, kind: ChatMediaKind, mimeType: string): string {
  const leaf = originalName === undefined ? "" : basename(originalName.replace(/\\/gu, "/"));
  const sanitized = leaf.normalize("NFKC").replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/-+/gu, "-").replace(/^\.+|[.-]+$/gu, "");
  return sanitized === "" ? `${kind}.${extensionForMimeType(mimeType)}` : sanitized;
}

function mediaKindLabel(kind: ChatMediaKind): string {
  return kind === "image" ? "Image" : "Audio";
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function extensionForMimeType(mimeType: string): string {
  const extensions: Readonly<Record<string, string | undefined>> = {
    "image/avif": "avif",
    "image/bmp": "bmp",
    "image/gif": "gif",
    "image/x-icon": "ico",
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/svg+xml": "svg",
    "image/webp": "webp",
    "audio/aac": "aac",
    "audio/flac": "flac",
    "audio/mp4": "m4a",
    "audio/mpeg": "mp3",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/webm": "weba",
  };
  return extensions[mimeType] ?? "bin";
}
