import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalCasMediaStore, MediaNotFoundError, MediaStoreCorruptionError } from "./localCasMediaStore.js";

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "pi-web-local-media-"));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe("LocalCasMediaStore", () => {
  it("stores supported image and audio by SHA-256 with private files", async () => {
    const imageBytes = Buffer.from("image bytes");
    const audioBytes = Buffer.from("audio bytes");
    const store = new LocalCasMediaStore({ dataDir });

    const image = await store.putMedia({ kind: "image", bytes: imageBytes, mimeType: "image/png", originalName: "cards/front.png" });
    const audio = await store.putMedia({ kind: "audio", bytes: audioBytes, mimeType: "audio/mpeg", originalName: "cards/voice.mp3" });

    expect(image).toEqual(storedMedia("image", imageBytes, "image/png", "front.png"));
    expect(audio).toEqual(storedMedia("audio", audioBytes, "audio/mpeg", "voice.mp3"));
    for (const stored of [image, audio]) {
      const path = blobPath(stored.sha256);
      expect(await stat(path).then((file) => file.mode & 0o777)).toBe(0o600);
      expect(await stat(`${path}.mime`).then((file) => file.mode & 0o777)).toBe(0o600);
    }
    for (const path of [
      join(dataDir, "media"),
      join(dataDir, "media", "blobs"),
      join(dataDir, "media", "blobs", "sha256"),
      join(dataDir, "media", "blobs", "sha256", image.sha256.slice(0, 2)),
      join(dataDir, "media", "blobs", "sha256", audio.sha256.slice(0, 2)),
    ]) {
      expect(await stat(path).then((directory) => directory.mode & 0o777)).toBe(0o700);
    }
    expect(await store.fetchMedia(image.ref)).toEqual({ bytes: imageBytes, kind: "image", mimeType: "image/png" });
    expect(await store.fetchMedia(audio.ref)).toEqual({ bytes: audioBytes, kind: "audio", mimeType: "audio/mpeg" });
  });

  it("deduplicates identical bytes and rejects MIME or kind conflicts", async () => {
    const store = new LocalCasMediaStore({ dataDir });
    const first = await store.putMedia({ kind: "audio", bytes: Buffer.from("same"), mimeType: "audio/webm", originalName: "first.weba" });
    const second = await store.putMedia({ kind: "audio", bytes: Buffer.from("same"), mimeType: "audio/webm", originalName: "second.weba" });

    expect(second.ref).toBe(first.ref);
    expect(second.name).toBe("second.weba");
    await expect(store.putMedia({ kind: "audio", bytes: Buffer.from("same"), mimeType: "audio/ogg" })).rejects.toThrow("MIME metadata does not match");
    await expect(store.putMedia({ kind: "image", bytes: Buffer.from("same"), mimeType: "image/png" })).rejects.toThrow("MIME metadata does not match");
  });

  it("deduplicates atomic writes from independent store instances", async () => {
    const stores = Array.from({ length: 8 }, () => new LocalCasMediaStore({ dataDir }));
    const bytes = Buffer.from("concurrent audio");

    const results = await Promise.all(stores.map((store, index) => store.putMedia({
      kind: "audio",
      bytes,
      mimeType: "audio/ogg",
      originalName: `voice-${String(index)}.ogg`,
    })));

    expect(new Set(results.map((stored) => stored.ref))).toHaveProperty("size", 1);
    expect(await stores[0]?.fetchMedia(results[0]?.ref ?? "")).toEqual({ bytes, kind: "audio", mimeType: "audio/ogg" });
  });

  it("enforces independent kind limits and the declared kind MIME allowlist", async () => {
    const store = new LocalCasMediaStore({ dataDir, maxImageBytes: 3, maxAudioBytes: 5 });

    await expect(store.putMedia({ kind: "image", bytes: Buffer.from("four"), mimeType: "image/png" })).rejects.toThrow("Image exceeds");
    await expect(store.putMedia({ kind: "audio", bytes: Buffer.from("sixsix"), mimeType: "audio/mpeg" })).rejects.toThrow("Audio exceeds");
    await expect(store.putMedia({ kind: "audio", bytes: Buffer.from("x"), mimeType: "image/png" })).rejects.toThrow("Unsupported audio media type");
    await expect(store.putMedia({ kind: "image", bytes: Buffer.from("x"), mimeType: "audio/mpeg" })).rejects.toThrow("Unsupported image media type");
    await expect(store.putMedia({ kind: "image", bytes: Buffer.from("svg"), mimeType: "image/svg+xml" })).resolves.toMatchObject({ kind: "image" });
  });

  it("rejects stored blobs against current limits before reading their contents", async () => {
    const stored = await new LocalCasMediaStore({ dataDir }).putMedia({ kind: "audio", bytes: Buffer.from("audio bytes"), mimeType: "audio/mpeg" });
    await expect(new LocalCasMediaStore({ dataDir, maxAudioBytes: 2 }).resolveMedia(stored.ref)).rejects.toThrow("configured media limit");
    await writeFile(`${blobPath(stored.sha256)}.mime`, "x".repeat(257));
    await expect(new LocalCasMediaStore({ dataDir }).resolveMedia(stored.ref)).rejects.toThrow("metadata exceeds its size limit");
  });

  it("keeps provider image adapters restricted while generic chat media accepts the broader image set", async () => {
    const store = new LocalCasMediaStore({ dataDir });
    const providerImage = await store.putImage({ bytes: Buffer.from("PNG"), mimeType: "image/png" });
    const genericImage = await store.putMedia({ kind: "image", bytes: Buffer.from("SVG"), mimeType: "image/svg+xml" });

    expect(await store.fetchImage(providerImage.ref)).toEqual({ bytes: Buffer.from("PNG"), mimeType: "image/png" });
    await expect(store.putImage({ bytes: Buffer.from("SVG2"), mimeType: "image/svg+xml" })).rejects.toThrow("Unsupported image media type");
    await expect(store.fetchImage(genericImage.ref)).rejects.toThrow("provider image has an unsupported content type");
  });

  it("reads Phase 1 MIME metadata and detects missing, partial, symlinked, or corrupt sets", async () => {
    const store = new LocalCasMediaStore({ dataDir });
    const legacyBytes = Buffer.from("legacy image");
    const legacySha = createHash("sha256").update(legacyBytes).digest("hex");
    await mkdir(join(dataDir, "media", "blobs", "sha256", legacySha.slice(0, 2)), { recursive: true });
    await writeFile(blobPath(legacySha), legacyBytes, { mode: 0o600 });
    await writeFile(`${blobPath(legacySha)}.mime`, "image/webp\n", { mode: 0o600 });

    await expect(store.fetchMedia(`sha256:${legacySha}`)).resolves.toEqual({ bytes: legacyBytes, kind: "image", mimeType: "image/webp" });
    await expect(store.fetchMedia("https://example.com/image.png")).rejects.toBeInstanceOf(MediaNotFoundError);
    await expect(store.fetchMedia(`sha256:${"a".repeat(64)}`)).rejects.toBeInstanceOf(MediaNotFoundError);

    const partialSha = "b".repeat(64);
    await mkdir(join(dataDir, "media", "blobs", "sha256", partialSha.slice(0, 2)), { recursive: true });
    await writeFile(blobPath(partialSha), "partial");
    await expect(store.fetchMedia(`sha256:${partialSha}`)).rejects.toBeInstanceOf(MediaStoreCorruptionError);

    const linkedSha = "c".repeat(64);
    await mkdir(join(dataDir, "media", "blobs", "sha256", linkedSha.slice(0, 2)), { recursive: true });
    await symlink(blobPath(legacySha), blobPath(linkedSha));
    await writeFile(`${blobPath(linkedSha)}.mime`, "image/png\n");
    await expect(store.fetchMedia(`sha256:${linkedSha}`)).rejects.toThrow("non-file entry");

    await writeFile(blobPath(legacySha), "changed");
    await expect(store.fetchMedia(`sha256:${legacySha}`)).rejects.toThrow("integrity verification");
  });

  it("uses kind-aware fallback names and clears an orphan marker after a successful put", async () => {
    const store = new LocalCasMediaStore({ dataDir });
    const bytes = Buffer.from("orphaned");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await mkdir(join(dataDir, "media", "blobs", "sha256", sha256.slice(0, 2)), { recursive: true });
    await writeFile(blobPath(sha256), bytes, { mode: 0o600 });
    await writeFile(`${blobPath(sha256)}.mime`, "audio/ogg\n", { mode: 0o600 });
    await writeFile(`${blobPath(sha256)}.orphan.json`, "{}", { mode: 0o600 });

    const stored = await store.putMedia({ kind: "audio", bytes, mimeType: "audio/ogg", originalName: ".." });

    expect(stored.name).toBe("audio.ogg");
    await expect(stat(`${blobPath(sha256)}.orphan.json`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("revalidates existing bytes before deduplicating", async () => {
    const store = new LocalCasMediaStore({ dataDir });
    const stored = await store.putMedia({ kind: "audio", bytes: Buffer.from("same"), mimeType: "audio/mpeg" });
    await chmod(blobPath(stored.sha256), 0o600);
    await writeFile(blobPath(stored.sha256), "tampered");

    await expect(store.putMedia({ kind: "audio", bytes: Buffer.from("same"), mimeType: "audio/mpeg" })).rejects.toThrow("integrity verification");
  });
});

function blobPath(sha256: string): string {
  return join(dataDir, "media", "blobs", "sha256", sha256.slice(0, 2), sha256);
}

function storedMedia(kind: "image" | "audio", bytes: Buffer, mimeType: string, name: string) {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { ref: `sha256:${sha256}`, name, kind, mimeType, size: bytes.length, sha256 };
}
