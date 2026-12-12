import { createHash } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { MediaStorageCount, MediaStorageDiagnostics, MediaStorageError, MediaStorageGcResult } from "../../shared/apiTypes.js";
import type { Project, WorkspaceListing } from "../types.js";
import type { SessionDirResolver } from "../sessions/piSessionManagerGateway.js";
import { DEFAULT_MAX_AUDIO_BYTES, DEFAULT_MAX_IMAGE_BYTES } from "./localCasMediaStore.js";
import type { LocalCasMediaStore } from "./localCasMediaStore.js";
import { mediaKindForMimeType } from "./mediaMimeTypes.js";

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const PREFIX_PATTERN = /^[a-f0-9]{2}$/u;
const REFERENCE_PATTERN = /(?<![a-zA-Z0-9])(?:pi-web-media:)?sha256:([a-f0-9]{64})(?![a-zA-Z0-9])/gu;
// Durable backup suffix written by rewriteSessionMessageText; temporary edits are not recovery sources.
const EDIT_BACKUP_PATTERN = /^(.*\.jsonl)\.pi-web-edit-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.bak$/su;
const MARKER_SUFFIX = ".orphan.json";
const MIME_SUFFIX = ".mime";
const DEFAULT_MAX_ERROR_DETAILS = 100;
export const DEFAULT_ORPHAN_GRACE_DAYS = 30;
export const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

export interface MediaReferenceScan {
  complete: boolean;
  referencedDigests: ReadonlySet<string>;
  referenceOccurrences: number;
  sessionFilesScanned: number;
  sessionFilesFailed: number;
  errors: MediaStorageError[];
  errorCount: number;
  errorsTruncated: boolean;
}

export interface MediaStorageFileSystem {
  lstat(path: string): Promise<Stats>;
  readdir(path: string): Promise<Dirent[]>;
  readFile(path: string): Promise<Buffer>;
  realpath(path: string): Promise<string>;
  removeFile(path: string): Promise<void>;
  writeFileExclusive(path: string, bytes: Buffer): Promise<void>;
}

export interface MediaStorageProjectDiscovery {
  list(): Promise<Project[]>;
}

export interface MediaStorageWorkspaceDiscovery {
  list(project: Project): Promise<WorkspaceListing[]>;
}

export interface MediaStorageDiagnosticsOptions {
  dataDir: string;
  mediaStore: Pick<LocalCasMediaStore, "withDigestLock">;
  sessionDirResolver: Pick<SessionDirResolver, "defaultSessionsRoot" | "globalEnvSessionDir" | "resolve">;
  projects: MediaStorageProjectDiscovery;
  workspaces: MediaStorageWorkspaceDiscovery;
  archiveIndexPath?: string;
  archiveDir?: string;
  fileSystem?: MediaStorageFileSystem;
  now?: () => Date;
  orphanGraceMs?: number;
  maxImageBytes?: number;
  maxAudioBytes?: number;
  maxErrorDetails?: number;
}

interface ArchiveDiscoveryRecord {
  archivePath: string | undefined;
  originalPath: string | undefined;
}

interface SessionSources {
  paths: Set<string>;
  archiveBackupNamesByDir: Map<string, Set<string>>;
}

interface InventorySet {
  sha256: string;
  bytes: number;
  mimeType: string;
  markerFirstObservedAt?: number;
  markerFingerprint?: string;
}

interface InventoryResult {
  valid: Map<string, InventorySet>;
  invalidDigests: ReadonlySet<string>;
  invalid: MediaStorageCount;
}

interface ErrorCollector {
  errors: MediaStorageError[];
  errorCount: number;
  add(error: MediaStorageError): void;
}

interface InspectionSnapshot {
  scan: MediaReferenceScan;
  inventory: InventoryResult;
  diagnostics: MediaStorageDiagnostics;
}

const nodeFileSystem: MediaStorageFileSystem = {
  lstat,
  readdir: (path) => readdir(path, { withFileTypes: true }),
  readFile: readRegularFileWithoutFollowingSymlinks,
  realpath,
  removeFile: (path) => rm(path),
  writeFileExclusive: writePrivateFileExclusive,
};

export class MediaStorageDiagnosticsService {
  private readonly dataDir: string;
  private readonly blobsDir: string;
  private readonly archiveIndexPath: string;
  private readonly archiveDir: string;
  private readonly mediaStore: MediaStorageDiagnosticsOptions["mediaStore"];
  private readonly resolver: MediaStorageDiagnosticsOptions["sessionDirResolver"];
  private readonly projects: MediaStorageProjectDiscovery;
  private readonly workspaces: MediaStorageWorkspaceDiscovery;
  private readonly fileSystem: MediaStorageFileSystem;
  private readonly now: () => Date;
  private readonly orphanGraceMs: number;
  private readonly maxBytes: { image: number; audio: number };
  private readonly maxErrorDetails: number;

  constructor(options: MediaStorageDiagnosticsOptions) {
    this.dataDir = options.dataDir;
    this.blobsDir = join(this.dataDir, "media", "blobs", "sha256");
    this.archiveIndexPath = options.archiveIndexPath ?? join(this.dataDir, "archived-sessions.json");
    this.archiveDir = options.archiveDir ?? join(this.dataDir, "archived-sessions");
    this.mediaStore = options.mediaStore;
    this.resolver = options.sessionDirResolver;
    this.projects = options.projects;
    this.workspaces = options.workspaces;
    this.fileSystem = options.fileSystem ?? nodeFileSystem;
    this.now = options.now ?? (() => new Date());
    this.orphanGraceMs = nonNegativeInteger(options.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_DAYS * MILLISECONDS_PER_DAY, "orphanGraceMs");
    this.maxBytes = {
      image: positiveInteger(options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES, "maxImageBytes"),
      audio: positiveInteger(options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES, "maxAudioBytes"),
    };
    this.maxErrorDetails = positiveInteger(options.maxErrorDetails ?? DEFAULT_MAX_ERROR_DETAILS, "maxErrorDetails");
  }

  async scanReferences(): Promise<MediaReferenceScan> {
    const errors = createErrorCollector(this.maxErrorDetails);
    const sourcePaths = await this.discoverSessionSources(errors);
    const sessionFiles = await this.discoverSessionFiles(sourcePaths, errors);
    const referencedDigests = new Set<string>();
    let referenceOccurrences = 0;
    let sessionFilesScanned = 0;
    let sessionFilesFailed = 0;

    for (const path of [...sessionFiles].sort()) {
      try {
        const text = (await this.fileSystem.readFile(path)).toString("utf8");
        for (const line of text.split(/\r?\n/u)) {
          if (line === "") continue;
          if (!isValidJsonLine(line)) errors.add({ kind: "session", path, message: "Session file contains malformed JSONL" });
          for (const match of line.matchAll(REFERENCE_PATTERN)) {
            const digest = match[1];
            if (digest === undefined) continue;
            referencedDigests.add(digest);
            referenceOccurrences += 1;
          }
        }
        sessionFilesScanned += 1;
      } catch (error) {
        sessionFilesFailed += 1;
        errors.add({ kind: "session", path, message: `Session file could not be read: ${errorMessage(error)}` });
      }
    }

    return {
      complete: errors.errorCount === 0,
      referencedDigests,
      referenceOccurrences,
      sessionFilesScanned,
      sessionFilesFailed,
      errors: errors.errors,
      errorCount: errors.errorCount,
      errorsTruncated: errors.errorCount > errors.errors.length,
    };
  }

  async inspect(): Promise<MediaStorageDiagnostics> {
    return (await this.inspectSnapshot()).diagnostics;
  }

  async previewGc(): Promise<MediaStorageGcResult> {
    const initial = await this.inspectSnapshot();
    if (!initial.scan.complete) return gcResult({ executed: false, diagnostics: initial.diagnostics });

    const errors = createErrorCollector(this.maxErrorDetails);
    let markersCreated = 0;
    let markersPreserved = 0;
    let markersRemoved = 0;
    let skippedCount = 0;
    const observedAt = this.now().toISOString();

    for (const digest of [...initial.inventory.valid.keys()].sort()) {
      await this.mediaStore.withDigestLock(digest, async () => {
        const current = await this.inspectDigestSet(digest, errors);
        if (current === undefined) {
          skippedCount += 1;
          return;
        }
        try {
          if (initial.scan.referencedDigests.has(digest)) {
            if (current.markerFirstObservedAt === undefined) return;
            await this.fileSystem.removeFile(this.markerPath(digest));
            markersRemoved += 1;
          } else if (current.markerFirstObservedAt === undefined) {
            await this.fileSystem.writeFileExclusive(this.markerPath(digest), orphanMarkerBytes(digest, observedAt));
            markersCreated += 1;
          } else {
            markersPreserved += 1;
          }
        } catch (error) {
          skippedCount += 1;
          errors.add({ kind: "lifecycle", path: this.blobPath(digest), message: `CAS orphan marker could not be reconciled: ${errorMessage(error)}` });
        }
      });
    }

    return gcResult({
      executed: true,
      diagnostics: await this.inspect(),
      markersCreated,
      markersPreserved,
      markersRemoved,
      skippedCount,
      errors,
    });
  }

  async sweepGc(): Promise<MediaStorageGcResult> {
    const initial = await this.inspectSnapshot();
    if (!initial.scan.complete) return gcResult({ executed: false, diagnostics: initial.diagnostics });

    const cutoff = this.now().getTime() - this.orphanGraceMs;
    const candidates = [...initial.inventory.valid.values()]
      .filter((set) => !initial.scan.referencedDigests.has(set.sha256) && set.markerFirstObservedAt !== undefined && set.markerFirstObservedAt < cutoff)
      .sort((left, right) => left.sha256.localeCompare(right.sha256));
    const errors = createErrorCollector(this.maxErrorDetails);
    const deleted = emptyCount();
    let skippedCount = 0;

    for (const candidate of candidates) {
      const outcome = await this.mediaStore.withDigestLock(candidate.sha256, async (): Promise<"continue" | "stop"> => {
        const finalScan = await this.scanReferences();
        if (!finalScan.complete) {
          skippedCount += 1;
          copyScanErrors(finalScan, errors);
          errors.add({ kind: "lifecycle", path: this.blobPath(candidate.sha256), message: "CAS sweep stopped because final reference scanning was incomplete" });
          return "stop";
        }
        if (finalScan.referencedDigests.has(candidate.sha256)) {
          skippedCount += 1;
          return "continue";
        }

        const current = await this.inspectDigestSet(candidate.sha256, errors);
        const finalCutoff = this.now().getTime() - this.orphanGraceMs;
        if (current === undefined || !sameInventorySet(current, candidate) || current.markerFirstObservedAt === undefined || current.markerFirstObservedAt >= finalCutoff) {
          skippedCount += 1;
          return "continue";
        }
        try {
          await this.fileSystem.removeFile(this.markerPath(candidate.sha256));
          await this.fileSystem.removeFile(this.mimePath(candidate.sha256));
          await this.fileSystem.removeFile(this.blobPath(candidate.sha256));
          addCount(deleted, candidate.bytes);
        } catch (error) {
          skippedCount += 1;
          errors.add({ kind: "lifecycle", path: this.blobPath(candidate.sha256), message: `CAS set could not be removed: ${errorMessage(error)}` });
        }
        return "continue";
      });
      if (outcome === "stop") break;
    }

    return gcResult({
      executed: true,
      diagnostics: await this.inspect(),
      deleted,
      skippedCount,
      errors,
    });
  }

  private async inspectSnapshot(): Promise<InspectionSnapshot> {
    const scan = await this.scanReferences();
    const errors = createErrorCollector(this.maxErrorDetails);
    copyScanErrors(scan, errors);
    const inventory = await this.inventory(errors);
    const referenced = emptyCount();
    const orphan = emptyCount();
    const reclaimable = emptyCount();
    let unmarkedOrphanCount = 0;
    const now = this.now().getTime();

    for (const set of inventory.valid.values()) {
      if (scan.referencedDigests.has(set.sha256)) {
        addCount(referenced, set.bytes);
        continue;
      }
      addCount(orphan, set.bytes);
      if (set.markerFirstObservedAt === undefined) {
        unmarkedOrphanCount += 1;
      } else if (set.markerFirstObservedAt < now - this.orphanGraceMs) {
        addCount(reclaimable, set.bytes);
      }
    }

    const invalid = { ...inventory.invalid };
    for (const digest of scan.referencedDigests) {
      if (inventory.valid.has(digest) || inventory.invalidDigests.has(digest)) continue;
      invalid.count += 1;
      errors.add({ kind: "inventory", path: this.blobPath(digest), message: "Referenced CAS digest is missing" });
    }
    const usage = [...inventory.valid.values()].reduce<MediaStorageCount>((total, set) => {
      addCount(total, set.bytes);
      return total;
    }, emptyCount());
    return {
      scan,
      inventory,
      diagnostics: {
        complete: scan.complete,
        usage,
        referenced,
        orphan,
        reclaimable,
        invalid,
        unmarkedOrphanCount,
        referenceOccurrences: scan.referenceOccurrences,
        referencedDigestCount: scan.referencedDigests.size,
        sessionFilesScanned: scan.sessionFilesScanned,
        sessionFilesFailed: scan.sessionFilesFailed,
        errors: errors.errors,
        errorCount: errors.errorCount,
        errorsTruncated: errors.errorCount > errors.errors.length,
        sweepEligible: scan.complete,
      },
    };
  }

  private async discoverSessionSources(errors: ErrorCollector): Promise<SessionSources> {
    const paths = new Set<string>([this.resolver.defaultSessionsRoot(), join(this.dataDir, "archived-sessions"), this.archiveDir]);
    const archiveBackupNamesByDir = new Map<string, Set<string>>();
    const envDir = this.resolver.globalEnvSessionDir();
    if (envDir !== undefined) paths.add(envDir);

    try {
      const projects = await this.projects.list();
      for (const project of projects) {
        try {
          paths.add(this.resolver.resolve(project.path).sessionDir);
        } catch (error) {
          errors.add({ kind: "discovery", path: project.path, message: `Project session directory resolution failed: ${errorMessage(error)}` });
        }
        try {
          const workspaces = await this.workspaces.list(project);
          for (const workspace of workspaces) {
            try {
              paths.add(this.resolver.resolve(workspace.path).sessionDir);
            } catch (error) {
              errors.add({ kind: "discovery", path: workspace.path, message: `Workspace session directory resolution failed: ${errorMessage(error)}` });
            }
          }
        } catch (error) {
          errors.add({ kind: "discovery", path: project.path, message: `Workspace discovery failed: ${errorMessage(error)}` });
        }
      }
    } catch (error) {
      errors.add({ kind: "discovery", message: `Project discovery failed: ${errorMessage(error)}` });
    }

    try {
      const indexFile = await this.fileSystem.lstat(this.archiveIndexPath);
      if (!indexFile.isFile()) {
        errors.add({ kind: "discovery", path: this.archiveIndexPath, message: "Archive index is not a regular file" });
      } else {
        const records = parseArchiveIndex(await this.fileSystem.readFile(this.archiveIndexPath), dirname(this.archiveIndexPath));
        for (const record of records) {
          // Archiving moves the transcript, not the edit backups left at its original path.
          for (const sessionPath of [record.originalPath, record.archivePath]) {
            if (sessionPath?.endsWith(".jsonl") !== true) continue;
            const directory = dirname(sessionPath);
            const names = archiveBackupNamesByDir.get(directory) ?? new Set<string>();
            names.add(basename(sessionPath));
            archiveBackupNamesByDir.set(directory, names);
          }
          if (record.archivePath === undefined) continue;
          paths.add(record.archivePath);
          try {
            await this.fileSystem.lstat(record.archivePath);
          } catch (error) {
            errors.add({ kind: "discovery", path: record.archivePath, message: `Archived session path could not be inspected: ${errorMessage(error)}` });
          }
        }
      }
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) errors.add({ kind: "discovery", path: this.archiveIndexPath, message: `Archive index could not be read: ${errorMessage(error)}` });
    }

    return { paths, archiveBackupNamesByDir };
  }

  private async discoverSessionFiles({ paths, archiveBackupNamesByDir }: SessionSources, errors: ErrorCollector): Promise<Set<string>> {
    const files = new Set<string>();
    const canonicalPaths = new Set<string>();
    for (const path of paths) {
      let entry: Stats;
      try {
        entry = await this.fileSystem.lstat(path);
      } catch (error) {
        if (isNodeError(error, "ENOENT")) continue;
        errors.add({ kind: "session", path, message: `Session source could not be inspected: ${errorMessage(error)}` });
        continue;
      }
      if (entry.isSymbolicLink()) {
        errors.add({ kind: "session", path, message: "Session source is a symbolic link" });
        continue;
      }
      if (entry.isFile()) {
        if (!path.endsWith(".jsonl")) {
          errors.add({ kind: "session", path, message: "Archived session path is not a JSONL file" });
          continue;
        }
        await this.addCanonicalFile(path, files, canonicalPaths, errors);
        continue;
      }
      if (!entry.isDirectory()) {
        errors.add({ kind: "session", path, message: "Session source is neither a file nor directory" });
        continue;
      }
      await this.walkSessionDirectory(path, files, canonicalPaths, archiveBackupNamesByDir, errors);
    }
    for (const [directory, sessionNames] of archiveBackupNamesByDir) {
      let entry: Stats;
      try {
        entry = await this.fileSystem.lstat(directory);
      } catch (error) {
        if (!isNodeError(error, "ENOENT")) errors.add({ kind: "session", path: directory, message: `Edit backup directory could not be inspected: ${errorMessage(error)}` });
        continue;
      }
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        errors.add({ kind: "session", path: directory, message: "Edit backup directory is not a regular directory" });
        continue;
      }
      let entries: Dirent[];
      try {
        entries = await this.fileSystem.readdir(directory);
      } catch (error) {
        errors.add({ kind: "session", path: directory, message: `Edit backup directory could not be read: ${errorMessage(error)}` });
        continue;
      }
      for (const { name } of entries) {
        const sessionName = editBackupSessionName(name);
        if (sessionName !== undefined && sessionNames.has(sessionName)) {
          await this.addCanonicalFile(join(directory, name), files, canonicalPaths, errors);
        }
      }
    }
    return files;
  }

  private async walkSessionDirectory(root: string, files: Set<string>, canonicalPaths: Set<string>, archiveBackupNamesByDir: Map<string, Set<string>>, errors: ErrorCollector): Promise<void> {
    // This recursive walk already includes all edit backups in the directory.
    archiveBackupNamesByDir.delete(resolve(root));
    let entries: Dirent[];
    try {
      entries = await this.fileSystem.readdir(root);
    } catch (error) {
      errors.add({ kind: "session", path: root, message: `Session directory could not be read: ${errorMessage(error)}` });
      return;
    }
    for (const entry of entries) {
      const path = join(root, entry.name);
      if (entry.isSymbolicLink()) {
        errors.add({ kind: "session", path, message: "Symbolic links are not followed while scanning sessions" });
      } else if (editBackupSessionName(entry.name) !== undefined || (entry.isFile() && entry.name.endsWith(".jsonl"))) {
        await this.addCanonicalFile(path, files, canonicalPaths, errors);
      } else if (entry.isDirectory()) {
        await this.walkSessionDirectory(path, files, canonicalPaths, archiveBackupNamesByDir, errors);
      }
    }
  }

  private async addCanonicalFile(path: string, files: Set<string>, canonicalPaths: Set<string>, errors: ErrorCollector): Promise<void> {
    try {
      const entry = await this.fileSystem.lstat(path);
      if (entry.isSymbolicLink() || !entry.isFile()) throw new Error("Session path is not a regular file");
      const canonical = await this.fileSystem.realpath(path);
      if (canonicalPaths.has(canonical)) return;
      canonicalPaths.add(canonical);
      files.add(path);
    } catch (error) {
      errors.add({ kind: "session", path, message: `Session file path could not be canonicalized: ${errorMessage(error)}` });
    }
  }

  private blobPath(sha256: string): string {
    return join(this.blobsDir, sha256.slice(0, 2), sha256);
  }

  private mimePath(sha256: string): string {
    return `${this.blobPath(sha256)}${MIME_SUFFIX}`;
  }

  private markerPath(sha256: string): string {
    return `${this.blobPath(sha256)}${MARKER_SUFFIX}`;
  }

  private async inspectDigestSet(digest: string, errors: ErrorCollector): Promise<InventorySet | undefined> {
    const prefixPath = join(this.blobsDir, digest.slice(0, 2));
    let entries: Dirent[];
    try {
      const prefix = await this.fileSystem.lstat(prefixPath);
      if (prefix.isSymbolicLink() || !prefix.isDirectory()) throw new Error("CAS prefix is not a regular directory");
      entries = await this.fileSystem.readdir(prefixPath);
    } catch (error) {
      errors.add({ kind: "lifecycle", path: prefixPath, message: `CAS candidate prefix could not be read: ${errorMessage(error)}` });
      return undefined;
    }
    return (await this.inspectInventorySet(prefixPath, digest, entries, errors)).set;
  }

  private async inventory(errors: ErrorCollector): Promise<InventoryResult> {
    const valid = new Map<string, InventorySet>();
    const invalidDigests = new Set<string>();
    const invalid = emptyCount();
    let prefixes: Dirent[];
    try {
      const root = await this.fileSystem.lstat(this.blobsDir);
      if (root.isSymbolicLink() || !root.isDirectory()) {
        errors.add({ kind: "inventory", path: this.blobsDir, message: "CAS root is not a regular directory" });
        invalid.count += 1;
        return { valid, invalidDigests, invalid };
      }
      prefixes = await this.fileSystem.readdir(this.blobsDir);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return { valid, invalidDigests, invalid };
      errors.add({ kind: "inventory", path: this.blobsDir, message: `CAS root could not be read: ${errorMessage(error)}` });
      invalid.count += 1;
      return { valid, invalidDigests, invalid };
    }

    for (const prefix of prefixes) {
      const prefixPath = join(this.blobsDir, prefix.name);
      if (!PREFIX_PATTERN.test(prefix.name) || prefix.isSymbolicLink() || !prefix.isDirectory()) {
        errors.add({ kind: "inventory", path: prefixPath, message: "Unexpected CAS prefix entry" });
        invalid.count += 1;
        continue;
      }
      let entries: Dirent[];
      try {
        entries = await this.fileSystem.readdir(prefixPath);
      } catch (error) {
        errors.add({ kind: "inventory", path: prefixPath, message: `CAS prefix could not be read: ${errorMessage(error)}` });
        invalid.count += 1;
        continue;
      }
      const digestNames = new Set<string>();
      for (const entry of entries) {
        const digest = digestForInventoryName(entry.name);
        if (digest?.startsWith(prefix.name) !== true) {
          errors.add({ kind: "inventory", path: join(prefixPath, entry.name), message: "Unexpected CAS entry name" });
          invalid.count += 1;
        } else {
          digestNames.add(digest);
        }
      }
      for (const digest of digestNames) {
        const result = await this.inspectInventorySet(prefixPath, digest, entries, errors);
        if (result.set === undefined) {
          invalidDigests.add(digest);
          invalid.count += 1;
          invalid.bytes += result.invalidBytes;
        } else {
          valid.set(digest, result.set);
        }
      }
    }
    return { valid, invalidDigests, invalid };
  }

  private async inspectInventorySet(prefixPath: string, digest: string, entries: Dirent[], errors: ErrorCollector): Promise<{ set?: InventorySet; invalidBytes: number }> {
    const blobName = digest;
    const mimeName = `${digest}${MIME_SUFFIX}`;
    const markerName = `${digest}${MARKER_SUFFIX}`;
    const blobEntry = entries.find((entry) => entry.name === blobName);
    const mimeEntry = entries.find((entry) => entry.name === mimeName);
    const markerEntry = entries.find((entry) => entry.name === markerName);
    const blobPath = join(prefixPath, blobName);
    const invalidBytes = blobEntry?.isFile() === true && !blobEntry.isSymbolicLink() ? await fileSizeIfRegular(this.fileSystem, blobPath) : 0;
    if (blobEntry === undefined || mimeEntry === undefined || blobEntry.isSymbolicLink() || mimeEntry.isSymbolicLink() || !blobEntry.isFile() || !mimeEntry.isFile()) {
      errors.add({ kind: "inventory", path: blobPath, message: "CAS set is incomplete or contains non-file entries" });
      return { invalidBytes };
    }
    if (markerEntry !== undefined && (markerEntry.isSymbolicLink() || !markerEntry.isFile())) {
      errors.add({ kind: "inventory", path: join(prefixPath, markerName), message: "CAS orphan marker is not a regular file" });
      return { invalidBytes };
    }

    try {
      const expectedPaths = [blobPath, join(prefixPath, mimeName), ...(markerEntry === undefined ? [] : [join(prefixPath, markerName)])];
      const expectedEntries = await Promise.all(expectedPaths.map((path) => this.fileSystem.lstat(path)));
      if (expectedEntries.some((entry) => entry.isSymbolicLink() || !entry.isFile())) throw new Error("CAS set changed to a non-file entry");
      if ((expectedEntries[1]?.size ?? 0) > 256 || (expectedEntries[2]?.size ?? 0) > 1024) throw new Error("CAS metadata exceeds its size limit");
      const mimeFile = await this.fileSystem.readFile(join(prefixPath, mimeName));
      const mimeType = mimeFile.toString("utf8").trim();
      const kind = mediaKindForMimeType(mimeType);
      if (kind === undefined) throw new Error("unsupported MIME metadata");
      if ((expectedEntries[0]?.size ?? 0) > this.maxBytes[kind]) throw new Error("blob exceeds its configured media limit");
      const blob = await this.fileSystem.readFile(blobPath);
      const markerFile = markerEntry === undefined ? undefined : await this.fileSystem.readFile(join(prefixPath, markerName));
      if (blob.byteLength > this.maxBytes[kind]) throw new Error("blob exceeds its configured media limit");
      if (createHash("sha256").update(blob).digest("hex") !== digest) throw new Error("blob failed SHA-256 verification");
      const markerFirstObservedAt = markerFile === undefined ? undefined : parseOrphanMarker(markerFile, digest);
      const markerFingerprint = markerFile === undefined ? undefined : createHash("sha256").update(markerFile).digest("hex");
      return {
        set: {
          sha256: digest,
          bytes: blob.byteLength,
          mimeType,
          ...(markerFirstObservedAt === undefined || markerFingerprint === undefined ? {} : { markerFirstObservedAt, markerFingerprint }),
        },
        invalidBytes: 0,
      };
    } catch (error) {
      errors.add({ kind: "inventory", path: blobPath, message: `CAS set is invalid: ${errorMessage(error)}` });
      return { invalidBytes };
    }
  }
}

interface GcResultInput {
  executed: boolean;
  diagnostics: MediaStorageDiagnostics;
  markersCreated?: number;
  markersPreserved?: number;
  markersRemoved?: number;
  deleted?: MediaStorageCount;
  skippedCount?: number;
  errors?: ErrorCollector;
}

function gcResult(input: GcResultInput): MediaStorageGcResult {
  const errors = input.errors ?? createErrorCollector(1);
  return {
    executed: input.executed,
    diagnostics: input.diagnostics,
    markersCreated: input.markersCreated ?? 0,
    markersPreserved: input.markersPreserved ?? 0,
    markersRemoved: input.markersRemoved ?? 0,
    deleted: input.deleted ?? emptyCount(),
    skippedCount: input.skippedCount ?? 0,
    errors: errors.errors,
    errorCount: errors.errorCount,
    errorsTruncated: errors.errorCount > errors.errors.length,
  };
}

function copyScanErrors(scan: MediaReferenceScan, errors: ErrorCollector): void {
  for (const error of scan.errors) errors.add(error);
  errors.errorCount += scan.errorCount - scan.errors.length;
}

function sameInventorySet(current: InventorySet, candidate: InventorySet): boolean {
  return current.sha256 === candidate.sha256
    && current.bytes === candidate.bytes
    && current.mimeType === candidate.mimeType
    && current.markerFirstObservedAt === candidate.markerFirstObservedAt
    && current.markerFingerprint === candidate.markerFingerprint;
}

function orphanMarkerBytes(sha256: string, firstObservedAt: string): Buffer {
  return Buffer.from(`${JSON.stringify({ version: 1, sha256, firstObservedAt })}\n`, "utf8");
}

function parseArchiveIndex(bytes: Buffer, baseDir: string): ArchiveDiscoveryRecord[] {
  const parsed: unknown = JSON.parse(bytes.toString("utf8"));
  if (!isRecord(parsed) || !Array.isArray(parsed["sessions"])) throw new Error("Invalid archive index");
  return parsed["sessions"].map((record): ArchiveDiscoveryRecord => {
    if (!isRecord(record)) throw new Error("Invalid archive record");
    return {
      archivePath: readArchivePath(record, "archivePath", baseDir),
      originalPath: readArchivePath(record, "originalPath", baseDir),
    };
  });
}

function readArchivePath(record: Record<string, unknown>, key: keyof ArchiveDiscoveryRecord, baseDir: string): string | undefined {
  const path = record[key];
  if (path === undefined) return undefined;
  if (typeof path !== "string") throw new Error(`Invalid archive record ${key}`);
  return resolve(baseDir, path);
}

function editBackupSessionName(name: string): string | undefined {
  return EDIT_BACKUP_PATTERN.exec(name)?.[1];
}

function parseOrphanMarker(bytes: Buffer, sha256: string): number {
  const parsed: unknown = JSON.parse(bytes.toString("utf8"));
  if (!isRecord(parsed) || parsed["version"] !== 1 || parsed["sha256"] !== sha256 || typeof parsed["firstObservedAt"] !== "string") {
    throw new Error("malformed orphan marker");
  }
  const firstObservedAt = Date.parse(parsed["firstObservedAt"]);
  if (!Number.isFinite(firstObservedAt)) throw new Error("malformed orphan marker timestamp");
  return firstObservedAt;
}

function digestForInventoryName(name: string): string | undefined {
  const digest = name.endsWith(MARKER_SUFFIX)
    ? name.slice(0, -MARKER_SUFFIX.length)
    : name.endsWith(MIME_SUFFIX)
      ? name.slice(0, -MIME_SUFFIX.length)
      : name;
  return SHA256_PATTERN.test(digest) ? digest : undefined;
}

function createErrorCollector(maxDetails: number): ErrorCollector {
  return {
    errors: [],
    errorCount: 0,
    add(error) {
      this.errorCount += 1;
      if (this.errors.length < maxDetails) this.errors.push(error);
    },
  };
}

function isValidJsonLine(line: string): boolean {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed);
  } catch {
    return false;
  }
}

async function readRegularFileWithoutFollowingSymlinks(path: string): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const entry = await handle.stat();
    if (!entry.isFile()) throw new Error("Path is not a regular file");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function writePrivateFileExclusive(path: string, bytes: Buffer): Promise<void> {
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function fileSizeIfRegular(fileSystem: MediaStorageFileSystem, path: string): Promise<number> {
  try {
    const entry = await fileSystem.lstat(path);
    return entry.isFile() && !entry.isSymbolicLink() ? entry.size : 0;
  } catch {
    return 0;
  }
}

function emptyCount(): MediaStorageCount {
  return { count: 0, bytes: 0 };
}

function addCount(count: MediaStorageCount, bytes: number): void {
  count.count += 1;
  count.bytes += bytes;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
