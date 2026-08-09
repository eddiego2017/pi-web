import { describe, expect, it } from "vitest";
import type { AppUrlContext } from "../appUrl";
import { mediaBlobUrl } from "./urls";

const nestedContext: AppUrlContext = {
  viteBaseUrl: "./",
  documentBaseUrl: "https://pi.example.test/test/ai/",
};

describe("mediaBlobUrl", () => {
  it("resolves and encodes a machine-scoped reference within a nested deployment", () => {
    expect(mediaBlobUrl(`sha256:${"a".repeat(64)}`, "remote a", nestedContext))
      .toBe(`https://pi.example.test/test/ai/api/machines/remote%20a/media/blobs/${"a".repeat(64)}`);
  });

  it("rejects invalid local media references", () => {
    expect(mediaBlobUrl("not-a-local-ref", "remote a", nestedContext)).toBeUndefined();
  });
});
