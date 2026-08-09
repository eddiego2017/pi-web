export interface HttpByteRange {
  start: number;
  end: number;
}

export interface ParsedSingleByteRange {
  range?: HttpByteRange;
  unsatisfiable: boolean;
}

export function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Parse one HTTP byte range for a representation of `size` bytes. Malformed,
 * unsupported, and multipart ranges are ignored; syntactically valid ranges
 * that cannot select any bytes are marked unsatisfiable for a 416 response.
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
