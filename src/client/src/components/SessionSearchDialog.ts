import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { customElement, property, query, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import type { SessionSearchMatch, SessionSearchMatchRange, SessionSearchResponse, SessionSearchResult, SessionSearchStreamEvent } from "../api";
import { defaultSelectedSessionKey, nextSelectedSessionKey, selectedSessionResult, sessionResultKey } from "../sessionSearchView";
import { titleSearchStatusText } from "../sessionSearchStatus";
import { scrollWhenSelected } from "./scrollWhenSelected";
import { stylesheetIntegrationCapability } from "../plugins/styles";
import { uiDialogStyles, uiSelectionStyles } from "./ui/dialogStyles";
import { keyboardEventOriginatesFromNativeActivationControl } from "./keyboardEventTarget";
import "./ModalSurface";

export type SessionSearchMode = "title" | "fullText";
export type SessionSearchScope = "workspace" | "all";

export interface SessionSearchStreamHandle {
  promise: Promise<void>;
  abort(): void;
}

export interface SessionTitleSearchHandle {
  promise: Promise<void>;
  abort(): void;
}

const SEARCH_DEBOUNCE_MS = 250;
export const TITLE_RESULTS_PAGE_SIZE = 50;

/**
 * Global session finder. Title mode is a lightweight quick switcher with
 * recent sessions and fuzzy title matches; full-text mode streams transcript
 * matches with highlighted snippets.
 */
@customElement("session-search-dialog")
export class SessionSearchDialog extends LitElement {
  constructor() {
    super();
    stylesheetIntegrationCapability.createController(this);
  }

  /** Starts one streamed full-text search; owned by the host so this component stays transport-free. */
  @property({ attribute: false }) performSearch?: (query: string, scope: SessionSearchScope, onEvent: (event: SessionSearchStreamEvent) => void) => SessionSearchStreamHandle;
  /** Starts one incremental title/recent-session query. */
  @property({ attribute: false }) performTitleSearch?: (query: string, scope: SessionSearchScope, onUpdate: (response: SessionSearchResponse, scannedCount: number) => void) => SessionTitleSearchHandle;
  @property({ attribute: false }) onOpenSession?: (result: SessionSearchResult) => void;
  @property({ attribute: false }) onCancel?: () => void;
  /** Hides the scope picker when the host has no workspace selected. */
  @property({ type: Boolean }) canScopeToWorkspace = false;
  /** Label describing the workspace scope option (e.g. project name). */
  @property({ type: String }) workspaceScopeLabel = "This project";

  @query("input.search") private searchInput?: HTMLInputElement;
  @state() private queryText = "";
  @state() private mode: SessionSearchMode = "title";
  @state() private scope: SessionSearchScope = "workspace";
  @state() private response: SessionSearchResponse | undefined;
  @state() private searching = false;
  @state() private error = "";
  @state() private selectedKey: string | undefined;
  @state() private scannedCount = 0;
  @state() private visibleTitleResults = TITLE_RESULTS_PAGE_SIZE;

  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private activeSearch: { abort(): void } | undefined;
  private searchSeq = 0;

  override connectedCallback(): void {
    super.connectedCallback();
    if (!this.canScopeToWorkspace) this.scope = "all";
  }

  override disconnectedCallback(): void {
    this.clearDebounce();
    this.searchSeq += 1;
    this.abortActiveSearch();
    super.disconnectedCallback();
  }

  override firstUpdated(): void {
    this.runSearchNow();
  }

  override render(): TemplateResult {
    return html`
      <modal-surface .onClose=${this.onCancel} .initialFocus=${"input.search"} .label=${"Find session"} @keydown=${(event: KeyboardEvent) => { this.handleKeyDown(event); }}>
        <div class="dialog-content">
          <header class="ui-dialog-header">
            <input class="search ui-dialog-search" aria-label=${this.searchInputLabel()} placeholder=${this.searchPlaceholder()} .value=${this.queryText} @input=${(event: Event) => { this.handleQueryInput(event); }}>
            <button class="close-button ui-button ui-button--icon" title="Close" aria-label="Close session finder" @click=${() => this.onCancel?.()}>×</button>
          </header>
          <div class="controls">
            <div class="mode-toggle" role="radiogroup" aria-label="Search mode">
              ${this.renderModeOption("title", "Titles")}
              ${this.renderModeOption("fullText", "Full text")}
            </div>
            ${this.renderScopePicker()}
          </div>
          ${this.renderBody()}
          <footer>${this.renderFooter()}</footer>
        </div>
      </modal-surface>
    `;
  }

  private renderModeOption(mode: SessionSearchMode, label: string): TemplateResult {
    return html`
      <label class=${this.mode === mode ? "mode-option active" : "mode-option"}>
        <input type="radio" name="mode" .checked=${this.mode === mode} @change=${() => { this.setMode(mode); }}>
        <span>${label}</span>
      </label>
    `;
  }

  private renderScopePicker(): TemplateResult | typeof nothing {
    if (!this.canScopeToWorkspace) return nothing;
    return html`
      <label class="scope-picker">
        <span class="visually-hidden">Search scope</span>
        <select class="ui-select" aria-label="Search scope" .value=${this.scope} @change=${(event: Event) => { this.handleScopeChange(event); }}>
          <option value="workspace">${this.workspaceScopeLabel}</option>
          <option value="all">All projects</option>
        </select>
      </label>
    `;
  }

  private renderBody(): TemplateResult {
    if (this.error !== "") return html`<div class="body-message error">${this.error}</div>`;
    if (this.mode === "fullText" && this.queryText.trim() === "") return html`<div class="body-message">Type to search user and assistant messages.</div>`;
    if (this.response === undefined) return html`<div class="body-message">${this.searchStatusText()}</div>`;
    const results = this.response.results;
    if (results.length === 0) return this.renderNoResults();
    const visibleResults = this.visibleResults();
    const selectedKey = this.effectiveSelectedKey();
    return html`
      <div class=${this.mode === "title" ? "results title-results" : "results full-text-results"} role="listbox" aria-label=${this.mode === "title" ? "Matching session titles" : "Matching session messages"}>
        ${this.mode === "title" && this.queryText.trim() === "" ? html`<div class="results-label">Recent</div>` : nothing}
        ${repeat(visibleResults, sessionResultKey, (result) => this.renderResult(result, sessionResultKey(result) === selectedKey))}
        ${this.renderLoadMore()}
      </div>
    `;
  }

  private visibleResults(): SessionSearchResult[] {
    return visibleSessionSearchResults(this.mode, this.response?.results ?? [], this.visibleTitleResults);
  }

  private renderLoadMore(): TemplateResult | typeof nothing {
    if (this.mode !== "title" || this.response === undefined || this.visibleTitleResults >= this.response.results.length) return nothing;
    const remaining = this.response.results.length - this.visibleTitleResults;
    const nextCount = Math.min(TITLE_RESULTS_PAGE_SIZE, remaining);
    return html`
      <div class="load-more-row">
        <button class="load-more ui-button ui-button--action" @click=${() => { this.visibleTitleResults = nextTitleResultsLimit(this.visibleTitleResults, this.response?.results.length ?? 0); }}>
          Load ${nextCount} more <span>· ${remaining} remaining</span>
        </button>
      </div>
    `;
  }

  private renderNoResults(): TemplateResult {
    if (this.searching) return html`<div class="body-message">${this.searchStatusText()}</div>`;
    const query = this.queryText.trim();
    const noun = this.mode === "title" ? "session titles" : "messages";
    const alternative = this.mode === "title" ? "fullText" : "title";
    const alternativeLabel = this.mode === "title" ? "Search full text instead" : "Search titles instead";
    return html`
      <div class="body-message no-results">
        <span>No ${noun} match “${query}”.</span>
        <button class="ui-button ui-button--action" @click=${() => { this.setMode(alternative); }}> ${alternativeLabel}</button>
      </div>
    `;
  }

  private renderResult(result: SessionSearchResult, selected: boolean): TemplateResult {
    const key = sessionResultKey(result);
    return html`
      <button
        class=${selected ? "result ui-button ui-selection-option selected" : "result ui-button ui-selection-option"}
        role="option"
        aria-selected=${selected ? "true" : "false"}
        ${scrollWhenSelected(selected, key)}
        @click=${() => { this.openResult(result); }}
        @mousemove=${() => { this.selectedKey = key; }}
        @focus=${() => { this.selectedKey = key; }}
      >
        ${this.mode === "title" ? this.renderTitleResult(result) : this.renderFullTextResult(result)}
      </button>
    `;
  }

  private renderTitleResult(result: SessionSearchResult): TemplateResult {
    return html`
      <div class="result-header title-result-header">
        <span class="result-title">${highlightedText(sessionTitle(result), result.titleRanges ?? [])}</span>
        ${result.session.archived === true ? html`<span class="result-archived">archived</span>` : null}
        <span class="result-time">${relativeTime(result.session.modified)}</span>
      </div>
      <div class="title-result-meta">
        ${this.scope === "all" ? html`<span class="result-project" title=${result.session.cwd}>${projectLabel(result.session.cwd)}</span>` : nothing}
        ${this.scope === "all" ? html`<span aria-hidden="true">·</span>` : nothing}
        <span>${result.session.messageCount.toLocaleString()} ${result.session.messageCount === 1 ? "message" : "messages"}</span>
      </div>
    `;
  }

  private renderFullTextResult(result: SessionSearchResult): TemplateResult {
    return html`
      <div class="result-header">
        ${this.scope === "all" ? html`<span class="result-project" title=${result.session.cwd}>${projectLabel(result.session.cwd)}</span>` : null}
        <span class="result-title">${sessionTitle(result)}</span>
        ${result.session.archived === true ? html`<span class="result-archived">archived</span>` : null}
        <span class="result-time">${relativeTime(result.session.modified)}</span>
      </div>
      ${result.matches.map((match) => this.renderMatch(match))}
      ${result.totalMatches > result.matches.length ? html`<div class="result-more">+${result.totalMatches - result.matches.length} more matches</div>` : null}
    `;
  }

  private renderMatch(match: SessionSearchMatch): TemplateResult {
    return html`
      <div class="match">
        <span class="match-branch" title=${match.onCurrentPath ? "" : "On another branch of this session"}>${match.onCurrentPath ? "" : "⑂"}</span>
        <span class="match-snippet">${highlightedSnippet(match)}</span>
      </div>
    `;
  }

  private renderFooter(): TemplateResult {
    return html`
      <span class="footer-summary">${this.searchSummary()}</span>
      <span class="footer-keys">↑↓ navigate · ⏎ open · esc close</span>
    `;
  }

  private searchPlaceholder(): string {
    return this.mode === "title" ? "Search session titles…" : "Search messages…";
  }

  private searchInputLabel(): string {
    return this.mode === "title" ? "Search session titles" : "Search session messages";
  }

  private handleQueryInput(event: Event): void {
    if (!(event.target instanceof HTMLInputElement)) return;
    this.queryText = event.target.value;
    this.clearResultsForQueryChange();
    this.scheduleSearch();
  }

  private clearResultsForQueryChange(): void {
    this.searchSeq += 1;
    this.abortActiveSearch();
    Object.assign(this, clearedSessionSearchState());
  }

  private setMode(mode: SessionSearchMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.clearResultsForQueryChange();
    this.runSearchNow();
    this.searchInput?.focus();
  }

  private handleScopeChange(event: Event): void {
    if (!(event.target instanceof HTMLSelectElement)) return;
    if (event.target.value === "workspace" || event.target.value === "all") this.setScope(event.target.value);
  }

  private setScope(scope: SessionSearchScope): void {
    if (this.scope === scope) return;
    this.scope = scope;
    this.clearResultsForQueryChange();
    this.runSearchNow();
    this.searchInput?.focus();
  }

  private scheduleSearch(): void {
    this.clearDebounce();
    if (this.mode === "fullText" && this.queryText.trim() === "") {
      this.searchSeq += 1;
      this.abortActiveSearch();
      this.response = undefined;
      this.searching = false;
      this.error = "";
      this.selectedKey = undefined;
      this.scannedCount = 0;
      this.visibleTitleResults = TITLE_RESULTS_PAGE_SIZE;
      return;
    }
    this.debounceTimer = setTimeout(() => { this.runSearchNow(); }, SEARCH_DEBOUNCE_MS);
  }

  private runSearchNow(): void {
    this.clearDebounce();
    if (this.mode === "title") this.runTitleSearch();
    else this.runFullTextSearch();
  }

  private runTitleSearch(): void {
    if (this.performTitleSearch === undefined) return;
    const seq = ++this.searchSeq;
    this.abortActiveSearch();
    this.searching = true;
    this.error = "";
    this.scannedCount = 0;
    const applyResponse = (response: SessionSearchResponse, scannedCount: number) => {
      if (seq !== this.searchSeq) return;
      this.scannedCount = scannedCount;
      this.response = response;
      this.reconcileSelection(response);
    };
    const handle = this.performTitleSearch(this.queryText.trim(), this.scope, applyResponse);
    this.activeSearch = handle;
    handle.promise
      .then(() => {
        if (seq !== this.searchSeq) return;
        this.searching = false;
      })
      .catch((error: unknown) => {
        if (seq !== this.searchSeq || isAbortError(error)) return;
        this.searching = false;
        this.error = error instanceof Error ? error.message : String(error);
      });
  }

  private runFullTextSearch(): void {
    const query = this.queryText.trim();
    if (query === "" || this.performSearch === undefined) return;
    const seq = ++this.searchSeq;
    this.abortActiveSearch();
    const results: SessionSearchResult[] = [];
    let truncated = false;
    this.searching = true;
    this.error = "";
    this.scannedCount = 0;
    this.response = { results: [], truncated: false };
    const applyResponse = () => {
      this.response = { results: [...results], truncated };
      this.reconcileSelection(this.response);
    };
    const handle = this.performSearch(query, this.scope, (event) => {
      if (seq !== this.searchSeq) return;
      if (event.type === "result") {
        results.push(event.result);
        this.scannedCount = event.scannedCount;
        applyResponse();
        return;
      }
      if (event.type === "progress") {
        this.scannedCount = event.scannedCount;
        return;
      }
      if (event.type === "done") {
        truncated = event.truncated;
        this.scannedCount = event.scannedCount;
        this.searching = false;
        applyResponse();
        return;
      }
      this.searching = false;
      this.error = event.error;
    });
    this.activeSearch = handle;
    handle.promise
      .then(() => {
        if (seq !== this.searchSeq) return;
        this.searching = false;
        applyResponse();
      })
      .catch((error: unknown) => {
        if (seq !== this.searchSeq || isAbortError(error)) return;
        this.searching = false;
        this.error = error instanceof Error ? error.message : String(error);
      });
  }

  private reconcileSelection(response: SessionSearchResponse): void {
    const visibleResults = visibleSessionSearchResults(this.mode, response.results, this.visibleTitleResults);
    const keys = new Set(visibleResults.map(sessionResultKey));
    if (this.selectedKey === undefined || !keys.has(this.selectedKey)) this.selectedKey = defaultSelectedSessionKey(visibleResults);
  }

  private effectiveSelectedKey(): string | undefined {
    return this.selectedKey ?? defaultSelectedSessionKey(this.response?.results ?? []);
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (event.composedPath().some((target) => target instanceof HTMLSelectElement
      || (target instanceof HTMLInputElement && target.type === "radio"))) return;
    if (event.key === "Enter" && keyboardEventOriginatesFromNativeActivationControl(event)) return;
    const results = this.visibleResults();
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      this.selectedKey = nextSelectedSessionKey(results, this.effectiveSelectedKey(), event.key === "ArrowDown" ? "down" : "up");
      return;
    }
    if (event.key === "Enter") {
      const selected = selectedSessionResult(results, this.effectiveSelectedKey());
      if (selected !== undefined) {
        event.preventDefault();
        this.openResult(selected);
      }
    }
  }

  private openResult(result: SessionSearchResult): void {
    this.onOpenSession?.(result);
  }

  private searchStatusText(): string {
    if (this.mode === "title") return titleSearchStatusText(this.queryText, this.scannedCount);
    return this.scannedCount > 0 ? `Searching… scanned ${this.scannedCountText()}` : "Searching…";
  }

  private searchSummary(): string {
    const results = this.response?.results ?? [];
    if (this.response === undefined) return "";
    const sessions = `${String(results.length)}${this.response.truncated ? "+" : ""} ${results.length === 1 ? "session" : "sessions"}`;
    if (this.mode === "title") {
      const shown = Math.min(this.visibleTitleResults, results.length);
      const visible = shown < results.length ? ` · showing ${shown.toLocaleString()}` : "";
      const scanned = this.scannedCount > 0 ? ` · scanned ${this.scannedCountText()} files` : "";
      return `${sessions}${visible}${scanned}${this.searching ? " · searching…" : ""}`;
    }
    const scanned = this.scannedCount > 0 ? ` · scanned ${this.scannedCountText()}` : "";
    return `${sessions}${scanned}${this.searching ? " · searching…" : ""}`;
  }

  private scannedCountText(): string {
    return this.scannedCount.toLocaleString();
  }

  private abortActiveSearch(): void {
    this.activeSearch?.abort();
    this.activeSearch = undefined;
  }

  private clearDebounce(): void {
    if (this.debounceTimer !== undefined) clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
  }

  static override styles = [uiDialogStyles, uiSelectionStyles, css`
    :host { color: var(--pi-text); font: 14px system-ui, sans-serif; --modal-surface-place-items: start center; --modal-surface-backdrop-padding: min(12dvh, 90px) 20px max(20px, env(safe-area-inset-bottom)); --modal-surface-width: min(720px, 100%); --modal-surface-min-height: min(420px, calc(100dvh - min(12dvh, 90px) - max(20px, env(safe-area-inset-bottom)))); --modal-surface-max-height: min(640px, calc(100dvh - min(12dvh, 90px) - max(20px, env(safe-area-inset-bottom)))); }
    .dialog-content { display: flex; flex: 1 1 auto; min-height: 0; flex-direction: column; }
    header { display: grid; grid-template-columns: 1fr auto; gap: 8px; padding: 10px; border-bottom: 1px solid var(--pi-border); }
    input.search { min-width: 0; border: 0; background: transparent; color: var(--pi-text); font: var(--pi-control-font-size, 16px) var(--pi-control-font-family, system-ui, sans-serif); padding: 8px; }
    input.search::placeholder { color: var(--pi-dim); }
    .close-button { border: 0; background: transparent; color: var(--pi-muted); cursor: pointer; font-size: 22px; padding: 2px 8px; }
    .controls { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 12px; border-bottom: 1px solid var(--pi-border-muted); }
    .mode-toggle { display: inline-grid; grid-template-columns: repeat(2, minmax(86px, 1fr)); border: 1px solid var(--pi-border); border-radius: 8px; background: color-mix(in srgb, var(--pi-bg) 84%, var(--pi-border)); padding: 2px; }
    .mode-option { display: grid; place-items: center; border-radius: 6px; padding: 5px 12px; color: var(--pi-muted); font-size: 12px; cursor: pointer; }
    .mode-option:focus-within { outline: 2px solid var(--pi-accent); outline-offset: -2px; }
    .mode-option.active { background: var(--pi-selection-bg); color: var(--pi-accent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--pi-accent) 42%, transparent); }
    .mode-option input { position: absolute; width: 1px; height: 1px; margin: -1px; clip-path: inset(50%); overflow: hidden; }
    .scope-picker select { max-width: 220px; border: 1px solid var(--pi-border); border-radius: 7px; background: var(--pi-bg); color: var(--pi-muted); padding: 5px 28px 5px 9px; font: inherit; font-size: 12px; cursor: pointer; }
    .visually-hidden { position: absolute; width: 1px; height: 1px; margin: -1px; clip-path: inset(50%); overflow: hidden; }
    .body-message { flex: 1 1 auto; display: grid; place-content: center; padding: 24px; color: var(--pi-muted); text-align: center; }
    .body-message.error { color: var(--pi-danger); }
    .no-results { gap: 12px; }
    .no-results button { justify-self: center; border: 1px solid var(--pi-border); border-radius: 7px; background: transparent; color: var(--pi-accent); padding: 6px 10px; cursor: pointer; }
    .results { flex: 1 1 auto; min-height: 0; overflow: auto; }
    .results-label { padding: 10px 12px 5px; color: var(--pi-dim); font-size: 11px; font-weight: 600; letter-spacing: .08em; text-transform: uppercase; }
    .load-more-row { display: grid; place-items: center; padding: 12px; }
    .load-more { border: 1px solid var(--pi-border); border-radius: 8px; background: transparent; color: var(--pi-accent); padding: 7px 14px; font: inherit; cursor: pointer; }
    .load-more:hover { background: var(--pi-selection-bg); }
    .load-more span { color: var(--pi-dim); font-size: 12px; }
    .result { display: block; width: 100%; box-sizing: border-box; border: 0; border-bottom: 1px solid var(--pi-border-muted); background: transparent; color: var(--pi-text); padding: 10px 12px; font: inherit; text-align: left; cursor: pointer; }
    .title-results .result { min-height: 56px; padding-block: 8px; }
    .result.selected, .result:hover { background: var(--pi-selection-bg); }
    .result-header { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
    .result-project { flex: none; max-width: 34%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--pi-purple); font-size: 12px; }
    .result-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
    .result-title mark, .match-snippet mark { background: color-mix(in srgb, var(--pi-warning) 32%, transparent); color: var(--pi-text); border-radius: 3px; padding: 0 1px; }
    .result-archived { flex: none; border: 1px solid var(--pi-border); border-radius: 999px; padding: 0 7px; color: var(--pi-warning); font-size: 11px; }
    .result-time { flex: none; color: var(--pi-dim); font-size: 12px; }
    .title-result-meta { display: flex; gap: 6px; min-width: 0; margin-top: 4px; color: var(--pi-dim); font-size: 12px; }
    .title-result-meta .result-project { max-width: 45%; }
    .match { display: flex; gap: 4px; min-width: 0; margin-top: 3px; padding-left: 8px; }
    .match-branch { flex: none; width: 14px; color: var(--pi-warning); font-size: 12px; }
    .match-snippet { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--pi-muted); font-size: 13px; }
    .result-more { margin-top: 3px; padding-left: 26px; color: var(--pi-dim); font-size: 12px; }
    footer { display: flex; justify-content: space-between; gap: 10px; padding: 8px 12px; border-top: 1px solid var(--pi-border); color: var(--pi-dim); font-size: 12px; }
    .footer-keys { white-space: nowrap; }
    @media (max-width: 760px) {
      :host { --modal-surface-place-items: stretch; --modal-surface-backdrop-padding: 0; --modal-surface-width: 100%; --modal-surface-min-height: 100dvh; --modal-surface-max-height: 100dvh; --modal-surface-border: 0; --modal-surface-radius: 0; }
      .controls { align-items: stretch; flex-direction: column; }
      .mode-toggle { width: 100%; box-sizing: border-box; }
      .scope-picker select { width: 100%; max-width: none; }
      .footer-keys { display: none; }
    }
  `];
}

export function clearedSessionSearchState(): {
  response: undefined;
  searching: false;
  error: "";
  selectedKey: undefined;
  scannedCount: 0;
  visibleTitleResults: number;
} {
  return {
    response: undefined,
    searching: false,
    error: "",
    selectedKey: undefined,
    scannedCount: 0,
    visibleTitleResults: TITLE_RESULTS_PAGE_SIZE,
  };
}

export function visibleSessionSearchResults(mode: SessionSearchMode, results: readonly SessionSearchResult[], visibleTitleResults: number): SessionSearchResult[] {
  return mode === "title" ? results.slice(0, visibleTitleResults) : [...results];
}

export function nextTitleResultsLimit(currentLimit: number, totalResults: number): number {
  return Math.min(totalResults, currentLimit + TITLE_RESULTS_PAGE_SIZE);
}

export function highlightedSnippet(match: Pick<SessionSearchMatch, "snippet" | "ranges">): (string | TemplateResult)[] {
  return highlightedText(match.snippet, match.ranges);
}

export function highlightedText(text: string, ranges: readonly SessionSearchMatchRange[]): (string | TemplateResult)[] {
  const parts: (string | TemplateResult)[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor || range.end > text.length || range.end <= range.start) continue;
    if (range.start > cursor) parts.push(text.slice(cursor, range.start));
    parts.push(html`<mark>${text.slice(range.start, range.end)}</mark>`);
    cursor = range.end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

export function sessionTitle(result: SessionSearchResult): string {
  const name = result.session.name?.trim();
  if (name !== undefined && name !== "") return name;
  const first = result.session.firstMessage.replace(/\s+/gu, " ").trim();
  return first === "" ? result.session.id : first;
}

export function projectLabel(cwd: string): string {
  const segments = cwd.split(/[/\\]/u).filter((segment) => segment !== "");
  return segments.at(-1) ?? cwd;
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

export function relativeTime(iso: string, now = Date.now()): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "";
  const seconds = Math.max(0, Math.floor((now - time) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${String(hours)}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${String(days)}d`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${String(months)}mo`;
  return `${String(Math.floor(months / 12))}y`;
}
