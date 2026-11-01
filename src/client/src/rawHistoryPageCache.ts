import type { RawMessagePage } from "./chatHistoryCache";

/** Byte- and count-bounded least-recently-used store for raw transcript pages. */
export class BoundedRawHistoryPages {
  private readonly entries = new Map<string, { page: RawMessagePage; bytes: number }>();
  private retainedBytes = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly maxSessions: number,
    private readonly measure: (page: RawMessagePage) => number = approximatePageBytes,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get(sessionId: string): RawMessagePage | undefined {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) return undefined;
    this.entries.delete(sessionId);
    this.entries.set(sessionId, entry);
    return entry.page;
  }

  set(sessionId: string, page: RawMessagePage): void {
    this.delete(sessionId);
    const bytes = this.measure(page);
    this.entries.set(sessionId, { page, bytes });
    this.retainedBytes += bytes;
    this.evictUntilWithinBudget(sessionId);
  }

  delete(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) return;
    this.entries.delete(sessionId);
    this.retainedBytes -= entry.bytes;
  }

  private evictUntilWithinBudget(protectedSessionId: string): void {
    for (const sessionId of this.entries.keys()) {
      if (this.retainedBytes <= this.maxBytes && this.entries.size <= this.maxSessions) return;
      if (sessionId === protectedSessionId) continue;
      this.delete(sessionId);
    }
  }
}

export function approximatePageBytes(page: RawMessagePage): number {
  try {
    return JSON.stringify(page.messages).length;
  } catch {
    return page.messages.length;
  }
}
