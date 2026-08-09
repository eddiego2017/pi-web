/**
 * Provider-ready images are content-addressed: the same `sha256:` reference always
 * resizes to the same bytes, so the result can be reused across turns and sessions.
 * The cache is byte-capped rather than entry-capped because a single resized image
 * can be several megabytes of base64.
 */
export interface HydratedImageValue {
  data: string;
  mimeType: string;
}

export interface HydratedImageCache {
  get(key: string): HydratedImageValue | undefined;
  set(key: string, value: HydratedImageValue): void;
  readonly byteSize: number;
  readonly entryCount: number;
}

export interface HydratedImageCacheOptions {
  maxBytes?: number;
}

export const DEFAULT_HYDRATED_IMAGE_CACHE_MAX_BYTES = 256 * 1024 * 1024;

interface CacheEntry {
  value: HydratedImageValue;
  bytes: number;
}

export function createHydratedImageCache(options: HydratedImageCacheOptions = {}): HydratedImageCache {
  const maxBytes = options.maxBytes ?? DEFAULT_HYDRATED_IMAGE_CACHE_MAX_BYTES;
  // Insertion order doubles as LRU order: least recently used first.
  const entries = new Map<string, CacheEntry>();
  let byteSize = 0;

  function drop(key: string, entry: CacheEntry): void {
    entries.delete(key);
    byteSize -= entry.bytes;
  }

  return {
    get(key: string): HydratedImageValue | undefined {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(key: string, value: HydratedImageValue): void {
      const existing = entries.get(key);
      if (existing !== undefined) drop(key, existing);
      const bytes = key.length + value.data.length + value.mimeType.length;
      // An entry larger than the whole budget would evict everything for no benefit.
      if (bytes > maxBytes) return;
      entries.set(key, { value, bytes });
      byteSize += bytes;
      for (const [oldestKey, oldest] of entries) {
        if (byteSize <= maxBytes || oldestKey === key) break;
        drop(oldestKey, oldest);
      }
    },
    get byteSize(): number {
      return byteSize;
    },
    get entryCount(): number {
      return entries.size;
    },
  };
}

/** Shared by every session: hydration results depend only on the content hash. */
export const sharedHydratedImageCache = createHydratedImageCache();
