export interface HttpByteRange {
  start: number;
  end: number;
}

export interface ParsedSingleByteRange {
  range?: HttpByteRange;
  unsatisfiable: boolean;
}

/**
 * Malformed, unsupported, and multipart ranges are ignored. Valid ranges that
 * cannot select any bytes produce an unsatisfiable result for a 416 response.
 */
export function parseSingleByteRange(header: string | undefined, size: number): ParsedSingleByteRange {
  if (header === undefined) return { unsatisfiable: false };
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(header.trim());
  if (match === null) return { unsatisfiable: false };
  const [, rawStart = "", rawEnd = ""] = match;
  if (rawStart === "" && rawEnd === "") return { unsatisfiable: false };

  if (rawStart === "") {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0 || size === 0) return { unsatisfiable: true };
    return {
      range: { start: Math.max(0, size - suffixLength), end: size - 1 },
      unsatisfiable: false,
    };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start >= size) return { unsatisfiable: true };
  const end = rawEnd === "" ? size - 1 : Number(rawEnd);
  if (!Number.isSafeInteger(end) || end < start) return { unsatisfiable: true };
  return {
    range: { start, end: Math.min(end, size - 1) },
    unsatisfiable: false,
  };
}
