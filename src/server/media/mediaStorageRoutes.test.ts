import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaStorageDiagnostics, MediaStorageGcResult } from "../../shared/apiTypes.js";
import { registerMediaStorageRoutes, type MediaStorageLifecycle } from "./mediaStorageRoutes.js";

let app: FastifyInstance;
let lifecycle: MediaStorageLifecycle;
let inspect: ReturnType<typeof vi.fn<MediaStorageLifecycle["inspect"]>>;
let previewGc: ReturnType<typeof vi.fn<MediaStorageLifecycle["previewGc"]>>;
let sweepGc: ReturnType<typeof vi.fn<MediaStorageLifecycle["sweepGc"]>>;
const diagnostics = emptyDiagnostics();
const preview = emptyGcResult({ ...diagnostics, unmarkedOrphanCount: 1 });
const sweep = emptyGcResult(diagnostics, { count: 1, bytes: 12 });

beforeEach(async () => {
  inspect = vi.fn(() => Promise.resolve(diagnostics));
  previewGc = vi.fn(() => Promise.resolve(preview));
  sweepGc = vi.fn(() => Promise.resolve(sweep));
  lifecycle = {
    inspect: () => inspect(),
    previewGc: () => previewGc(),
    sweepGc: () => sweepGc(),
  };
  app = Fastify({ logger: false });
  registerMediaStorageRoutes(app, lifecycle);
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

describe("media storage lifecycle routes", () => {
  it("keeps diagnostics read-only and maps preview and explicit sweep to separate operations", async () => {
    const inspectResponse = await app.inject({ method: "GET", url: "/media/storage" });
    const previewResponse = await app.inject({ method: "POST", url: "/media/gc/preview" });
    const sweepResponse = await app.inject({ method: "POST", url: "/media/gc/sweep" });

    expect(inspectResponse.statusCode).toBe(200);
    expect(inspectResponse.json()).toEqual(diagnostics);
    expect(previewResponse.json()).toEqual(preview);
    expect(sweepResponse.json()).toEqual(sweep);
    expect(inspect).toHaveBeenCalledOnce();
    expect(previewGc).toHaveBeenCalledOnce();
    expect(sweepGc).toHaveBeenCalledOnce();
  });

  it("does not expose implementation errors", async () => {
    inspect.mockRejectedValueOnce(new Error("private path /secret"));

    const response = await app.inject({ method: "GET", url: "/media/storage" });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "Media storage lifecycle unavailable" });
    expect(response.body).not.toContain("/secret");
  });
});

function emptyDiagnostics(): MediaStorageDiagnostics {
  const empty = { count: 0, bytes: 0 };
  return {
    complete: true,
    usage: empty,
    referenced: empty,
    orphan: empty,
    reclaimable: empty,
    invalid: empty,
    unmarkedOrphanCount: 0,
    referenceOccurrences: 0,
    referencedDigestCount: 0,
    sessionFilesScanned: 0,
    sessionFilesFailed: 0,
    errors: [],
    errorCount: 0,
    errorsTruncated: false,
    sweepEligible: true,
  };
}

function emptyGcResult(value: MediaStorageDiagnostics, deleted = { count: 0, bytes: 0 }): MediaStorageGcResult {
  return {
    executed: true,
    diagnostics: value,
    markersCreated: 0,
    markersPreserved: 0,
    markersRemoved: 0,
    deleted,
    skippedCount: 0,
    errors: [],
    errorCount: 0,
    errorsTruncated: false,
  };
}
