import type { ImageContent, JsonObject, JsonValue, TextContent } from "@earendil-works/pi-ai";
import { resizeImage, type ExtensionAPI, type InlineExtension, type MessageEndEventResult } from "../../piSdk.js";
import { imageMediaReferenceMarkdown, parseImageMediaReferences, type ImageMediaReference } from "../../shared/mediaReferences.js";
import { sharedHydratedImageCache, type HydratedImageCache } from "./hydratedImageCache.js";
import { sharedHydratedImageCoordinator, type HydratedImageCoordinator } from "./hydratedImageCoordinator.js";
import type { ProviderImageMediaStore, StoredImage } from "./mediaStore.js";

export interface MediaReferenceExtensionOptions {
  mediaStore: ProviderImageMediaStore;
  now?: () => Date;
  hydratedImageCache?: HydratedImageCache | undefined;
  hydratedImageCoordinator?: HydratedImageCoordinator | undefined;
}

export async function externalizeInlineImage(
  image: ImageContent,
  mediaStore: ProviderImageMediaStore,
  options: { originalName?: string | undefined; createdAt?: Date | undefined; signal?: AbortSignal | undefined } = {},
): Promise<{ reference: ImageMediaReference; stored: StoredImage }> {
  const stored = await mediaStore.putImage({
    bytes: Buffer.from(image.data, "base64"),
    mimeType: image.mimeType,
    ...(options.originalName === undefined ? {} : { originalName: options.originalName }),
    ...(options.createdAt === undefined ? {} : { createdAt: options.createdAt }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  return { reference: storedImageReference(stored), stored };
}

export function createMediaReferenceExtension(options: MediaReferenceExtensionOptions): InlineExtension {
  return {
    name: "pi-web-media-references",
    factory: (pi) => { registerMediaReferenceExtension(pi, options); },
  };
}

function registerMediaReferenceExtension(pi: ExtensionAPI, options: MediaReferenceExtensionOptions): void {
  const now = options.now ?? (() => new Date());
  const hydratedImageCache = options.hydratedImageCache ?? sharedHydratedImageCache;
  const hydratedImageCoordinator = options.hydratedImageCoordinator ?? sharedHydratedImageCoordinator;

  pi.on("tool_result", async (event, ctx) => {
    if (!hasImageContent(event.content)) return;
    const externalized = await externalizeContent(event.content, options.mediaStore, now(), ctx.signal, originalNameFromToolEvent(event));
    return {
      content: externalized.content,
      details: mergeMediaDetails(event.details, externalized.stored),
      ...(externalized.failures.length === 0 ? {} : { isError: true }),
    };
  });

  // Last line of defense before AgentSession persists the finalized message.
  // If an earlier hook misses an image, fail closed: externalize it here rather
  // than allowing ImageContent.data into the session JSONL.
  pi.on("message_end", async (event, ctx): Promise<MessageEndEventResult | undefined> => {
    const message = event.message;
    if ((message.role !== "user" && message.role !== "toolResult" && message.role !== "custom") || !hasImageContent(message.content)) return;
    const externalized = await externalizeContent(message.content, options.mediaStore, now(), ctx.signal);
    if (message.role === "toolResult") {
      return { message: { ...message, content: externalized.content, details: mergeMediaDetails(message.details, externalized.stored) } };
    }
    return { message: { ...message, content: externalized.content } };
  });

  pi.on("context", async (event, ctx) => {
    const contents = event.messages.map((message) => {
      if (message.role !== "user" && message.role !== "toolResult" && message.role !== "custom") return undefined;
      return typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
    });
    // Resolve across all messages at once: the real fan-out is one image per
    // reference, not one per message, and duplicate references share a result.
    const resolved = await resolveReferencedImages(contents, options.mediaStore, hydratedImageCache, hydratedImageCoordinator, ctx.signal);
    const messages = event.messages.map((message, index) => {
      if (message.role !== "user" && message.role !== "toolResult" && message.role !== "custom") return message;
      const content = contents[index];
      if (content === undefined) return message;
      const hydrated = hydrateContent(content, resolved);
      return hydrated === content ? message : replaceMessageContent(message, hydrated);
    });
    return { messages };
  });
}

async function externalizeContent<T>(
  content: string | readonly T[],
  mediaStore: ProviderImageMediaStore,
  createdAt: Date,
  signal?: AbortSignal,
  originalName?: string,
): Promise<{ content: (T | TextContent)[]; stored: StoredImage[]; failures: string[] }> {
  const values: readonly (T | TextContent)[] = typeof content === "string" ? [{ type: "text", text: content }] : content;
  const result: (T | TextContent)[] = [];
  const stored: StoredImage[] = [];
  const failures: string[] = [];
  for (const value of values) {
    if (!isImageContent(value)) {
      result.push(value);
      continue;
    }
    try {
      const externalized = await externalizeInlineImage(value, mediaStore, { createdAt, signal, originalName });
      stored.push(externalized.stored);
      result.push({ type: "text", text: imageMediaReferenceMarkdown(externalized.reference) });
    } catch (error) {
      const failure = errorMessage(error);
      failures.push(failure);
      result.push({ type: "text", text: `[PI WEB image was not persisted: ${failure}]` });
    }
  }
  return { content: coalesceTextContent(result), stored, failures };
}

type ResolvedImages = ReadonlyMap<string, ImageContent | Error>;

function hydrationCacheKey(reference: ImageMediaReference): string {
  // Content-addressed bytes plus the metadata the reference asserts about them,
  // so a hit implies the same validation an uncached fetch would have performed.
  return `${reference.ref}\u0000${reference.mimeType}\u0000${String(reference.size)}`;
}

async function resolveReferencedImages(
  contents: readonly (readonly unknown[] | undefined)[],
  mediaStore: ProviderImageMediaStore,
  cache: HydratedImageCache,
  coordinator: HydratedImageCoordinator,
  signal?: AbortSignal,
): Promise<ResolvedImages> {
  const requests = new Map<string, ImageMediaReference>();
  for (const content of contents) {
    if (content === undefined) continue;
    for (const part of content) {
      if (!isTextContent(part)) continue;
      for (const reference of parseImageMediaReferences(part.text)) requests.set(hydrationCacheKey(reference), reference);
    }
  }
  const resolved = new Map<string, ImageContent | Error>();
  const queue = [...requests];
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (let entry = queue[cursor++]; entry !== undefined; entry = queue[cursor++]) {
      const [key, reference] = entry;
      try {
        resolved.set(key, await hydratedImage(reference, mediaStore, cache, coordinator, signal));
      } catch (error) {
        resolved.set(key, error instanceof Error ? error : new Error(errorMessage(error)));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(DEFAULT_CONTEXT_HYDRATION_WORKERS, queue.length) }, worker));
  return resolved;
}

function hydrateContent(
  content: readonly unknown[],
  resolved: ResolvedImages,
): readonly unknown[] {
  if (!content.some((part) => isTextContent(part) && parseImageMediaReferences(part.text).length > 0)) return content;
  const hydrated: unknown[] = [];
  for (const part of content) {
    if (!isTextContent(part)) {
      hydrated.push(part);
      continue;
    }
    const references = parseImageMediaReferences(part.text);
    if (references.length === 0) {
      hydrated.push(part);
      continue;
    }
    let cursor = 0;
    for (const reference of references) {
      const before = part.text.slice(cursor, reference.start);
      if (before !== "") hydrated.push({ type: "text", text: before });
      const image = resolved.get(hydrationCacheKey(reference));
      if (image !== undefined && !(image instanceof Error)) hydrated.push(image);
      else {
        const error = image ?? new Error("image was not resolved");
        hydrated.push({ type: "text", text: `${part.text.slice(reference.start, reference.end)}\n[PI WEB could not load this image: ${errorMessage(error)}]` });
      }
      cursor = reference.end;
    }
    const after = part.text.slice(cursor);
    if (after !== "") hydrated.push({ type: "text", text: after });
  }
  return hydrated;
}

const DEFAULT_CONTEXT_HYDRATION_WORKERS = 4;

async function hydratedImage(
  reference: ImageMediaReference,
  mediaStore: ProviderImageMediaStore,
  cache: HydratedImageCache,
  coordinator: HydratedImageCoordinator,
  signal?: AbortSignal,
): Promise<ImageContent> {
  const key = hydrationCacheKey(reference);
  const cached = cache.get(key);
  if (cached !== undefined) return { type: "image", data: cached.data, mimeType: cached.mimeType };
  const hydrated = await coordinator.run(key, async (hydrationSignal) => {
    // A queued operation may find that another completed hydration populated the
    // cache before this key entered the coordinator.
    const queuedCached = cache.get(key);
    if (queuedCached !== undefined) return queuedCached;
    const fetched = await mediaStore.fetchImage(reference.ref, { signal: hydrationSignal });
    if (fetched.mimeType !== reference.mimeType) throw new Error(`image MIME type changed (${reference.mimeType} → ${fetched.mimeType})`);
    if (fetched.bytes.byteLength !== reference.size) throw new Error(`image size changed (${String(reference.size)} → ${String(fetched.bytes.byteLength)} bytes)`);
    const resized = await resizeImage(fetched.bytes, fetched.mimeType);
    if (resized === null) throw new Error("image could not be resized within provider limits");
    const value = { data: resized.data, mimeType: resized.mimeType };
    cache.set(key, value);
    return value;
  }, signal);
  return { type: "image", data: hydrated.data, mimeType: hydrated.mimeType };
}

function replaceMessageContent<T extends { content: unknown }>(message: T, content: readonly unknown[]): T {
  // Content hydration preserves the concrete AgentMessage variant; the context
  // hook operates on a cloned message and never persists this replacement.
  return { ...message, content };
}

function storedImageReference(image: StoredImage): ImageMediaReference {
  return { ref: image.ref, name: image.name, mimeType: image.mimeType, size: image.size };
}

// Merging only JSON media metadata preserves the finalized message's JSON contract;
// tool_result hooks may still carry arbitrary, not-yet-persisted details.
function mergeMediaDetails(details: JsonValue | undefined, images: StoredImage[]): JsonObject;
function mergeMediaDetails(details: unknown, images: StoredImage[]): Record<string, unknown>;
function mergeMediaDetails(details: unknown, images: StoredImage[]): Record<string, unknown> {
  const base = isRecord(details) ? details : {};
  const existing: unknown[] = Array.isArray(base["media"]) ? base["media"] : [];
  const existingRefs = new Set(existing.flatMap((item) => isRecord(item) && typeof item["ref"] === "string" ? [item["ref"]] : []));
  return {
    ...base,
    media: [
      ...existing,
      ...images.filter((image) => !existingRefs.has(image.ref)).map((image) => ({
        kind: "image",
        ref: image.ref,
        name: image.name,
        mimeType: image.mimeType,
        size: image.size,
        sha256: image.sha256,
      })),
    ],
  };
}

function originalNameFromToolEvent(event: { toolName: string; input: Record<string, unknown> }): string | undefined {
  if (event.toolName !== "read") return undefined;
  const path = event.input["path"];
  return typeof path === "string" ? path.split(/[\\/]/u).pop() : undefined;
}

function coalesceTextContent<T>(content: (T | TextContent)[]): (T | TextContent)[] {
  const result: (T | TextContent)[] = [];
  for (const part of content) {
    const previous = result.at(-1);
    if (isTextContent(previous) && isTextContent(part) && Object.keys(previous).length === 2 && Object.keys(part).length === 2) {
      result[result.length - 1] = { type: "text", text: `${previous.text}${previous.text === "" || part.text === "" ? "" : "\n"}${part.text}` };
    } else result.push(part);
  }
  return result;
}

function hasImageContent(content: unknown): boolean {
  return Array.isArray(content) && content.some(isImageContent);
}

function isImageContent(value: unknown): value is ImageContent {
  return isRecord(value) && value["type"] === "image" && typeof value["data"] === "string" && typeof value["mimeType"] === "string";
}

function isTextContent(value: unknown): value is TextContent {
  return isRecord(value) && value["type"] === "text" && typeof value["text"] === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
