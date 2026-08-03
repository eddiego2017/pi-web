import { LitElement, css, html, type PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { MESSAGE_NAVIGATOR_PAGE_SIZE, messageNavigatorPageCount, messageNavigatorPageForPosition, messageNavigatorPageItems, type MessageNavigationEntry } from "../messageNavigator";
import "./ModalSurface";
import { scrollWhenSelected } from "./scrollWhenSelected";

@customElement("message-navigator-dialog")
export class MessageNavigatorDialog extends LitElement {
  @property({ attribute: false }) entries: MessageNavigationEntry[] = [];
  @property({ attribute: false }) currentEntry?: MessageNavigationEntry;
  @property({ attribute: false }) onPick?: (entry: MessageNavigationEntry) => void;
  @property({ attribute: false }) onClose?: () => void;
  @property({ type: Boolean }) loading = false;
  @state() private page = 1;
  @state() private selectedIndex = 0;

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (!changed.has("entries") && !changed.has("currentEntry")) return;
    const currentPosition = this.entries.findIndex((entry) => this.isCurrent(entry));
    this.selectedIndex = currentPosition >= 0 ? currentPosition : Math.max(0, this.entries.length - 1);
    this.page = messageNavigatorPageForPosition(this.selectedIndex + 1);
  }

  override render() {
    if (this.loading) return html`
      <modal-surface
        .label=${"Loading message navigator"}
        .initialFocus=${"button"}
        .onClose=${() => { this.onClose?.(); }}
      >
        <div class="loading-content">
          <strong role="status">Loading message index…</strong>
          <button type="button" @click=${() => { this.onClose?.(); }}>Close</button>
        </div>
      </modal-surface>
    `;
    const pageCount = messageNavigatorPageCount(this.entries.length);
    const pageStart = (this.page - 1) * MESSAGE_NAVIGATOR_PAGE_SIZE;
    const pageEntries = this.entries.slice(pageStart, pageStart + MESSAGE_NAVIGATOR_PAGE_SIZE);
    const from = pageEntries.at(0)?.position ?? 0;
    const to = pageEntries.at(-1)?.position ?? 0;
    return html`
      <modal-surface
        .label=${"Jump to message"}
        .initialFocus=${".message-list"}
        .onClose=${() => { this.onClose?.(); }}
      >
          <header>
            <div>
              <h1 id="message-navigator-title">Jump to message</h1>
              <p>${this.entries.length} messages <span aria-hidden="true">/</span> Page ${this.page} of ${pageCount}</p>
            </div>
            <button class="close" type="button" title="Close message navigator" aria-label="Close message navigator" @click=${() => { this.onClose?.(); }}>×</button>
          </header>
          <div class="column-head" aria-hidden="true"><span>Role</span><span>#</span><span>Preview</span><span>State</span></div>
          <div class="message-list" tabindex="0" aria-label="Messages" @keydown=${(event: KeyboardEvent) => { this.handleKeyDown(event); }}>
            ${pageEntries.map((entry) => this.renderEntry(entry))}
          </div>
          <footer>
            <span>Showing ${from}–${to} of ${this.entries.length}</span>
            <nav aria-label="Message pages">
              <button type="button" aria-label="Previous page" ?disabled=${this.page === 1} @click=${() => { this.setPage(this.page - 1); }}>‹</button>
              ${messageNavigatorPageItems(this.page, pageCount).map((item) => item === "gap"
                ? html`<span class="gap" aria-hidden="true">…</span>`
                : html`<button type="button" class=${item === this.page ? "current-page" : ""} aria-label=${`Page ${String(item)}`} aria-current=${item === this.page ? "page" : "false"} @click=${() => { this.setPage(item); }}>${item}</button>`)}
              <button type="button" aria-label="Next page" ?disabled=${this.page === pageCount} @click=${() => { this.setPage(this.page + 1); }}>›</button>
            </nav>
          </footer>
      </modal-surface>
    `;
  }

  private renderEntry(entry: MessageNavigationEntry) {
    const current = this.isCurrent(entry);
    const selectedEntry = this.entries[this.selectedIndex];
    const selected = selectedEntry?.index === entry.index && selectedEntry.projection === entry.projection;
    return html`
      <button
        type="button"
        class=${current ? "message-row current" : selected ? "message-row selected" : "message-row"}
        aria-label=${`${entry.role === "assistant" ? "Agent" : "You"} message ${String(entry.position)}${current ? ", current" : ""}: ${entry.preview}`}
        aria-current=${current ? "true" : "false"}
        ${scrollWhenSelected(selected, `${String(entry.index)}:${String(entry.projection)}`)}
        @mouseenter=${() => { this.selectedIndex = this.entries.indexOf(entry); }}
        @click=${() => { this.onPick?.(entry); }}
      >
        <strong>${entry.role === "assistant" ? "Agent" : "You"}</strong>
        <span class="number">${entry.position}</span>
        <span class="preview">${entry.preview}</span>
        <span class="state">${current ? "Current" : ""}</span>
      </button>
    `;
  }

  private isCurrent(entry: MessageNavigationEntry): boolean {
    return entry.index === this.currentEntry?.index && entry.projection === this.currentEntry.projection;
  }

  private setPage(page: number): void {
    const pageCount = messageNavigatorPageCount(this.entries.length);
    this.page = Math.max(1, Math.min(pageCount, page));
    const first = (this.page - 1) * MESSAGE_NAVIGATOR_PAGE_SIZE;
    const last = Math.min(this.entries.length - 1, first + MESSAGE_NAVIGATOR_PAGE_SIZE - 1);
    this.selectedIndex = Math.max(first, Math.min(last, this.selectedIndex));
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      this.selectedIndex = Math.max(0, Math.min(this.entries.length - 1, this.selectedIndex + delta));
      this.page = messageNavigatorPageForPosition(this.selectedIndex + 1);
      return;
    }
    if (event.key === "PageDown" || event.key === "PageUp") {
      event.preventDefault();
      this.setPage(this.page + (event.key === "PageDown" ? 1 : -1));
      return;
    }
    if (event.key !== "Enter") return;
    event.preventDefault();
    const entry = this.entries[this.selectedIndex];
    if (entry !== undefined) this.onPick?.(entry);
  }

  static override styles = css`
    :host { position: fixed; inset: 0; z-index: 40; color: var(--pi-text); font: 14px system-ui, sans-serif; --modal-surface-backdrop-padding: max(20px, env(safe-area-inset-top)) max(20px, env(safe-area-inset-right)) max(20px, env(safe-area-inset-bottom)) max(20px, env(safe-area-inset-left)); --modal-surface-width: min(710px, 100%); --modal-surface-max-height: min(780px, 100%); --modal-surface-radius: 14px; }
    modal-surface { height: 100dvh; }
    header, .column-head, .message-list, footer { flex: none; }
    .message-list { flex: 1 1 auto; }
    .loading-content { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 24px; }
    .loading-content button { padding: 8px 12px; }
    header, footer { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 20px 28px; }
    header { border-bottom: 1px solid var(--pi-border); }
    h1, p { margin: 0; }
    h1 { font-size: 20px; line-height: 1.3; }
    p, footer { color: var(--pi-muted); font-size: 12px; }
    p { margin-top: 4px; }
    .close { width: 34px; height: 34px; display: grid; place-items: center; padding: 0; font-size: 22px; }
    button { border: 1px solid var(--pi-border); border-radius: 8px; background: var(--pi-surface); color: var(--pi-text); font: inherit; cursor: pointer; }
    button:hover { background: var(--pi-surface-hover); }
    button:focus-visible { outline: 2px solid var(--pi-accent); outline-offset: 1px; }
    button:disabled { opacity: .45; cursor: not-allowed; }
    .column-head, .message-row { display: grid; grid-template-columns: 70px 40px minmax(0, 1fr) 70px; align-items: center; column-gap: 14px; }
    .column-head { margin: 0 16px; padding: 12px; border-bottom: 1px solid var(--pi-border-muted); color: var(--pi-muted); font-size: 10px; font-weight: 700; text-transform: uppercase; }
    .column-head span:nth-child(2), .number { text-align: right; }
    .column-head span:last-child { text-align: center; }
    .message-list { min-height: 0; overflow: auto; padding: 0 16px; outline: none; }
    .message-row { box-sizing: border-box; width: 100%; min-height: 49px; padding: 10px 12px; border: 1px solid transparent; border-radius: 8px; background: transparent; text-align: left; }
    .message-row:hover, .message-row.selected { background: var(--pi-surface-hover); }
    .message-row.current { border-color: var(--pi-accent); background: var(--pi-selection-bg); color: var(--pi-accent); }
    .preview { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .state { justify-self: center; min-width: 52px; border-radius: 999px; color: transparent; padding: 4px 7px; font-size: 9px; font-weight: 700; text-align: center; text-transform: uppercase; }
    .current .state { background: var(--pi-accent); color: var(--pi-bg); }
    footer { border-top: 1px solid var(--pi-border); }
    nav { display: flex; align-items: center; gap: 4px; }
    nav button, .gap { box-sizing: border-box; width: 32px; height: 32px; display: grid; place-items: center; padding: 0; border-color: transparent; background: transparent; }
    nav .current-page { border-color: var(--pi-accent); background: var(--pi-selection-bg); color: var(--pi-accent); font-weight: 700; }

    @media (max-width: 680px) {
      :host { --modal-surface-place-items: end center; --modal-surface-backdrop-padding: 0; --modal-surface-width: 100%; --modal-surface-height: min(83dvh, 720px); --modal-surface-max-height: none; --modal-surface-border: 1px solid var(--pi-border); --modal-surface-radius: 16px 16px 0 0; }
      header::before { content: ""; position: absolute; left: 50%; top: 10px; width: 48px; height: 4px; border-radius: 999px; background: var(--pi-border); transform: translateX(-50%); }
      header { position: relative; padding: 30px 20px 14px; }
      h1 { font-size: 17px; }
      .column-head { display: none; }
      .message-list { padding: 6px 12px; }
      .message-row { min-height: 54px; grid-template-columns: 54px 28px minmax(0, 1fr) auto; column-gap: 6px; padding: 8px; }
      .message-row strong, .number { align-self: start; font-size: 10px; }
      .preview { grid-column: 1 / 4; margin-top: -15px; padding-top: 18px; font-size: 10px; }
      .state { grid-column: 4; grid-row: 1; align-self: start; min-width: 48px; font-size: 8px; }
      footer { padding: 14px 20px max(14px, env(safe-area-inset-bottom)); font-size: 10px; }
      nav { gap: 2px; }
      nav .gap, nav button[aria-label^="Page"]:not(.current-page) { display: none; }
    }
  `;
}
