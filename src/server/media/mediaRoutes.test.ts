import Fastify, { type FastifyInstance } from "fastify";
import fastifyCompress from "@fastify/compress";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalCasMediaStore } from "./localCasMediaStore.js";
import { registerMediaRoutes } from "./mediaRoutes.js";

let app: FastifyInstance;
let dataDir: string;
let store: LocalCasMediaStore;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "pi-web-media-route-"));
  store = new LocalCasMediaStore({ dataDir });
  app = Fastify({ logger: false });
  await app.register(fastifyCompress, { globalCompression: true, threshold: 1 });
  registerMediaRoutes(app, store, "/api/machines/local");
  await app.ready();
});

afterEach(async () => {
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe("media blob routes", () => {
  it("serves generic media with exact immutable private headers and no compression", async () => {
    const stored = await store.putMedia({ kind: "image", bytes: Buffer.from("0123456789"), mimeType: "image/svg+xml" });

    const response = await app.inject({
      method: "GET",
      url: `/api/machines/local/media/blobs/${stored.sha256}`,
      headers: { "accept-encoding": "gzip" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.rawPayload).toEqual(Buffer.from("0123456789"));
    expect(response.headers["content-type"]).toContain("image/svg+xml");
    expect(response.headers["content-length"]).toBe("10");
    expect(response.headers["accept-ranges"]).toBe("bytes");
    expect(response.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    expect(response.headers.etag).toBe(`"sha256-${stored.sha256}"`);
    expect(response.headers["content-security-policy"]).toContain("media-src 'self'");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["content-encoding"]).toBeUndefined();
  });

  it.each([
    ["bounded", "bytes=2-5", "2345", "bytes 2-5/10"],
    ["open-ended", "bytes=6-", "6789", "bytes 6-9/10"],
    ["suffix", "bytes=-4", "6789", "bytes 6-9/10"],
    ["clamped", "bytes=8-99", "89", "bytes 8-9/10"],
  ])("serves a %s single byte range", async (_label, range, expectedBody, expectedContentRange) => {
    const stored = await store.putMedia({ kind: "audio", bytes: Buffer.from("0123456789"), mimeType: "audio/ogg" });

    const response = await app.inject({
      method: "GET",
      url: `/api/machines/local/media/blobs/${stored.sha256}`,
      headers: { range },
    });

    expect(response.statusCode).toBe(206);
    expect(response.body).toBe(expectedBody);
    expect(response.headers["content-range"]).toBe(expectedContentRange);
    expect(response.headers["content-length"]).toBe(String(Buffer.byteLength(expectedBody)));
  });

  it("ignores malformed and multipart ranges", async () => {
    const stored = await store.putMedia({ kind: "audio", bytes: Buffer.from("0123456789"), mimeType: "audio/webm" });

    for (const range of ["items=2-5", "bytes=2-3,6-7"]) {
      const response = await app.inject({
        method: "GET",
        url: `/api/machines/local/media/blobs/${stored.sha256}`,
        headers: { range },
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe("0123456789");
      expect(response.headers["content-range"]).toBeUndefined();
    }
  });

  it("returns 416 with representation headers for an unsatisfiable range", async () => {
    const stored = await store.putMedia({ kind: "audio", bytes: Buffer.from("0123456789"), mimeType: "audio/wav" });

    const response = await app.inject({
      method: "GET",
      url: `/api/machines/local/media/blobs/${stored.sha256}`,
      headers: { range: "bytes=10-" },
    });

    expect(response.statusCode).toBe(416);
    expect(response.body).toBe("");
    expect(response.headers["content-range"]).toBe("bytes */10");
    expect(response.headers["content-length"]).toBe("0");
    expect(response.headers["accept-ranges"]).toBe("bytes");
    expect(response.headers.etag).toBe(`"sha256-${stored.sha256}"`);
  });

  it("serves full and ranged HEAD metadata without a body", async () => {
    const stored = await store.putMedia({ kind: "audio", bytes: Buffer.from("0123456789"), mimeType: "audio/flac" });
    const url = `/api/machines/local/media/blobs/${stored.sha256}`;

    const full = await app.inject({ method: "HEAD", url });
    const ranged = await app.inject({ method: "HEAD", url, headers: { range: "bytes=2-5" } });

    expect(full.statusCode).toBe(200);
    expect(full.body).toBe("");
    expect(full.headers["content-length"]).toBe("10");
    expect(ranged.statusCode).toBe(206);
    expect(ranged.body).toBe("");
    expect(ranged.headers["content-range"]).toBe("bytes 2-5/10");
    expect(ranged.headers["content-length"]).toBe("4");
  });

  it("returns 416 metadata without a body for an unsatisfiable HEAD range", async () => {
    const stored = await store.putMedia({ kind: "audio", bytes: Buffer.from("0123456789"), mimeType: "audio/aac" });

    const response = await app.inject({
      method: "HEAD",
      url: `/api/machines/local/media/blobs/${stored.sha256}`,
      headers: { range: "bytes=10-" },
    });

    expect(response.statusCode).toBe(416);
    expect(response.body).toBe("");
    expect(response.headers["content-range"]).toBe("bytes */10");
    expect(response.headers["content-length"]).toBe("0");
  });

  it("returns a generic 404 for invalid and missing references", async () => {
    const invalid = await app.inject({ method: "GET", url: "/api/machines/local/media/blobs/not-a-hash" });
    const missing = await app.inject({ method: "GET", url: `/api/machines/local/media/blobs/${"a".repeat(64)}` });

    expect(invalid.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    expect(invalid.json()).toEqual({ error: "Media blob not found" });
    expect(missing.json()).toEqual({ error: "Media blob not found" });
  });

  it("reports corruption as 500 instead of hiding it as missing", async () => {
    const bytes = Buffer.from("original");
    const stored = await store.putMedia({ kind: "image", bytes, mimeType: "image/png" });
    await writeFile(join(dataDir, "media", "blobs", "sha256", stored.sha256.slice(0, 2), stored.sha256), "tampered");
    const resolver = { resolveMedia: vi.fn(() => store.resolveMedia(stored.ref)) };
    const isolated = Fastify({ logger: false });
    registerMediaRoutes(isolated, resolver, "/api");
    await isolated.ready();

    try {
      const response = await isolated.inject({ method: "GET", url: `/api/media/blobs/${stored.sha256}` });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ error: "Media blob unavailable" });
    } finally {
      await isolated.close();
    }
  });
});
