import { describe, expect, it } from "vitest";
import { createHydratedImageCache } from "./hydratedImageCache.js";

function entry(size: number): { data: string; mimeType: string } {
  return { data: "x".repeat(size), mimeType: "image/png" };
}

describe("hydrated image cache", () => {
  it("returns stored values by key", () => {
    const cache = createHydratedImageCache({ maxBytes: 1024 });
    cache.set("a", { data: "AAA", mimeType: "image/png" });

    expect(cache.get("a")).toEqual({ data: "AAA", mimeType: "image/png" });
    expect(cache.get("missing")).toBeUndefined();
  });

  it("evicts the least recently used entry once the byte budget is exceeded", () => {
    const cache = createHydratedImageCache({ maxBytes: 240 });
    cache.set("a", entry(100));
    cache.set("b", entry(100));
    expect(cache.entryCount).toBe(2);

    cache.get("a");
    cache.set("c", entry(100));

    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBeDefined();
    expect(cache.get("c")).toBeDefined();
    expect(cache.byteSize).toBeLessThanOrEqual(240);
  });

  it("replaces an existing key without double counting its bytes", () => {
    const cache = createHydratedImageCache({ maxBytes: 1024 });
    cache.set("a", entry(100));
    const afterFirst = cache.byteSize;
    cache.set("a", entry(100));

    expect(cache.byteSize).toBe(afterFirst);
    expect(cache.entryCount).toBe(1);
  });

  it("refuses entries larger than the whole budget instead of clearing the cache", () => {
    const cache = createHydratedImageCache({ maxBytes: 200 });
    cache.set("a", entry(100));
    cache.set("huge", entry(1000));

    expect(cache.get("huge")).toBeUndefined();
    expect(cache.get("a")).toBeDefined();
  });
});
