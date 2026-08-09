export interface ImageMediaReference {
  ref: string;
  name: string;
  mimeType: string;
  size: number;
}

export const MEDIA_REF_PREFIX = "sha256:";
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const IMAGE_REFERENCE_PATTERN = /!\[PI WEB image: ([^\]\r\n]+)\]\((pi-web-media:sha256:[a-f0-9]{64}) "([^\s";]+) (\d+)"\)/gu;

export interface ParsedImageMediaReference extends ImageMediaReference {
  start: number;
  end: number;
}

export function mediaRefFromSha256(sha256: string): string {
  if (!SHA256_PATTERN.test(sha256)) throw new Error("Invalid media SHA-256 digest");
  return `${MEDIA_REF_PREFIX}${sha256}`;
}

export function sha256FromMediaRef(ref: string): string {
  if (!ref.startsWith(MEDIA_REF_PREFIX)) throw new Error("Invalid local media reference");
  const sha256 = ref.slice(MEDIA_REF_PREFIX.length);
  if (!SHA256_PATTERN.test(sha256)) throw new Error("Invalid local media reference");
  return sha256;
}

export function isLocalMediaRef(ref: string): boolean {
  try {
    sha256FromMediaRef(ref);
    return true;
  } catch {
    return false;
  }
}

export function imageMediaReferenceMarkdown(reference: ImageMediaReference): string {
  if (!isLocalMediaRef(reference.ref)) throw new Error("PI WEB image reference must use a local SHA-256 media reference");
  const name = reference.name.replace(/[\]\\\r\n[]+/gu, "-").trim() || "image";
  const mimeType = reference.mimeType.replace(/[\s";]+/gu, "");
  return `![PI WEB image: ${name}](pi-web-media:${reference.ref} "${mimeType} ${String(reference.size)}")`;
}

export function parseImageMediaReferences(text: string): ParsedImageMediaReference[] {
  const references: ParsedImageMediaReference[] = [];
  for (const match of text.matchAll(IMAGE_REFERENCE_PATTERN)) {
    const [raw, name, uri, mimeType, sizeText] = match;
    const start = match.index;
    const size = Number(sizeText);
    const ref = uri?.replace(/^pi-web-media:/u, "");
    if (name === undefined || ref === undefined || mimeType === undefined || !Number.isSafeInteger(size) || size < 0) continue;
    if (!isLocalMediaRef(ref)) continue;
    references.push({ ref, name, mimeType, size, start, end: start + raw.length });
  }
  return references;
}
