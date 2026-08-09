import type { ChatMediaKind } from "../../shared/chatMedia.js";

export interface StoreMediaInput {
  kind: ChatMediaKind;
  bytes: Buffer;
  mimeType: string;
  originalName?: string | undefined;
  createdAt?: Date | undefined;
  signal?: AbortSignal | undefined;
}

export interface StoredMedia {
  ref: string;
  name: string;
  kind: ChatMediaKind;
  mimeType: string;
  size: number;
  sha256: string;
}

export interface FetchedMedia {
  bytes: Buffer;
  kind: ChatMediaKind;
  mimeType: string;
}

export type StoreImageInput = Omit<StoreMediaInput, "kind">;

export type StoredImage = Omit<StoredMedia, "kind">;

/** Provider-facing image adapter. Audio is intentionally excluded. */
export interface ProviderImageMediaStore {
  putImage(input: StoreImageInput): Promise<StoredImage>;
  fetchImage(ref: string, options?: { signal?: AbortSignal | undefined }): Promise<{ bytes: Buffer; mimeType: string }>;
}

export interface MediaStore extends ProviderImageMediaStore {
  putMedia(input: StoreMediaInput): Promise<StoredMedia>;
  fetchMedia(ref: string, options?: { signal?: AbortSignal | undefined }): Promise<FetchedMedia>;
}
