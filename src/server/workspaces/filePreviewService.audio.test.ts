import { execFileSync } from "node:child_process";
import { appendFile, mkdir, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_AUDIO_PREVIEW_BYTES } from "../../shared/workspaceFiles.js";
import { readWorkspaceFilePreview } from "./filePreviewService.js";
import { cleanupTempWorkspaces, createTempWorkspace } from "./fileContentService.testSupport.js";

afterEach(cleanupTempWorkspaces);

async function audioText(body: Buffer | Readable): Promise<string> {
  if (Buffer.isBuffer(body)) return body.toString("utf8");
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Expected binary audio chunks");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

describe("workspace audio preview descriptor safety", () => {
  it("applies the 50 MB cap to the representation, not just the requested range", async () => {
    const root = await createTempWorkspace();
    const target = join(root, "clip.mp3");
    await writeFile(target, "");
    await truncate(target, MAX_AUDIO_PREVIEW_BYTES);
    const preview = await readWorkspaceFilePreview(root, "clip.mp3", undefined, { range: "bytes=0-1" });
    expect(preview).toMatchObject({ size: 2, statusCode: 206, contentRange: `bytes 0-1/${String(MAX_AUDIO_PREVIEW_BYTES)}` });
    expect(await audioText(preview.body)).toBe("\0\0");

    await truncate(target, MAX_AUDIO_PREVIEW_BYTES + 1);
    await expect(readWorkspaceFilePreview(root, "clip.mp3", undefined, { range: "bytes=0-1" })).rejects.toThrow("Audio is too large to preview (limit 50 MB)");
    await expect(readWorkspaceFilePreview(root, "clip.mp3", undefined, { head: true })).rejects.toThrow("too large");
    const download = await readWorkspaceFilePreview(root, "clip.mp3", undefined, { download: true, head: true, range: "bytes=0-1" });
    expect(download.size).toBe(MAX_AUDIO_PREVIEW_BYTES + 1);
    expect(download.statusCode).toBeUndefined();
    expect(download.acceptRanges).toBeUndefined();
    expect(await audioText(download.body)).toBe("");
  });

  it("does not extend image consent or outside-path access to audio", async () => {
    const root = await createTempWorkspace();
    const external = await createTempWorkspace();
    const target = join(external, "outside.mp3");
    await writeFile(target, "SECRET");
    await symlink(target, join(root, "linked.mp3"));
    await mkdir(join(root, "directory.mp3"));

    await expect(readWorkspaceFilePreview(root, "../outside.mp3")).rejects.toThrow("Path traversal");
    await expect(readWorkspaceFilePreview(root, target)).rejects.toThrow("Absolute paths are not allowed");
    await expect(readWorkspaceFilePreview(root, "linked.mp3")).rejects.toThrow("Path escapes workspace");
    await expect(readWorkspaceFilePreview(root, target, undefined, { explicitlyRequestedImage: true })).rejects.toThrow("requires an image");
    await expect(readWorkspaceFilePreview(root, "directory.mp3")).rejects.toThrow("not a file");
    await expect(readWorkspaceFilePreview(root, "missing.mp3")).rejects.toThrow("does not exist");
    await expect(readWorkspaceFilePreview(root, target, { allowedPaths: [""] })).rejects.toThrow();
    const allowed = await readWorkspaceFilePreview(root, target, { allowedPaths: [external] });
    expect(await audioText(allowed.body)).toBe("SECRET");
  });

  it.skipIf(process.platform === "win32")("rejects audio FIFOs before opening", async () => {
    const root = await createTempWorkspace();
    execFileSync("mkfifo", [join(root, "pipe.mp3")]);
    await expect(readWorkspaceFilePreview(root, "pipe.mp3")).rejects.toThrow("not a file");
  });

  it("streams a range from the validated descriptor even after the path becomes an outside symlink", async () => {
    const root = await createTempWorkspace();
    const external = await createTempWorkspace();
    await writeFile(join(root, "clip.mp3"), "0123456789");
    await writeFile(join(external, "secret.mp3"), "OUTSIDE-SECRET");
    const preview = await readWorkspaceFilePreview(root, "clip.mp3", undefined, { range: "bytes=2-5" });
    await unlink(join(root, "clip.mp3"));
    await symlink(join(external, "secret.mp3"), join(root, "clip.mp3"));
    expect(await audioText(preview.body)).toBe("2345");
    expect(preview.size).toBe(4);
  });

  it("never includes growth beyond the validated representation", async () => {
    const root = await createTempWorkspace();
    await writeFile(join(root, "clip.mp3"), "0123456789");
    const preview = await readWorkspaceFilePreview(root, "clip.mp3");
    await appendFile(join(root, "clip.mp3"), "SECRET");
    expect(await audioText(preview.body)).toBe("0123456789");
    expect(preview.size).toBe(10);
  });

  it("fails a short range stream rather than silently under-running Content-Length", async () => {
    const root = await createTempWorkspace();
    await writeFile(join(root, "clip.mp3"), Buffer.alloc(1024 * 1024));
    const preview = await readWorkspaceFilePreview(root, "clip.mp3", undefined, { range: "bytes=1024-" });
    await truncate(join(root, "clip.mp3"), 1024);
    await expect(audioText(preview.body)).rejects.toThrow("File changed while it was being read");
  });

  it("returns only metadata for HEAD and no stream for unsatisfiable or empty previews", async () => {
    const root = await createTempWorkspace();
    await writeFile(join(root, "clip.mp3"), "0123456789");
    await writeFile(join(root, "empty.mp3"), "");
    const head = await readWorkspaceFilePreview(root, "clip.mp3", undefined, { head: true, range: "bytes=2-5" });
    expect(head).toMatchObject({ size: 4, statusCode: 206, contentRange: "bytes 2-5/10", body: Buffer.alloc(0) });
    const unsatisfiable = await readWorkspaceFilePreview(root, "empty.mp3", undefined, { range: "bytes=0-" });
    expect(unsatisfiable).toMatchObject({ size: 0, statusCode: 416, contentRange: "bytes */0", body: Buffer.alloc(0) });
    const empty = await readWorkspaceFilePreview(root, "empty.mp3");
    expect(empty).toMatchObject({ size: 0, body: Buffer.alloc(0) });
    expect(empty.statusCode).toBeUndefined();
  });
});
