import { describe, expect, it } from "vitest";
import { parseSingleByteRange } from "./httpByteRange.js";

describe("parseSingleByteRange", () => {
  it.each([undefined, "bytes", "bytes=-", "bytes=one-two", "items=0-5", "bytes=0-5,7-9"])("ignores missing, malformed, unsupported, and multipart ranges: %s", (header) => {
    expect(parseSingleByteRange(header, 10)).toEqual({ unsatisfiable: false });
  });

  it.each([
    ["bytes=2-5", 2, 5],
    ["bytes=6-", 6, 9],
    ["bytes=-4", 6, 9],
    [" BYTES=0-1 ", 0, 1],
    ["bytes=8-99", 8, 9],
    ["bytes=-99", 0, 9],
  ] as const)("selects a single bounded, open-ended, or suffix range: %s", (header, start, end) => {
    expect(parseSingleByteRange(header, 10)).toEqual({ range: { start, end }, unsatisfiable: false });
  });

  it.each(["bytes=10-", "bytes=5-2", "bytes=-0", "bytes=9007199254740992-", "bytes=0-9007199254740992", "bytes=-9007199254740992"])("rejects unsatisfiable or unsafe numeric ranges: %s", (header) => {
    expect(parseSingleByteRange(header, 10)).toEqual({ unsatisfiable: true });
  });

  it.each(["bytes=0-", "bytes=-1"])("cannot select bytes from an empty representation: %s", (header) => {
    expect(parseSingleByteRange(header, 0)).toEqual({ unsatisfiable: true });
  });
});
