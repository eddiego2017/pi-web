import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_IMAGE_PREVIEW_BYTES } from "../../shared/workspaceFiles.js";
import { LocalCasMediaStore } from "../media/localCasMediaStore.js";
import type { MediaStore } from "../media/mediaStore.js";
import { createSendMediaToolDefinition } from "./sendMediaTool.js";

// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- test stub; the tool does not read the context.
const ctx = {} as ExtensionContext;
const workspaces: string[] = [];

async function tempWorkspace(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "pi-web-send-media-"));
  workspaces.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function executeTool(cwd: string, paths: string[], mediaStore?: MediaStore) {
  const tool = createSendMediaToolDefinition(cwd, mediaStore);
  return tool.execute("call-1", { paths }, undefined, undefined, ctx);
}

describe("createSendMediaToolDefinition", () => {
  it("persists image and audio details as durable references", async () => {
    const cwd = await tempWorkspace();
    const dataDir = await tempWorkspace();
    const store = new LocalCasMediaStore({ dataDir });
    await mkdir(join(cwd, "cards"), { recursive: true });
    await writeFile(join(cwd, "cards", "front.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(join(cwd, "cards", "audio.mp3"), Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00]));

    const result = await executeTool(cwd, ["cards/front.png", "cards/audio.mp3"], store);

    expect(result.details.media).toHaveLength(2);
    expect(result.details.media[0]).toMatchObject({ name: "front.png", kind: "image", mimeType: "image/png", size: 4 });
    expect(result.details.media[1]).toMatchObject({ name: "audio.mp3", kind: "audio", mimeType: "audio/mpeg", size: 5 });
    expect(result.details.media.every((item) => item.ref !== undefined && /^sha256:[a-f0-9]{64}$/u.test(item.ref))).toBe(true);
    expect(result.details.media.every((item) => item.path === undefined)).toBe(true);
    const audioRef = result.details.media[1]?.ref;
    if (audioRef === undefined) throw new Error("Expected durable audio reference");
    await rm(cwd, { recursive: true, force: true });
    expect(await store.fetchMedia(audioRef)).toEqual({ bytes: Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00]), kind: "audio", mimeType: "audio/mpeg" });
  });

  it("keeps workspace-path compatibility when no store is injected", async () => {
    const cwd = await tempWorkspace();
    await writeFile(join(cwd, "photo.jpg"), Buffer.from([0xff, 0xd8]));

    const result = await executeTool(cwd, [join(cwd, "photo.jpg")]);

    expect(result.details.media).toEqual([{ path: "photo.jpg", kind: "image", mimeType: "image/jpeg", size: 2 }]);
  });

  it("fails closed when either kind cannot be persisted", async () => {
    const cwd = await tempWorkspace();
    await writeFile(join(cwd, "voice.mp3"), Buffer.from("audio"));
    const store = new LocalCasMediaStore({ dataDir: await tempWorkspace(), maxAudioBytes: 2 });

    await expect(executeTool(cwd, ["voice.mp3"], store)).rejects.toThrow("Unable to persist audio media");
  });

  it("rejects paths outside the workspace", async () => {
    const cwd = await tempWorkspace();
    await expect(executeTool(cwd, ["../escape.png"])).rejects.toThrow("Path traversal is not allowed");
    await expect(executeTool(cwd, ["/etc/hostname"])).rejects.toThrow();
  });

  it("rejects symlinks that escape the workspace", async () => {
    const cwd = await tempWorkspace();
    const outside = await tempWorkspace();
    await writeFile(join(outside, "secret.png"), Buffer.from([0x89]));
    await symlink(join(outside, "secret.png"), join(cwd, "sneaky.png"));

    await expect(executeTool(cwd, ["sneaky.png"])).rejects.toThrow("Path escapes workspace");
  });

  it("rejects missing files and unsupported types", async () => {
    const cwd = await tempWorkspace();
    await writeFile(join(cwd, "notes.txt"), "hello");

    await expect(executeTool(cwd, ["missing.png"])).rejects.toThrow("Path does not exist");
    await expect(executeTool(cwd, ["notes.txt"])).rejects.toThrow("Unsupported media type");
  });

  it("rejects oversized files before reading or storing them", async () => {
    const cwd = await tempWorkspace();
    await writeFile(join(cwd, "huge.png"), "");
    await truncate(join(cwd, "huge.png"), MAX_IMAGE_PREVIEW_BYTES + 1);

    await expect(executeTool(cwd, ["huge.png"])).rejects.toThrow("too large to send");
    await expect(readFile(join(cwd, "huge.png"))).resolves.toHaveLength(MAX_IMAGE_PREVIEW_BYTES + 1);
  });
});
