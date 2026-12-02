import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rewriteSessionMessageText } from "../sessions/sessionMessageEdit.js";
import type { Project } from "../types.js";
import { LocalCasMediaStore } from "./localCasMediaStore.js";
import { MediaStorageDiagnosticsService } from "./mediaStorageDiagnostics.js";
import type { MediaStorageFileSystem } from "./mediaStorageDiagnostics.js";

let root: string;
let dataDir: string;
let defaultSessions: string;
let envSessions: string;
let projectSessions: string;
let workspaceSessions: string;
let archiveDir: string;
let archiveIndexPath: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-web-media-diagnostics-"));
  dataDir = join(root, "data");
  defaultSessions = join(root, "agent", "sessions");
  envSessions = join(root, "env-sessions");
  projectSessions = join(root, "project-sessions");
  workspaceSessions = join(root, "workspace-sessions");
  archiveDir = join(dataDir, "archived-sessions");
  archiveIndexPath = join(dataDir, "archived-sessions.json");
});

afterEach(async () => {
  await chmod(root, 0o700).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

describe("MediaStorageDiagnosticsService", () => {
  it("finds unique active, cwd-resolved, and archived refs while retaining occurrence counts", async () => {
    const referenced = await writeBlob("referenced", "image/png");
    const shared = await writeBlob("shared", "audio/ogg");
    const orphan = await writeBlob("orphan", "audio/mpeg");
    const archivedOnly = await writeBlob("archived", "image/webp");
    const project: Project = { id: "project", name: "Project", path: "/registered/project", createdAt: "2026-01-01T00:00:00.000Z" };
    const externalArchive = join(root, "external-archive.jsonl");

    await writeJsonl(join(defaultSessions, "active.jsonl"), [
      { type: "message", message: { content: `![PI WEB image](pi-web-media:sha256:${referenced}) and sha256:${shared}` } },
    ]);
    await writeJsonl(join(envSessions, "fork.jsonl"), [{ type: "message", details: { media: [{ ref: `sha256:${shared}` }] } }]);
    await writeJsonl(join(projectSessions, "project.jsonl"), [{ type: "message", details: { media: [{ ref: `sha256:${referenced}` }] } }]);
    await writeJsonl(join(workspaceSessions, "nested", "workspace.jsonl"), [{ type: "message", details: { media: [{ ref: `sha256:${shared}` }] } }]);
    await writeJsonl(join(archiveDir, "archived.jsonl"), [{ type: "message", details: { media: [{ ref: `sha256:${archivedOnly}` }] } }]);
    await writeJsonl(externalArchive, [{ type: "message", details: { media: [{ ref: `sha256:${shared}` }] } }]);
    await mkdir(dataDir, { recursive: true });
    await writeFile(archiveIndexPath, JSON.stringify({ sessions: [
      { sessionId: "legacy", cwd: "/registered/project", archivedAt: "2026-01-01T00:00:00.000Z" },
      { sessionId: "moved", cwd: "/registered/project", archivedAt: "2026-01-01T00:00:00.000Z", archivePath: externalArchive },
    ] }));

    const diagnostics = await service({
      projects: { list: () => Promise.resolve([project]) },
      workspaces: { list: () => Promise.resolve([{ id: "workspace", projectId: project.id, path: "/registered/worktree", label: "worktree", isMain: false, isGitRepo: true, isGitWorktree: true }]) },
    }).inspect();

    expect(diagnostics).toMatchObject({
      complete: true,
      usage: { count: 4, bytes: 30 },
      referenced: { count: 3, bytes: 24 },
      orphan: { count: 1, bytes: 6 },
      reclaimable: { count: 0, bytes: 0 },
      invalid: { count: 0, bytes: 0 },
      unmarkedOrphanCount: 1,
      referenceOccurrences: 7,
      referencedDigestCount: 3,
      sessionFilesScanned: 6,
      sessionFilesFailed: 0,
      errorCount: 0,
      sweepEligible: true,
    });
    expect(orphan).not.toBe(shared);
  });

  it("validates inventory sets, markers, unexpected entries, symlinks, and missing referenced digests", async () => {
    const oldOrphan = await writeBlob("old", "audio/mpeg", { markerAt: "2026-01-01T00:00:00.000Z" });
    await writeBlob("fresh", "image/png", { markerAt: "2026-01-09T12:00:00.000Z" });
    const badHash = await writeBlob("bad hash", "image/png");
    await writeFile(blobPath(badHash), "tampered");
    const malformedMarker = await writeBlob("bad marker", "audio/ogg");
    await writeFile(`${blobPath(malformedMarker)}.orphan.json`, "{}", { mode: 0o600 });
    const partial = digest("partial");
    await mkdir(join(dataDir, "media", "blobs", "sha256", partial.slice(0, 2)), { recursive: true });
    await writeFile(blobPath(partial), "partial", { mode: 0o600 });
    const linked = digest("linked");
    await mkdir(join(dataDir, "media", "blobs", "sha256", linked.slice(0, 2)), { recursive: true });
    await symlink(blobPath(oldOrphan), blobPath(linked));
    await writeFile(`${blobPath(linked)}.mime`, "audio/mpeg\n", { mode: 0o600 });
    await writeFile(join(dataDir, "media", "blobs", "sha256", "unexpected.txt"), "unexpected");
    const missing = "f".repeat(64);
    await writeJsonl(join(defaultSessions, "active.jsonl"), [{ refs: [`sha256:${oldOrphan}`, `sha256:${missing}`] }]);

    const diagnostics = await service({ now: () => new Date("2026-01-10T00:00:00.000Z"), orphanGraceMs: 7 * 24 * 60 * 60 * 1000 }).inspect();

    expect(diagnostics).toMatchObject({
      complete: true,
      usage: { count: 2, bytes: 8 },
      referenced: { count: 1, bytes: 3 },
      orphan: { count: 1, bytes: 5 },
      reclaimable: { count: 0, bytes: 0 },
      invalid: { count: 6, bytes: 25 },
      unmarkedOrphanCount: 0,
      referencedDigestCount: 2,
      sweepEligible: true,
    });
    expect(diagnostics.errors.filter((error) => error.kind === "inventory")).toHaveLength(6);
    expect(oldOrphan).toHaveLength(64);
  });

  it("scans both historical default archives and a newly configured archive directory", async () => {
    const previous = await writeBlob("old archive", "image/png");
    const current = await writeBlob("new archive", "audio/mpeg");
    const customArchiveDir = join(root, "custom-archives");
    await writeJsonl(join(archiveDir, "previous.jsonl"), [{ ref: `sha256:${previous}` }]);
    await writeJsonl(join(customArchiveDir, "current.jsonl"), [{ ref: `sha256:${current}` }]);
    const diagnostics = await service({ archiveDir: customArchiveDir }).inspect();
    expect(diagnostics.complete).toBe(true);
    expect(diagnostics.referenced.count).toBe(2);
    expect(diagnostics.sessionFilesScanned).toBe(2);
  });

  it("retains media found only in an edit backup without protecting temporary or unrelated backups", async () => {
    const markerAt = "2026-01-01T00:00:00.000Z";
    const preserved = await writeBlob("pre-edit media", "image/png", { markerAt });
    const orphan = await writeBlob("not in a recovery file", "image/png", { markerAt });
    const sessionPath = join(defaultSessions, "nested", "edited.jsonl");
    await writeJsonl(sessionPath, [{ type: "message", id: "edited", message: { role: "user", content: `pi-web-media:sha256:${preserved}` } }]);
    await rewriteSessionMessageText(sessionPath, "edited", undefined, "replacement", "edited");
    await writeJsonl(editBackupPath(sessionPath, "tmp"), [{ ref: `sha256:${orphan}` }]);
    await writeJsonl(`${sessionPath}.pi-web-edit-manual.bak`, [{ ref: `sha256:${orphan}` }]);
    await writeJsonl(`${sessionPath}.bak`, [{ ref: `sha256:${orphan}` }]);

    const lifecycle = service({ now: () => new Date("2026-02-01T00:00:00.000Z") });
    const sweep = await lifecycle.sweepGc();
    const preview = await lifecycle.previewGc();

    expect(sweep).toMatchObject({
      executed: true,
      deleted: { count: 1 },
      diagnostics: { complete: true, referenced: { count: 1 }, referenceOccurrences: 1, sessionFilesScanned: 2 },
    });
    expect(preview).toMatchObject({ executed: true, markersCreated: 0, markersRemoved: 1 });
    await expect(readFile(blobPath(preserved), "utf8")).resolves.toBe("pre-edit media");
    await expect(lstat(blobPath(orphan))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("finds standalone edit backups and the exact siblings of indexed archive and original paths", async () => {
    const defaultArchive = join(archiveDir, "previous.jsonl");
    const customArchiveDir = join(root, "custom-archives");
    const customArchive = join(customArchiveDir, "configured.jsonl");
    const indexedArchive = join(root, "external-archives", "moved.jsonl");
    const originalPath = join(root, "former-sessions", "original.jsonl");
    const backups = [
      [defaultArchive, digest("previous")],
      [customArchive, digest("configured")],
      [indexedArchive, digest("moved")],
      [originalPath, digest("original")],
    ] as const;
    await writeJsonl(indexedArchive, [{ type: "session" }]);
    for (const [path, sha256] of backups) {
      await writeJsonl(editBackupPath(path), [{ ref: `sha256:${sha256}` }]);
    }
    await writeJsonl(editBackupPath(join(dirname(originalPath), "unrelated.jsonl")), [{ ref: `sha256:${digest("unrelated")}` }]);
    await writeFile(archiveIndexPath, JSON.stringify({ sessions: [{ archivePath: indexedArchive, originalPath }] }));

    const scan = await service({ archiveDir: customArchiveDir }).scanReferences();

    expect(scan).toMatchObject({ complete: true, sessionFilesScanned: 5, referenceOccurrences: 4 });
    expect(scan.referencedDigests).toEqual(new Set(backups.map(([, sha256]) => sha256)));
  });

  it.each(["unreadable", "malformed"] as const)("blocks preview and sweep for an %s edit backup", async (failure) => {
    const unmarked = await writeBlob("unmarked", "image/png");
    const old = await writeBlob("old candidate", "audio/mpeg", { markerAt: "2026-01-01T00:00:00.000Z" });
    const backup = editBackupPath(join(defaultSessions, "edited.jsonl"));
    await writeJsonl(backup, [{ ref: `sha256:${old}` }]);
    if (failure === "malformed") await writeFile(backup, "{truncated\n");
    const lifecycle = service({
      now: () => new Date("2026-02-01T00:00:00.000Z"),
      fileSystem: testFileSystem({
        readFile: (path) => failure === "unreadable" && path === backup
          ? Promise.reject(Object.assign(new Error("fixture denied access"), { code: "EACCES" }))
          : readFile(path),
      }),
    });

    const preview = await lifecycle.previewGc();
    const sweep = await lifecycle.sweepGc();

    expect(preview).toMatchObject({ executed: false, markersCreated: 0, markersRemoved: 0 });
    expect(sweep).toMatchObject({
      executed: false,
      deleted: { count: 0 },
      diagnostics: {
        complete: false,
        sessionFilesFailed: failure === "unreadable" ? 1 : 0,
        errors: [{ kind: "session", path: backup }],
      },
    });
    await expect(lstat(markerPath(unmarked))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(blobPath(old), "utf8")).resolves.toBe("old candidate");
  });

  it("fails closed when an indexed original directory cannot be read for backup discovery", async () => {
    const indexedArchive = join(archiveDir, "indexed.jsonl");
    const originalDirectory = join(root, "former-sessions");
    const originalPath = join(originalDirectory, "original.jsonl");
    await writeJsonl(indexedArchive, [{ type: "session" }]);
    await writeJsonl(editBackupPath(originalPath), [{ ref: `sha256:${digest("original")}` }]);
    await writeFile(archiveIndexPath, JSON.stringify({ sessions: [{ archivePath: indexedArchive, originalPath }] }));

    const result = await service({
      fileSystem: testFileSystem({
        readdir: (path) => path === originalDirectory
          ? Promise.reject(Object.assign(new Error("fixture denied access"), { code: "EACCES" }))
          : readdir(path, { withFileTypes: true }),
      }),
    }).sweepGc();

    expect(result).toMatchObject({
      executed: false,
      diagnostics: { complete: false, errors: [{ kind: "session", path: originalDirectory }] },
    });
  });

  it("defaults orphan grace to 30 days", async () => {
    await writeBlob("still within default grace", "audio/mpeg", { markerAt: "2026-01-01T00:00:00.000Z" });

    const diagnostics = await service({ now: () => new Date("2026-01-30T00:00:00.001Z") }).inspect();

    expect(diagnostics.reclaimable).toEqual({ count: 0, bytes: 0 });
  });

  it("uses marker age strictly older than grace and an injected clock", async () => {
    const eligible = await writeBlob("eligible", "audio/mpeg", { markerAt: "2026-01-02T23:59:59.999Z" });
    await writeBlob("cutoff", "audio/mpeg", { markerAt: "2026-01-03T00:00:00.000Z" });

    const diagnostics = await service({ now: () => new Date("2026-01-10T00:00:00.000Z"), orphanGraceMs: 7 * 24 * 60 * 60 * 1000 }).inspect();

    expect(diagnostics.reclaimable).toEqual({ count: 1, bytes: 8 });
    expect(diagnostics.orphan).toEqual({ count: 2, bytes: 14 });
    expect(eligible).toHaveLength(64);
  });

  it("extracts valid refs from malformed lines but gates sweep on incomplete scanning", async () => {
    const protectedDigest = await writeBlob("protected", "image/png");
    await mkdir(defaultSessions, { recursive: true });
    await writeFile(join(defaultSessions, "malformed.jsonl"), `{broken "ref":"sha256:${protectedDigest}"}\n`);
    await writeJsonl(join(envSessions, "unreadable.jsonl"), [{ ref: `sha256:${protectedDigest}` }]);
    await chmod(join(envSessions, "unreadable.jsonl"), 0o000);
    const linkedTarget = join(root, "linked.jsonl");
    await writeJsonl(linkedTarget, [{ ref: `sha256:${protectedDigest}` }]);
    await symlink(linkedTarget, join(defaultSessions, "linked.jsonl"));

    const diagnostics = await service().inspect();

    expect(diagnostics.referenced).toEqual({ count: 1, bytes: 9 });
    expect(diagnostics).toMatchObject({
      complete: false,
      referenceOccurrences: 1,
      sessionFilesScanned: 1,
      sessionFilesFailed: 1,
      sweepEligible: false,
    });
    expect(diagnostics.errors.map((error) => error.message)).toEqual(expect.arrayContaining([
      "Session file contains malformed JSONL",
      "Symbolic links are not followed while scanning sessions",
    ]));
  });

  it("treats a missing archive-index path as incomplete instead of silently forgetting an archive", async () => {
    await mkdir(dataDir, { recursive: true });
    await writeFile(archiveIndexPath, JSON.stringify({ sessions: [{
      sessionId: "missing",
      cwd: "/registered/project",
      archivedAt: "2026-01-01T00:00:00.000Z",
      archivePath: join(root, "missing-archive.jsonl"),
    }] }));

    const diagnostics = await service().inspect();

    expect(diagnostics).toMatchObject({ complete: false, sweepEligible: false, sessionFilesScanned: 0 });
    expect(diagnostics.errors[0]?.message).toContain("Archived session path could not be inspected");
  });

  it("marks discovery failures incomplete and bounds detailed errors without losing totals", async () => {
    await mkdir(defaultSessions, { recursive: true });
    for (let index = 0; index < 4; index += 1) await symlink(join(root, `missing-${String(index)}`), join(defaultSessions, `linked-${String(index)}.jsonl`));

    const diagnostics = await service({
      projects: { list: () => Promise.reject(new Error("registry unavailable")) },
      workspaces: { list: () => Promise.resolve([]) },
      maxErrorDetails: 2,
    }).inspect();

    expect(diagnostics).toMatchObject({ complete: false, sweepEligible: false, errorCount: 5, errorsTruncated: true });
    expect(diagnostics.errors).toHaveLength(2);
    expect(diagnostics.errors[0]?.message).toContain("registry unavailable");
  });

  it("starts orphan grace on first preview, preserves it, resets it when referenced, and starts a new epoch", async () => {
    const orphan = await writeBlob("orphan epoch", "audio/mpeg");
    const referenced = await writeBlob("referenced", "image/png", { markerAt: "2025-12-01T00:00:00.000Z" });
    const sessionPath = join(defaultSessions, "active.jsonl");
    await writeJsonl(sessionPath, [{ ref: `sha256:${referenced}` }]);
    let clock = new Date("2026-01-01T00:00:00.000Z");
    const lifecycle = service({ now: () => clock });

    const first = await lifecycle.previewGc();
    const firstMarker = await readMarker(orphan);
    expect(first).toMatchObject({ executed: true, markersCreated: 1, markersPreserved: 0, markersRemoved: 1, skippedCount: 0 });
    expect(firstMarker.firstObservedAt).toBe("2026-01-01T00:00:00.000Z");
    expect((await lstat(markerPath(orphan))).mode & 0o777).toBe(0o600);
    await expect(lstat(markerPath(referenced))).rejects.toMatchObject({ code: "ENOENT" });

    clock = new Date("2026-01-02T00:00:00.000Z");
    const repeated = await lifecycle.previewGc();
    expect(repeated).toMatchObject({ markersCreated: 0, markersPreserved: 1, markersRemoved: 0 });
    expect(await readFile(markerPath(orphan), "utf8")).toContain("2026-01-01T00:00:00.000Z");

    await writeJsonl(sessionPath, [{ ref: `sha256:${orphan}` }, { duplicate: `sha256:${orphan}` }]);
    await writeJsonl(join(envSessions, "fork.jsonl"), [{ shared: `sha256:${orphan}` }]);
    const protectedResult = await lifecycle.previewGc();
    expect(protectedResult).toMatchObject({ markersRemoved: 1, deleted: { count: 0, bytes: 0 } });
    await expect(lstat(markerPath(orphan))).rejects.toMatchObject({ code: "ENOENT" });

    await writeJsonl(sessionPath, []);
    await rm(join(envSessions, "fork.jsonl"));
    clock = new Date("2026-01-03T00:00:00.000Z");
    const newEpoch = await lifecycle.previewGc();
    expect(newEpoch.markersCreated).toBe(1);
    expect((await readMarker(orphan)).firstObservedAt).toBe("2026-01-03T00:00:00.000Z");
  });

  it("gates preview and sweep when reference scanning is incomplete", async () => {
    const unmarked = await writeBlob("unmarked", "image/png");
    const old = await writeBlob("old candidate", "audio/mpeg", { markerAt: "2026-01-01T00:00:00.000Z" });
    await mkdir(defaultSessions, { recursive: true });
    await writeFile(join(defaultSessions, "malformed.jsonl"), "{broken\n");
    const lifecycle = service({ now: () => new Date("2026-01-10T00:00:00.000Z"), orphanGraceMs: 24 * 60 * 60 * 1000 });

    const preview = await lifecycle.previewGc();
    const sweep = await lifecycle.sweepGc();

    expect(preview).toMatchObject({ executed: false, markersCreated: 0, markersRemoved: 0, errorCount: 0 });
    expect(sweep).toMatchObject({ executed: false, deleted: { count: 0, bytes: 0 }, errorCount: 0 });
    await expect(lstat(markerPath(unmarked))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(blobPath(old), "utf8")).resolves.toBe("old candidate");
  });

  it("sweeps only sets strictly older than the grace cutoff", async () => {
    const eligible = await writeBlob("eligible set", "audio/mpeg", { markerAt: "2026-01-02T23:59:59.999Z" });
    const cutoff = await writeBlob("cutoff set", "image/png", { markerAt: "2026-01-03T00:00:00.000Z" });
    const lifecycle = service({ now: () => new Date("2026-01-10T00:00:00.000Z"), orphanGraceMs: 7 * 24 * 60 * 60 * 1000 });

    const result = await lifecycle.sweepGc();

    expect(result).toMatchObject({ executed: true, deleted: { count: 1, bytes: 12 }, skippedCount: 0, errorCount: 0 });
    await expect(lstat(blobPath(eligible))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(`${blobPath(eligible)}.mime`)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(markerPath(eligible))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(blobPath(cutoff), "utf8")).resolves.toBe("cutoff set");
    expect((await lstat(markerPath(cutoff))).isFile()).toBe(true);
  });

  it("skips a candidate whose marker becomes malformed under the digest lock", async () => {
    const candidate = await writeBlob("changed candidate", "audio/mpeg", { markerAt: "2026-01-01T00:00:00.000Z" });
    const mediaStore = new LocalCasMediaStore({ dataDir });
    let changed = false;
    const lifecycle = service({
      now: () => new Date("2026-01-10T00:00:00.000Z"),
      orphanGraceMs: 24 * 60 * 60 * 1000,
      mediaStore: {
        withDigestLock: async (sha256, operation) => mediaStore.withDigestLock(sha256, async () => {
          if (!changed) {
            changed = true;
            await writeFile(markerPath(candidate), "{}", { mode: 0o600 });
          }
          return operation();
        }),
      },
    });

    const result = await lifecycle.sweepGc();

    expect(result).toMatchObject({ executed: true, deleted: { count: 0, bytes: 0 }, skippedCount: 1, errorCount: 1 });
    expect(result.errors[0]?.message).toContain("malformed orphan marker");
    await expect(readFile(blobPath(candidate), "utf8")).resolves.toBe("changed candidate");
    await expect(readFile(`${blobPath(candidate)}.mime`, "utf8")).resolves.toBe("audio/mpeg\n");
    await expect(readFile(markerPath(candidate), "utf8")).resolves.toBe("{}");
  });

  it("skips a candidate whose valid marker identity changes under the digest lock", async () => {
    const candidate = await writeBlob("changed marker", "audio/mpeg", { markerAt: "2026-01-01T00:00:00.000Z" });
    const mediaStore = new LocalCasMediaStore({ dataDir });
    let changed = false;
    const lifecycle = service({
      now: () => new Date("2026-01-10T00:00:00.000Z"),
      orphanGraceMs: 24 * 60 * 60 * 1000,
      mediaStore: {
        withDigestLock: async (sha256, operation) => mediaStore.withDigestLock(sha256, async () => {
          if (!changed) {
            changed = true;
            await writeFile(markerPath(candidate), JSON.stringify({ version: 1, sha256: candidate, firstObservedAt: "2026-01-02T00:00:00.000Z" }), { mode: 0o600 });
          }
          return operation();
        }),
      },
    });

    const result = await lifecycle.sweepGc();

    expect(result).toMatchObject({ deleted: { count: 0, bytes: 0 }, skippedCount: 1, errorCount: 0 });
    await expect(readFile(blobPath(candidate), "utf8")).resolves.toBe("changed marker");
    expect((await readMarker(candidate)).firstObservedAt).toBe("2026-01-02T00:00:00.000Z");
  });

  it("uses a final scan under the lock to protect a new duplicate and fork reference", async () => {
    const candidate = await writeBlob("newly referenced", "audio/mpeg", { markerAt: "2026-01-01T00:00:00.000Z" });
    const mediaStore = new LocalCasMediaStore({ dataDir });
    let referencesCreated = false;
    const lifecycle = service({
      now: () => new Date("2026-01-10T00:00:00.000Z"),
      orphanGraceMs: 24 * 60 * 60 * 1000,
      mediaStore: {
        withDigestLock: async (sha256, operation) => mediaStore.withDigestLock(sha256, async () => {
          if (!referencesCreated) {
            referencesCreated = true;
            await writeJsonl(join(defaultSessions, "active.jsonl"), [{ ref: `sha256:${candidate}` }, { duplicate: `sha256:${candidate}` }]);
            await writeJsonl(join(envSessions, "fork.jsonl"), [{ ref: `sha256:${candidate}` }]);
          }
          return operation();
        }),
      },
    });

    const result = await lifecycle.sweepGc();

    expect(result).toMatchObject({ deleted: { count: 0, bytes: 0 }, skippedCount: 1, errorCount: 0 });
    await expect(readFile(blobPath(candidate), "utf8")).resolves.toBe("newly referenced");
    await expect(lstat(markerPath(candidate))).resolves.toBeDefined();
  });

  it("uses the final sweep scan to retain media referenced by a newly discovered edit backup", async () => {
    const candidate = await writeBlob("new backup reference", "image/png", { markerAt: "2026-01-01T00:00:00.000Z" });
    const mediaStore = new LocalCasMediaStore({ dataDir });
    const lifecycle = service({
      now: () => new Date("2026-02-01T00:00:00.000Z"),
      mediaStore: {
        withDigestLock: (sha256, operation) => mediaStore.withDigestLock(sha256, async () => {
          await writeJsonl(editBackupPath(join(defaultSessions, "edited.jsonl")), [{ ref: `sha256:${candidate}` }]);
          return operation();
        }),
      },
    });

    const result = await lifecycle.sweepGc();

    expect(result).toMatchObject({ executed: true, deleted: { count: 0 }, skippedCount: 1, errorCount: 0 });
    await expect(readFile(blobPath(candidate), "utf8")).resolves.toBe("new backup reference");
  });

  it("revalidates a put that wins before sweep and preserves the complete set", async () => {
    const bytes = Buffer.from("put wins");
    const candidate = await writeBlob(bytes.toString(), "audio/mpeg", { markerAt: "2026-01-01T00:00:00.000Z" });
    const mediaStore = new LocalCasMediaStore({ dataDir });
    let putRan = false;
    const lifecycle = service({
      now: () => new Date("2026-01-10T00:00:00.000Z"),
      orphanGraceMs: 24 * 60 * 60 * 1000,
      mediaStore: {
        withDigestLock: async (sha256, operation) => {
          if (!putRan) {
            putRan = true;
            await mediaStore.putMedia({ kind: "audio", bytes, mimeType: "audio/mpeg" });
          }
          return mediaStore.withDigestLock(sha256, operation);
        },
      },
    });

    const result = await lifecycle.sweepGc();

    expect(result).toMatchObject({ deleted: { count: 0, bytes: 0 }, skippedCount: 1 });
    await expect(mediaStore.fetchMedia(`sha256:${candidate}`)).resolves.toMatchObject({ bytes, kind: "audio", mimeType: "audio/mpeg" });
    await expect(lstat(markerPath(candidate))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("allows a put queued behind sweep to recreate one complete marker-free set", async () => {
    const bytes = Buffer.from("sweep wins");
    const candidate = await writeBlob(bytes.toString(), "audio/mpeg", { markerAt: "2026-01-01T00:00:00.000Z" });
    const mediaStore = new LocalCasMediaStore({ dataDir });
    let queuedPut: Promise<unknown> | undefined;
    const fileSystem = testFileSystem({
      removeFile: async (path) => {
        if (path === markerPath(candidate) && queuedPut === undefined) {
          queuedPut = mediaStore.putMedia({ kind: "audio", bytes, mimeType: "audio/mpeg" });
        }
        await rm(path);
      },
    });
    const lifecycle = service({
      now: () => new Date("2026-01-10T00:00:00.000Z"),
      orphanGraceMs: 24 * 60 * 60 * 1000,
      mediaStore,
      fileSystem,
    });

    const result = await lifecycle.sweepGc();
    await queuedPut;

    expect(result.deleted).toEqual({ count: 1, bytes: bytes.byteLength });
    await expect(mediaStore.fetchMedia(`sha256:${candidate}`)).resolves.toMatchObject({ bytes, kind: "audio", mimeType: "audio/mpeg" });
    await expect(lstat(markerPath(candidate))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(dirname(blobPath(candidate)))).filter((name) => name.startsWith(candidate))).toEqual([candidate, `${candidate}.mime`]);
  });
});

function service(overrides: Partial<ConstructorParameters<typeof MediaStorageDiagnosticsService>[0]> = {}): MediaStorageDiagnosticsService {
  return new MediaStorageDiagnosticsService({
    dataDir,
    mediaStore: new LocalCasMediaStore({ dataDir }),
    archiveIndexPath,
    archiveDir,
    projects: { list: () => Promise.resolve([]) },
    workspaces: { list: () => Promise.resolve([]) },
    sessionDirResolver: {
      defaultSessionsRoot: () => defaultSessions,
      globalEnvSessionDir: () => envSessions,
      resolve: (cwd) => ({
        source: "settings",
        sessionDir: cwd === "/registered/project" ? projectSessions : workspaceSessions,
        usesConfiguredSessionDir: true,
      }),
    },
    ...overrides,
  });
}

async function writeBlob(content: string, mimeType: string, options: { markerAt?: string } = {}): Promise<string> {
  const sha256 = digest(content);
  const path = blobPath(sha256);
  await mkdir(join(dataDir, "media", "blobs", "sha256", sha256.slice(0, 2)), { recursive: true });
  await writeFile(path, content, { mode: 0o600 });
  await writeFile(`${path}.mime`, `${mimeType}\n`, { mode: 0o600 });
  if (options.markerAt !== undefined) {
    await writeFile(`${path}.orphan.json`, JSON.stringify({ version: 1, sha256, firstObservedAt: options.markerAt }), { mode: 0o600 });
  }
  return sha256;
}

async function writeJsonl(path: string, records: readonly unknown[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, { mode: 0o600 });
}

async function readMarker(sha256: string): Promise<{ firstObservedAt: string }> {
  const parsed: unknown = JSON.parse(await readFile(markerPath(sha256), "utf8"));
  if (typeof parsed !== "object" || parsed === null || !("firstObservedAt" in parsed) || typeof parsed.firstObservedAt !== "string") {
    throw new Error("Test marker is malformed");
  }
  return { firstObservedAt: parsed.firstObservedAt };
}

function editBackupPath(sessionPath: string, extension = "bak"): string {
  return `${sessionPath}.pi-web-edit-00000000-0000-4000-8000-000000000000.${extension}`;
}

function markerPath(sha256: string): string {
  return `${blobPath(sha256)}.orphan.json`;
}

function testFileSystem(overrides: Partial<MediaStorageFileSystem> = {}): MediaStorageFileSystem {
  return {
    lstat,
    readdir: (path) => readdir(path, { withFileTypes: true }),
    readFile: (path) => readFile(path),
    realpath,
    removeFile: (path) => rm(path),
    writeFileExclusive: (path, bytes) => writeFile(path, bytes, { flag: "wx", mode: 0o600 }),
    ...overrides,
  };
}

function blobPath(sha256: string): string {
  return join(dataDir, "media", "blobs", "sha256", sha256.slice(0, 2), sha256);
}

function digest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}
