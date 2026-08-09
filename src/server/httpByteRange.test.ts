import { describe, expect, it } from "vitest";
import { parseSingleByteRange } from "./httpByteRange.js";

describe("parseSingleByteRange", () => {
  it("ignores missing, malformed, unsupported, and multipart ranges", () => {
    expect(parseSingleByteRange(undefined, 10)).toEqual({ unsatisfiable: false });
    expect(parseSingleByteRange("bytes", 10)).toEqual({ unsatisfiable: false });
    expect(parseSingleByteRange("bytes=-", 10)).toEqual({ unsatisfiable: false });
    expect(parseSingleByteRange("items=0-5", 10)).toEqual({ unsatisfiable: false });
    expect(parseSingleByteRange("bytes=0-5,7-9", 10)).toEqual({ unsatisfiable: false });
  });

  it("parses bounded, open-ended, and suffix ranges", () => {
    expect(parseSingleByteRange("bytes=2-5", 10)).toEqual({ range: { start: 2, end: 5 }, unsatisfiable: false });
    expect(parseSingleByteRange("bytes=6-", 10)).toEqual({ range: { start: 6, end: 9 }, unsatisfiable: false });
    expect(parseSingleByteRange("bytes=-4", 10)).toEqual({ range: { start: 6, end: 9 }, unsatisfiable: false });
    expect(parseSingleByteRange("BYTES=0-1", 10)).toEqual({ range: { start: 0, end: 1 }, unsatisfiable: false });
  });

  it("clamps ranges to the representation", () => {
    expect(parseSingleByteRange("bytes=8-99", 10)).toEqual({ range: { start: 8, end: 9 }, unsatisfiable: false });
    expect(parseSingleByteRange("bytes=-99", 10)).toEqual({ range: { start: 0, end: 9 }, unsatisfiable: false });
  });

  it("flags syntactically valid unsatisfiable ranges", () => {
    expect(parseSingleByteRange("bytes=10-", 10)).toEqual({ unsatisfiable: true });
    expect(parseSingleByteRange("bytes=5-2", 10)).toEqual({ unsatisfiable: true });
    expect(parseSingleByteRange("bytes=-0", 10)).toEqual({ unsatisfiable: true });
    expect(parseSingleByteRange("bytes=0-", 0)).toEqual({ unsatisfiable: true });
  });
});
