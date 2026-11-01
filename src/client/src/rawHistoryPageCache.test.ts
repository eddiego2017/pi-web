import { describe, expect, it } from "vitest";
import type { RawMessagePage } from "./chatHistoryCache";
import { approximatePageBytes, BoundedRawHistoryPages } from "./rawHistoryPageCache";

function page(messageCount: number): RawMessagePage {
  return { start: 0, total: messageCount, messages: Array.from({ length: messageCount }, (_value, index) => ({ role: "user", content: `message ${String(index)}` })) };
}

const fixedBytes = (bytes: number) => () => bytes;

describe("BoundedRawHistoryPages", () => {
  it("evicts the least recently used session when the session limit is exceeded", () => {
    const cache = new BoundedRawHistoryPages(1_000_000, 2, fixedBytes(10));
    cache.set("s1", page(1));
    cache.set("s2", page(1));
    cache.get("s1");
    cache.set("s3", page(1));
    expect(cache.get("s2")).toBeUndefined();
    expect(cache.get("s1")).toBeDefined();
    expect(cache.get("s3")).toBeDefined();
  });

  it("evicts older sessions when the byte budget is exceeded", () => {
    const cache = new BoundedRawHistoryPages(250, 100, fixedBytes(100));
    cache.set("s1", page(1));
    cache.set("s2", page(1));
    cache.set("s3", page(1));
    expect(cache.size).toBe(2);
    expect(cache.get("s1")).toBeUndefined();
  });

  it("releases retained bytes when a session is overwritten or deleted", () => {
    const cache = new BoundedRawHistoryPages(250, 100, fixedBytes(100));
    cache.set("s1", page(1));
    cache.set("s1", page(2));
    cache.set("s2", page(1));
    cache.delete("s2");
    cache.set("s3", page(1));
    cache.set("s4", page(1));
    expect(cache.get("s1")).toBeUndefined();
    expect(cache.get("s3")).toBeDefined();
    expect(cache.get("s4")).toBeDefined();
  });

  it("retains a just-written session that alone exceeds the byte budget", () => {
    const cache = new BoundedRawHistoryPages(100, 10, fixedBytes(5_000));
    cache.set("s1", page(1));
    expect(cache.get("s1")).toBeDefined();
  });

  it("measures pages by serialized message size", () => {
    expect(approximatePageBytes(page(2))).toBe(JSON.stringify(page(2).messages).length);
  });

  it("falls back to message count when a transcript cannot be serialized", () => {
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    expect(approximatePageBytes({ start: 0, total: 1, messages: [circular] })).toBe(1);
  });
});
