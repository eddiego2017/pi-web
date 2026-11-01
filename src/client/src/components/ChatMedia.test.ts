// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMediaItem } from "../../../shared/chatMedia";
import { ChatMedia, chatMediaSource } from "./ChatMedia";
import type { ImagePresentation } from "./ImagePresentation";

const ref = `sha256:${"a".repeat(64)}`;
const image: ChatMediaItem = { kind: "image", ref, name: "photo.png", mimeType: "image/png", size: 42 };

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllEnvs();
});

describe("chat media", () => {
  it("uses the selected machine and nested app base without requiring a workspace", () => {
    vi.stubEnv("BASE_URL", "/nested/pi-web/");
    expect(new URL(chatMediaSource(image, "remote /?") ?? "").pathname)
      .toBe(`/nested/pi-web/api/machines/remote%20%2F%3F/media/blobs/${"a".repeat(64)}`);
    expect(chatMediaSource({ ...image, ref: "https://untrusted.test/image" }, "local")).toBeUndefined();
  });

  it("only allows legacy workspace images in the matching machine context", () => {
    const workspace = { machineId: "remote", projectId: "p", workspaceId: "w", root: "/repo" };
    expect(chatMediaSource({ kind: "image", path: "a.png", mimeType: "image/png", size: 3 }, "local", workspace)).toBeUndefined();
    expect(chatMediaSource({ kind: "audio", path: "a.mp3", mimeType: "audio/mpeg", size: 3 }, "remote", workspace)).toBeUndefined();
    const source = chatMediaSource({ kind: "image", path: "a b.png", mimeType: "image/png", size: 3 }, "remote", workspace);
    expect(new URL(source ?? "").searchParams.get("path")).toBe("a b.png");
  });

  it("honors image loading policy and delegates zoom to the existing presentation", async () => {
    const element = new ChatMedia();
    element.item = image;
    element.loadingDisabled = true;
    document.body.append(element);
    await element.updateComplete;
    const presentation = element.shadowRoot?.querySelector<ImagePresentation>("pi-web-image-presentation");
    expect(presentation?.source).toBeUndefined();
    element.loadingDisabled = false;
    await element.updateComplete;
    expect(presentation?.source).toContain(`/media/blobs/${"a".repeat(64)}`);
    expect(presentation?.description).toBe("photo.png");
  });

  it("renders CAS audio with native playback controls and an accessible label", async () => {
    const element = new ChatMedia();
    element.item = { kind: "audio", ref, name: "clip.mp3", mimeType: "audio/mpeg", size: 4 };
    document.body.append(element);
    await element.updateComplete;
    const audio = element.shadowRoot?.querySelector("audio");
    expect(audio?.controls).toBe(true);
    expect(audio?.getAttribute("aria-label")).toBe("clip.mp3");
    expect(audio?.src).toContain(`/media/blobs/${"a".repeat(64)}`);
  });
});
