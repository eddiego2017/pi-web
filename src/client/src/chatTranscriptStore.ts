import { normalizeMessages } from "./chatMessages";
import { applyTranscriptEvent, seedStreamingSnapshot } from "./chatTranscript";
import { canMergeHistorySnapshot, mergeChatHistory, readChatHistoryCache, removeChatHistoryCache, writeChatHistoryCache, type RawMessagePage } from "./chatHistoryCache";
import { BoundedRawHistoryPages } from "./rawHistoryPageCache";
import type { ChatLine } from "./chatTypes";
import type { SessionStreamSnapshot } from "./api";
import type { SessionUiEvent } from "./sessionSocket";

export interface ChatTranscriptView {
  messages: ChatLine[];
  messagePageStart: number;
  // End offset in the raw transcript. Normalization may coalesce multiple raw
  // entries into one displayed chat message, especially tool calls/results.
  messagePageEnd: number;
  messagePageTotal: number;
}

export interface ChatHistoryCacheAdapter {
  read(sessionId: string): RawMessagePage | undefined;
  write(sessionId: string, page: RawMessagePage): void;
  remove?(sessionId: string): void;
}

const browserChatHistoryCache: ChatHistoryCacheAdapter = {
  read: readChatHistoryCache,
  write: writeChatHistoryCache,
  remove: removeChatHistoryCache,
};

const MAX_RETAINED_BYTES = 50_000_000;
const MAX_RETAINED_SESSIONS = 20;

export class ChatTranscriptStore {
  private readonly rawHistoryPages = new BoundedRawHistoryPages(MAX_RETAINED_BYTES, MAX_RETAINED_SESSIONS);
  private readonly historyRevisions = new Map<string, number>();

  constructor(private readonly cache: ChatHistoryCacheAdapter = browserChatHistoryCache) {}

  cachedView(sessionId: string): ChatTranscriptView {
    return transcriptViewFromHistory(this.rawHistoryPage(sessionId));
  }

  mergeHistory(sessionId: string, page: RawMessagePage): ChatTranscriptView {
    return this.storeHistory(sessionId, mergeChatHistory(this.rawHistoryPage(sessionId), page));
  }

  /** Recover current history by reads even when the branch-change event was missed. */
  mergeSnapshot(sessionId: string, page: RawMessagePage): ChatTranscriptView {
    const history = this.rawHistoryPage(sessionId);
    if (history !== undefined && !canMergeHistorySnapshot(history, page)) {
      // Also retire outstanding pagination reads from the abandoned projection.
      this.discard(sessionId);
      return this.storeHistory(sessionId, page);
    }
    const merged = mergeChatHistory(history, page);
    // Unlike pagination's hints, the snapshot owns this projection's count.
    return this.storeHistory(sessionId, { ...merged, total: page.total });
  }

  private storeHistory(sessionId: string, history: RawMessagePage): ChatTranscriptView {
    this.rawHistoryPages.set(sessionId, history);
    this.cache.write(sessionId, history);
    return transcriptViewFromHistory(history);
  }

  applyLiveEvent(messages: ChatLine[], event: SessionUiEvent): ChatLine[] | undefined {
    return applyTranscriptEvent(messages, event);
  }

  /** Seed join-time stream state without writing it to the raw history cache. */
  seedStreamingSnapshot(messages: ChatLine[], snapshot: SessionStreamSnapshot): ChatLine[] {
    return seedStreamingSnapshot(messages, snapshot);
  }

  /** Reads started before a branch invalidation must not repopulate its cache. */
  historyRevision(sessionId: string): number {
    return this.historyRevisions.get(sessionId) ?? 0;
  }

  discard(sessionId: string): void {
    this.historyRevisions.set(sessionId, this.historyRevision(sessionId) + 1);
    this.rawHistoryPages.delete(sessionId);
    this.cache.remove?.(sessionId);
  }

  rawHistoryPage(sessionId: string): RawMessagePage | undefined {
    const resident = this.rawHistoryPages.get(sessionId);
    if (resident !== undefined) return resident;
    const persisted = this.cache.read(sessionId);
    if (persisted !== undefined) this.rawHistoryPages.set(sessionId, persisted);
    return persisted;
  }
}

export function transcriptViewFromHistory(history: RawMessagePage | undefined): ChatTranscriptView {
  const start = history?.start ?? 0;
  return {
    messages: normalizeMessages(history?.messages ?? []),
    messagePageStart: start,
    messagePageEnd: start + (history?.messages.length ?? 0),
    messagePageTotal: history?.total ?? 0,
  };
}
