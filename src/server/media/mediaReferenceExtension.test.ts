import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resizeImage } from "../../piSdk.js";
import type { ProviderImageMediaStore, StoredImage } from "./mediaStore.js";
import { createHydratedImageCache, type HydratedImageCache } from "./hydratedImageCache.js";
import { createHydratedImageCoordinator, type HydratedImageCoordinator } from "./hydratedImageCoordinator.js";
import { createMediaReferenceResourceLoaderOptions } from "./mediaReferenceExtension.js";

vi.mock("../../piSdk.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../piSdk.js")>();
  return { ...original, resizeImage: vi.fn() };
});

type Handler = (event: Record<string, unknown>, ctx: ExtensionContext) => unknown;

function registeredExtension(
  store: ProviderImageMediaStore,
  hydratedImageCache: HydratedImageCache = createHydratedImageCache(),
  hydratedImageCoordinator: HydratedImageCoordinator = createHydratedImageCoordinator(),
): Map<string, Handler[]> {
  const handlers = new Map<string, Handler[]>();
  const extension = createMediaReferenceResourceLoaderOptions({
    mediaStore: store,
    now: () => new Date("2026-07-16T12:00:00.000Z"),
    hydratedImageCache,
    hydratedImageCoordinator,
  }).extensionFactories[0];
  if (extension === undefined) throw new Error("missing media extension");
  const api = {
    on: (name: string, handler: Handler) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
  };
  const factory = typeof extension === "function" ? extension : extension.factory;
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- minimal registration API stub.
  void factory(api as unknown as ExtensionAPI);
  return handlers;
}

const sha256 = "a".repeat(64);

function referenceMarkdown(digest: string, size = 3): string {
  return `![PI WEB image: photo.png](pi-web-media:sha256:${digest} "image/png ${String(size)}")`;
}

function imageMessage(digest: string, size = 3): { role: string; content: { type: string; text: string }[] } {
  return { role: "toolResult", content: [{ type: "text", text: referenceMarkdown(digest, size) }] };
}

function resizedTo(data: string): Awaited<ReturnType<typeof resizeImage>> {
  return { data, mimeType: "image/png", originalWidth: 1, originalHeight: 1, width: 1, height: 1, wasResized: false };
}

function storedImage(): StoredImage {
  return {
    ref: `sha256:${sha256}`,
    name: "photo.png",
    mimeType: "image/png",
    size: 3,
    sha256,
  };
}

// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- minimal event-hook context stub.
const ctx = { signal: undefined } as ExtensionContext;

function invoke(
  handlers: Map<string, Handler[]>,
  name: string,
  event: Record<string, unknown>,
  context: ExtensionContext = ctx,
): unknown {
  const handler = handlers.get(name)?.[0];
  if (handler === undefined) throw new Error(`missing ${name} handler`);
  return handler(event, context);
}

describe("PI WEB media reference extension", () => {
  it("externalizes read-tool images before persistence", async () => {
    const putImage = vi.fn(() => Promise.resolve(storedImage()));
    const store: ProviderImageMediaStore = { putImage, fetchImage: vi.fn() };
    const handlers = registeredExtension(store);

    const result = await invoke(handlers, "tool_result", {
      toolName: "read",
      input: { path: "cards/photo.png" },
      content: [{ type: "text", text: "Read image file [image/png]" }, { type: "image", data: "QUJD", mimeType: "image/png" }],
      details: undefined,
      isError: false,
    });

    expect(putImage).toHaveBeenCalledWith(expect.objectContaining<Partial<Parameters<ProviderImageMediaStore["putImage"]>[0]>>({ bytes: Buffer.from("ABC"), mimeType: "image/png", originalName: "photo.png" }));
    expect(result).toMatchObject({
      content: [{ type: "text" }],
      details: { media: [{ kind: "image", ref: storedImage().ref, name: "photo.png" }] },
    });
    expect(JSON.stringify(result)).toContain(`pi-web-media:sha256:${sha256}`);
    expect(JSON.stringify(result)).not.toContain("QUJD");
  });

  it("fails closed without retaining base64 when local storage fails", async () => {
    const store: ProviderImageMediaStore = {
      putImage: vi.fn(() => Promise.reject(new Error("disk unavailable"))),
      fetchImage: vi.fn(),
    };
    const handlers = registeredExtension(store);

    const result = await invoke(handlers, "tool_result", {
      toolName: "read",
      input: { path: "photo.png" },
      content: [{ type: "image", data: "QUJD", mimeType: "image/png" }],
      details: undefined,
      isError: false,
    });

    expect(result).toEqual(expect.objectContaining({ isError: true, content: [{ type: "text", text: "[PI WEB image was not persisted: disk unavailable]" }] }));
    expect(JSON.stringify(result)).not.toContain("QUJD");
  });

  it.each([
    { role: "user", timestamp: 1 },
    { role: "custom", timestamp: 2, customType: "media", display: true, details: { source: "extension" } },
    { role: "toolResult", timestamp: 3, toolCallId: "read-1", toolName: "read", isError: false, durationMs: 4,
      details: { source: "tool", media: [{ kind: "audio", ref: `sha256:${"b".repeat(64)}` }] },
      nestedCalls: { calls: [{ id: "read-1/1", name: "read", status: "ok" }], complete: true } },
  ])("externalizes finalized $role images without dropping other fields or content", async (message) => {
    const store: ProviderImageMediaStore = { putImage: vi.fn(() => Promise.resolve(storedImage())), fetchImage: vi.fn() };
    const handlers = registeredExtension(store);
    const text = Object.freeze({ type: "text", text: "caption", textSignature: "provider-metadata" });
    const opaque = Object.freeze({ type: "extension-block", value: { retained: true } });
    const image = Object.freeze({ type: "image", data: "QUJD", mimeType: "image/png" });
    const original = { ...message, content: [text, opaque, image] };
    const result = await invoke(handlers, "message_end", { message: original });

    expect(result).toEqual({ message: {
      ...original,
      content: [text, opaque, { type: "text", text: referenceMarkdown(sha256) }],
      ...(message.role !== "toolResult" ? {} : { details: {
        ...message.details, media: [{ kind: "audio", ref: `sha256:${"b".repeat(64)}` }, { kind: "image", ...storedImage() }],
      } }),
    } });
    expect(JSON.stringify(result)).not.toContain("QUJD");
    expect(original.content).toEqual([text, opaque, image]);
  });

  it.each(["turn_end", "agent_before_settle"])("rejects the entire %s draft batch if externalization unexpectedly throws", async (event) => {
    const putImage = vi.fn<ProviderImageMediaStore["putImage"]>();
    const store: ProviderImageMediaStore = { putImage, fetchImage: vi.fn() };
    const handlers = new Map<string, Handler[]>();
    const extension = createMediaReferenceResourceLoaderOptions({ mediaStore: store, now: () => { throw new Error("clock failed"); } }).extensionFactories[0];
    if (extension === undefined || typeof extension === "function") throw new Error("expected named media extension");
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- minimal registration API stub.
    await extension.factory({ on: (name: string, handler: Handler) => { handlers.set(name, [handler]); } } as unknown as ExtensionAPI);
    const result = await invoke(handlers, event, { entries: [
      { type: "custom", customType: "preserve-only-on-success", data: 1 },
      { type: "custom_message", customType: "image", content: [{ type: "image", data: "QUJD", mimeType: "image/png" }], display: true },
    ], continue: true });

    expect(result).toMatchObject({ continue: false, entries: [{ type: "custom_message", customType: "pi-web-media-error", display: true }] });
    expect(JSON.stringify(result)).not.toContain("QUJD");
    expect(JSON.stringify(result)).not.toContain("preserve-only-on-success");
    expect(putImage).not.toHaveBeenCalled();
  });

  it("hydrates references only in the provider context copy", async () => {
    vi.mocked(resizeImage).mockResolvedValue({
      data: "UkVTSVpFRA==",
      mimeType: "image/png",
      originalWidth: 1,
      originalHeight: 1,
      width: 1,
      height: 1,
      wasResized: false,
    });
    const fetchImage = vi.fn<ProviderImageMediaStore["fetchImage"]>(() => Promise.resolve({ bytes: Buffer.from("img"), mimeType: "image/png" }));
    const store: ProviderImageMediaStore = { putImage: vi.fn(), fetchImage };
    const handlers = registeredExtension(store);
    const persisted = {
      role: "toolResult",
      content: [{ type: "text", text: `Read image\n![PI WEB image: photo.png](pi-web-media:sha256:${sha256} "image/png 3")` }],
    };

    const result = await invoke(handlers, "context", { messages: [persisted] });

    expect(result).toEqual({ messages: [{ role: "toolResult", content: [
      { type: "text", text: "Read image\n" },
      { type: "image", data: "UkVTSVpFRA==", mimeType: "image/png" },
    ] }] });
    expect(persisted.content[0]?.text).toContain("pi-web-media:sha256:");
    expect(fetchImage).toHaveBeenCalledTimes(1);
    expect(fetchImage.mock.calls[0]?.[0]).toBe(`sha256:${sha256}`);
    expect(fetchImage.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("reuses cached resize results instead of refetching on later turns", async () => {
    vi.mocked(resizeImage).mockReset();
    vi.mocked(resizeImage).mockResolvedValue(resizedTo("UkVTSVpFRA=="));
    const fetchImage = vi.fn(() => Promise.resolve({ bytes: Buffer.from("img"), mimeType: "image/png" }));
    const store: ProviderImageMediaStore = { putImage: vi.fn(), fetchImage };
    const cache = createHydratedImageCache();
    const handlers = registeredExtension(store, cache);
    const messages = [imageMessage(sha256), imageMessage(sha256)];

    const first = await invoke(handlers, "context", { messages });
    const second = await invoke(handlers, "context", { messages });

    expect(fetchImage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(resizeImage)).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(second)).toEqual(JSON.stringify(first));
    expect(JSON.stringify(first)).toContain("UkVTSVpFRA==");
  });

  it("shares cached results across separately registered extensions", async () => {
    vi.mocked(resizeImage).mockReset();
    vi.mocked(resizeImage).mockResolvedValue(resizedTo("UkVTSVpFRA=="));
    const cache = createHydratedImageCache();
    const firstFetch = vi.fn(() => Promise.resolve({ bytes: Buffer.from("img"), mimeType: "image/png" }));
    const secondFetch = vi.fn(() => Promise.resolve({ bytes: Buffer.from("img"), mimeType: "image/png" }));

    await invoke(registeredExtension({ putImage: vi.fn(), fetchImage: firstFetch }, cache), "context", { messages: [imageMessage(sha256)] });
    await invoke(registeredExtension({ putImage: vi.fn(), fetchImage: secondFetch }, cache), "context", { messages: [imageMessage(sha256)] });

    expect(firstFetch).toHaveBeenCalledTimes(1);
    expect(secondFetch).not.toHaveBeenCalled();
  });

  it("refetches a reference the cache has evicted", async () => {
    vi.mocked(resizeImage).mockReset();
    vi.mocked(resizeImage).mockImplementation(() => Promise.resolve(resizedTo("R".repeat(500))));
    const fetchImage = vi.fn((ref: string) => Promise.resolve({ bytes: Buffer.from(ref.slice(-3)), mimeType: "image/png" }));
    const store: ProviderImageMediaStore = { putImage: vi.fn(), fetchImage };
    const cache = createHydratedImageCache({ maxBytes: 700 });
    const handlers = registeredExtension(store, cache);
    const other = "b".repeat(64);

    await invoke(handlers, "context", { messages: [imageMessage(sha256)] });
    await invoke(handlers, "context", { messages: [imageMessage(other)] });
    await invoke(handlers, "context", { messages: [imageMessage(sha256)] });

    expect(fetchImage.mock.calls.map(([ref]) => ref)).toEqual([`sha256:${sha256}`, `sha256:${other}`, `sha256:${sha256}`]);
  });

  it("hydrates at most four images concurrently across all messages", async () => {
    vi.mocked(resizeImage).mockReset();
    vi.mocked(resizeImage).mockResolvedValue(resizedTo("UkVTSVpFRA=="));
    let active = 0;
    let peak = 0;
    const release: (() => void)[] = [];
    const fetchImage = vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => { release.push(resolve); });
      active -= 1;
      return { bytes: Buffer.from("img"), mimeType: "image/png" };
    });
    const store: ProviderImageMediaStore = { putImage: vi.fn(), fetchImage };
    const handlers = registeredExtension(store);
    const digests = Array.from({ length: 12 }, (_, index) => `${index.toString(16).padStart(2, "0")}${"c".repeat(62)}`);

    const pending = invoke(handlers, "context", { messages: digests.map((digest) => imageMessage(digest)) });
    for (let drained = 0; drained < digests.length; drained += 1) {
      await vi.waitFor(() => { expect(release.length).toBeGreaterThan(drained); });
      release[drained]?.();
    }
    await pending;

    expect(peak).toBe(4);
    expect(fetchImage).toHaveBeenCalledTimes(12);
  });

  it("limits hydration concurrency across separately registered extensions", async () => {
    vi.mocked(resizeImage).mockReset();
    vi.mocked(resizeImage).mockResolvedValue(resizedTo("UkVTSVpFRA=="));
    let active = 0;
    let peak = 0;
    const release: (() => void)[] = [];
    const fetchImage = vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => { release.push(resolve); });
      active -= 1;
      return { bytes: Buffer.from("img"), mimeType: "image/png" };
    });
    const store: ProviderImageMediaStore = { putImage: vi.fn(), fetchImage };
    const cache = createHydratedImageCache();
    const coordinator = createHydratedImageCoordinator({ concurrency: 4 });
    const digests = Array.from({ length: 12 }, (_, index) => `${index.toString(16).padStart(2, "0")}${"e".repeat(62)}`);
    const first = registeredExtension(store, cache, coordinator);
    const second = registeredExtension(store, cache, coordinator);

    const pending = Promise.all([
      invoke(first, "context", { messages: digests.slice(0, 6).map((digest) => imageMessage(digest)) }),
      invoke(second, "context", { messages: digests.slice(6).map((digest) => imageMessage(digest)) }),
    ]);
    for (let drained = 0; drained < digests.length; drained += 1) {
      await vi.waitFor(() => { expect(release.length).toBeGreaterThan(drained); });
      release[drained]?.();
    }
    await pending;

    expect(peak).toBe(4);
    expect(fetchImage).toHaveBeenCalledTimes(12);
  });

  it("coalesces concurrent cold hydration of the same reference", async () => {
    vi.mocked(resizeImage).mockReset();
    vi.mocked(resizeImage).mockResolvedValue(resizedTo("UkVTSVpFRA=="));
    let releaseFetch: (() => void) | undefined;
    const fetchImage = vi.fn(async () => {
      await new Promise<void>((resolve) => { releaseFetch = resolve; });
      return { bytes: Buffer.from("img"), mimeType: "image/png" };
    });
    const store: ProviderImageMediaStore = { putImage: vi.fn(), fetchImage };
    const cache = createHydratedImageCache();
    const coordinator = createHydratedImageCoordinator();
    const first = registeredExtension(store, cache, coordinator);
    const second = registeredExtension(store, cache, coordinator);

    const pending = Promise.all([
      invoke(first, "context", { messages: [imageMessage(sha256)] }),
      invoke(second, "context", { messages: [imageMessage(sha256)] }),
    ]);
    await vi.waitFor(() => { expect(fetchImage).toHaveBeenCalledTimes(1); });
    releaseFetch?.();
    await pending;

    expect(fetchImage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(resizeImage)).toHaveBeenCalledTimes(1);
  });

  it("does not abort shared hydration while another caller still needs it", async () => {
    vi.mocked(resizeImage).mockReset();
    vi.mocked(resizeImage).mockResolvedValue(resizedTo("UkVTSVpFRA=="));
    let releaseFetch: (() => void) | undefined;
    let hydrationSignal: AbortSignal | undefined;
    const fetchImage = vi.fn(async (_ref: string, options?: { signal?: AbortSignal }) => {
      hydrationSignal = options?.signal;
      await new Promise<void>((resolve) => { releaseFetch = resolve; });
      return { bytes: Buffer.from("img"), mimeType: "image/png" };
    });
    const store: ProviderImageMediaStore = { putImage: vi.fn(), fetchImage };
    const cache = createHydratedImageCache();
    const coordinator = createHydratedImageCoordinator();
    const first = registeredExtension(store, cache, coordinator);
    const second = registeredExtension(store, cache, coordinator);
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();
    const firstContext = { ...ctx, signal: firstAbort.signal };
    const secondContext = { ...ctx, signal: secondAbort.signal };

    const aborted = invoke(first, "context", { messages: [imageMessage(sha256)] }, firstContext);
    const surviving = invoke(second, "context", { messages: [imageMessage(sha256)] }, secondContext);
    await vi.waitFor(() => { expect(fetchImage).toHaveBeenCalledTimes(1); });
    firstAbort.abort(new Error("first caller stopped"));
    await aborted;
    expect(hydrationSignal?.aborted).toBe(false);
    releaseFetch?.();
    const result = await surviving;

    expect(JSON.stringify(result)).toContain("UkVTSVpFRA==");
    expect(fetchImage).toHaveBeenCalledTimes(1);
  });

  it("retries a failed hydration after all concurrent waiters observe it", async () => {
    vi.mocked(resizeImage).mockReset();
    vi.mocked(resizeImage).mockResolvedValue(resizedTo("UkVTSVpFRA=="));
    let attempts = 0;
    const fetchImage = vi.fn(() => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(new Error("temporary read failure"));
      return Promise.resolve({ bytes: Buffer.from("img"), mimeType: "image/png" });
    });
    const store: ProviderImageMediaStore = { putImage: vi.fn(), fetchImage };
    const cache = createHydratedImageCache();
    const coordinator = createHydratedImageCoordinator();
    const first = registeredExtension(store, cache, coordinator);
    const second = registeredExtension(store, cache, coordinator);

    const failed = await Promise.all([
      invoke(first, "context", { messages: [imageMessage(sha256)] }),
      invoke(second, "context", { messages: [imageMessage(sha256)] }),
    ]);
    const retried = await invoke(first, "context", { messages: [imageMessage(sha256)] });

    expect(failed.every((result) => JSON.stringify(result).includes("temporary read failure"))).toBe(true);
    expect(JSON.stringify(retried)).toContain("UkVTSVpFRA==");
    expect(fetchImage).toHaveBeenCalledTimes(2);
    expect(vi.mocked(resizeImage)).toHaveBeenCalledTimes(1);
  });

  it("still degrades a single failed image to text without failing the turn", async () => {
    vi.mocked(resizeImage).mockReset();
    vi.mocked(resizeImage).mockResolvedValue(resizedTo("UkVTSVpFRA=="));
    const broken = "d".repeat(64);
    const fetchImage = vi.fn((ref: string) => ref === `sha256:${broken}`
      ? Promise.reject(new Error("blob missing"))
      : Promise.resolve({ bytes: Buffer.from("img"), mimeType: "image/png" }));
    const store: ProviderImageMediaStore = { putImage: vi.fn(), fetchImage };
    const handlers = registeredExtension(store);

    const result = await invoke(handlers, "context", { messages: [imageMessage(broken), imageMessage(sha256)] });

    expect(result).toEqual({ messages: [
      { role: "toolResult", content: [{ type: "text", text: `${referenceMarkdown(broken)}\n[PI WEB could not load this image: blob missing]` }] },
      { role: "toolResult", content: [{ type: "image", data: "UkVTSVpFRA==", mimeType: "image/png" }] },
    ] });
  });

  it("does not cache a reference whose stored bytes no longer match", async () => {
    vi.mocked(resizeImage).mockReset();
    vi.mocked(resizeImage).mockResolvedValue(resizedTo("UkVTSVpFRA=="));
    const fetchImage = vi.fn(() => Promise.resolve({ bytes: Buffer.from("longer"), mimeType: "image/png" }));
    const store: ProviderImageMediaStore = { putImage: vi.fn(), fetchImage };
    const handlers = registeredExtension(store);

    const result = await invoke(handlers, "context", { messages: [imageMessage(sha256)] });
    await invoke(handlers, "context", { messages: [imageMessage(sha256)] });

    expect(JSON.stringify(result)).toContain("could not load this image: image size changed");
    expect(fetchImage).toHaveBeenCalledTimes(2);
  });
});
