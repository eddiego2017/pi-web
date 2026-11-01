import { mkdir, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_AUDIO_PREVIEW_BYTES } from "../shared/workspaceFiles.js";
import type { Project, WorkspaceProviderResolution } from "./types.js";
import { appTestContext, registerAppTestHooks } from "./app.testSupport.js";
import { workspaceFilePreviewErrorResponsePolicy, workspaceFilePreviewResponsePolicy } from "./workspaces/filePreviewResponsePolicy.js";

registerAppTestHooks();

async function previewPath(): Promise<string> {
  const added = await appTestContext.app.inject({ method: "POST", url: "/api/projects", payload: { name: "Audio", path: appTestContext.projectDir, create: true } });
  const project = added.json<Project>();
  const listed = await appTestContext.app.inject({ method: "GET", url: `/api/projects/${project.id}/workspaces` });
  const workspace = listed.json<WorkspaceProviderResolution>().workspaces[0];
  if (workspace === undefined) throw new Error("Expected workspace");
  return `/projects/${project.id}/workspaces/${workspace.id}/file/preview`;
}

describe("buildApp workspace audio compatibility", () => {
  it("serves full, single-range, and HEAD audio requests through both local aliases", async () => {
    const path = await previewPath();
    await writeFile(join(appTestContext.projectDir, "clip.mp3"), "0123456789");
    const policy = workspaceFilePreviewResponsePolicy("clip.mp3");
    const cases = [
      { range: undefined, status: 200, body: "0123456789", contentRange: undefined },
      { range: "bytes=2-5", status: 206, body: "2345", contentRange: "bytes 2-5/10" },
      { range: "bytes=6-", status: 206, body: "6789", contentRange: "bytes 6-9/10" },
      { range: "bytes=-3", status: 206, body: "789", contentRange: "bytes 7-9/10" },
      { range: "bytes=8-99", status: 206, body: "89", contentRange: "bytes 8-9/10" },
      { range: "bytes=0-1,4-5", status: 200, body: "0123456789", contentRange: undefined },
      { range: "not-a-range", status: 200, body: "0123456789", contentRange: undefined },
    ];
    for (const prefix of ["/api", "/api/machines/local"]) {
      for (const fixture of cases) {
        for (const method of ["GET", "HEAD"] as const) {
          const response = await appTestContext.app.inject({ method, url: `${prefix}${path}?path=clip.mp3`, ...(fixture.range === undefined ? {} : { headers: { range: fixture.range } }) });
          expect(response.statusCode).toBe(fixture.status);
          expect(response.body).toBe(method === "HEAD" ? "" : fixture.body);
          expect(response.headers["content-length"]).toBe(String(fixture.body.length));
          expect(response.headers["accept-ranges"]).toBe("bytes");
          expect(response.headers["content-range"]).toBe(fixture.contentRange);
          expect(response.headers["content-type"]).toBe(policy.contentType);
          expect(response.headers["content-security-policy"]).toBe(policy.contentSecurityPolicy);
          expect(response.headers["content-disposition"]).toBe(policy.contentDisposition);
          expect(response.headers["x-content-type-options"]).toBe("nosniff");
          expect(response.headers["last-modified"]).toBeDefined();
        }
      }
    }
  });

  it("returns hardened 416 responses for unsatisfiable ranges, including empty audio", async () => {
    const path = await previewPath();
    await writeFile(join(appTestContext.projectDir, "clip.mp3"), "0123456789");
    await writeFile(join(appTestContext.projectDir, "empty.mp3"), "");
    const policy = workspaceFilePreviewErrorResponsePolicy();
    for (const prefix of ["/api", "/api/machines/local"]) {
      for (const method of ["GET", "HEAD"] as const) {
        for (const fixture of [{ name: "clip.mp3", range: "bytes=99-", total: 10 }, { name: "empty.mp3", range: "bytes=-1", total: 0 }]) {
          const response = await appTestContext.app.inject({ method, url: `${prefix}${path}?path=${fixture.name}`, headers: { range: fixture.range } });
          expect(response.statusCode).toBe(416);
          expect(response.headers["content-range"]).toBe(`bytes */${String(fixture.total)}`);
          expect(response.headers["content-length"]).toBe("0");
          expect(response.headers["content-security-policy"]).toBe(policy.contentSecurityPolicy);
          expect(response.headers["x-content-type-options"]).toBe("nosniff");
          expect(response.body).toBe("");
        }
      }
      const empty = await appTestContext.app.inject({ url: `${prefix}${path}?path=empty.mp3` });
      expect(empty.statusCode).toBe(200);
      expect(empty.headers["content-length"]).toBe("0");
      expect(empty.body).toBe("");
    }
  });

  it("leaves downloads and non-audio previews outside the audio Range contract", async () => {
    const path = await previewPath();
    await writeFile(join(appTestContext.projectDir, "clip.mp3"), "0123456789");
    await writeFile(join(appTestContext.projectDir, "diagram.svg"), "<svg></svg>");
    for (const fixture of [{ filename: "clip.mp3", query: "&download=1", body: "0123456789", download: true }, { filename: "diagram.svg", query: "", body: "<svg></svg>", download: false }]) {
      const policy = workspaceFilePreviewResponsePolicy(fixture.filename, { download: fixture.download });
      for (const method of ["GET", "HEAD"] as const) {
        const response = await appTestContext.app.inject({ method, url: `/api${path}?path=${fixture.filename}${fixture.query}`, headers: { range: "bytes=2-5" } });
        expect(response.statusCode).toBe(200);
        expect(response.body).toBe(method === "HEAD" ? "" : fixture.body);
        expect(response.headers["content-length"]).toBe(String(fixture.body.length));
        expect(response.headers["content-range"]).toBeUndefined();
        expect(response.headers["accept-ranges"]).toBeUndefined();
        expect(response.headers["content-type"]).toBe(policy.contentType);
        expect(response.headers["content-disposition"]).toBe(policy.contentDisposition);
        expect(response.headers["content-security-policy"]).toBe(policy.contentSecurityPolicy);
      }
    }
  });

  it("keeps exact GET and HEAD preview framing when the browser accepts compression", async () => {
    const path = await previewPath();
    const bytes = Buffer.from(`<svg>${"x".repeat(4096)}</svg>`);
    await writeFile(join(appTestContext.projectDir, "diagram.svg"), bytes);
    for (const prefix of ["/api", "/api/machines/local"]) {
      for (const method of ["GET", "HEAD"] as const) {
        const response = await appTestContext.app.inject({ method, url: `${prefix}${path}?path=diagram.svg`, headers: { "accept-encoding": "gzip" } });
        expect(response.statusCode).toBe(200);
        expect(response.headers["content-encoding"]).toBeUndefined();
        expect(response.headers["content-length"]).toBe(String(bytes.byteLength));
        expect(response.rawPayload).toEqual(method === "HEAD" ? Buffer.alloc(0) : bytes);
      }
    }
  });

  it("rejects oversized audio, invalid path config, and attempts to reuse image consent", async () => {
    const path = await previewPath();
    await writeFile(join(appTestContext.projectDir, "huge.mp3"), "");
    await truncate(join(appTestContext.projectDir, "huge.mp3"), MAX_AUDIO_PREVIEW_BYTES + 1);
    const outside = join(appTestContext.tempDir, "outside.mp3");
    await writeFile(outside, "SECRET");
    for (const method of ["GET", "HEAD"] as const) {
      const oversized = await appTestContext.app.inject({ method, url: `/api${path}?path=huge.mp3`, headers: { range: "bytes=0-1" } });
      expect(oversized.statusCode).toBe(400);
      if (method === "GET") expect(oversized.json<{ error: string }>().error).toContain("50 MB");
    }
    for (const query of [`path=${encodeURIComponent(outside)}`, `path=${encodeURIComponent(outside)}&showImage=1`]) {
      const response = await appTestContext.app.inject({ url: `/api${path}?${query}`, headers: { range: "bytes=0-1" } });
      expect(response.statusCode).toBe(400);
      expect(response.headers["content-security-policy"]).toBe(workspaceFilePreviewErrorResponsePolicy().contentSecurityPolicy);
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
    }
    await mkdir(join(appTestContext.projectDir, ".pi-web"), { recursive: true });
    await writeFile(join(appTestContext.projectDir, ".pi-web", "config.json"), JSON.stringify({ version: 1, pathAccess: { allowedPaths: [""] } }));
    await writeFile(join(appTestContext.projectDir, "clip.mp3"), "0123456789");
    const invalidConfig = await appTestContext.app.inject({ url: `/api${path}?path=clip.mp3` });
    expect(invalidConfig.statusCode).toBe(400);
    expect(invalidConfig.headers["content-security-policy"]).toBe(workspaceFilePreviewErrorResponsePolicy().contentSecurityPolicy);
  });
});
