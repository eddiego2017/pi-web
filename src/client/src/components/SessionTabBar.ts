import { LitElement, css, html, type PropertyValues } from "lit";
import { customElement, property, query, state } from "lit/decorators.js";
import type { SessionActivity, SessionStatus } from "../api";
import { appTabContext, appTabLabel, appTabSignal, type AppTab } from "../openSessionTabs";

@customElement("session-tab-bar")
export class SessionTabBar extends LitElement {
  @property({ attribute: false }) tabs: AppTab[] = [];
  @property() activeTabId = "";
  @property() currentMachineId = "local";
  @property({ attribute: false }) statuses: Record<string, SessionStatus> = {};
  @property({ attribute: false }) activities: Record<string, SessionActivity> = {};
  @property({ attribute: false }) sending: Record<string, true> = {};
  @property({ attribute: false }) onSelect?: (tab: AppTab) => void;
  @property({ attribute: false }) onClose?: (tab: AppTab) => void;
  @property({ attribute: false }) onShowAll?: () => void;
  @property({ attribute: false }) onNewTab?: () => void;
  @query(".tabs") private tabScroller?: HTMLElement | null;
  @state() private canScrollLeft = false;
  @state() private canScrollRight = false;

  private observedTabScroller: HTMLElement | undefined;
  private tabScrollerResizeObserver: ResizeObserver | undefined;

  override firstUpdated(): void {
    this.observeTabScroller();
    this.updateScrollState();
  }

  protected override updated(changed: PropertyValues<this>): void {
    this.observeTabScroller();
    this.updateScrollState();
    if (changed.has("activeTabId") || changed.has("tabs")) this.scrollActiveTabIntoView();
  }

  override disconnectedCallback(): void {
    this.tabScrollerResizeObserver?.disconnect();
    this.tabScrollerResizeObserver = undefined;
    this.observedTabScroller = undefined;
    super.disconnectedCallback();
  }

  override render() {
    const showMachine = new Set(this.tabs.map((tab) => tab.machineId)).size > 1;
    const showScrollControls = this.canScrollLeft || this.canScrollRight;
    return html`
      <nav aria-label="Open tabs">
        ${showScrollControls ? this.renderScrollButton("left", this.canScrollLeft) : null}
        <div id="session-tabs" class="tabs" @scroll=${this.onTabScroll} @wheel=${this.onTabWheel}>
          ${this.tabs.length === 0 ? html`<span class="empty">No open tabs</span>` : this.tabs.map((tab) => {
            const active = tab.id === this.activeTabId;
            const sessionId = tab.sessionId;
            const signal = sessionId !== undefined && tab.machineId === this.currentMachineId
              ? appTabSignal(this.statuses[sessionId], this.activities[sessionId], this.sending[sessionId] === true)
              : undefined;
            const label = appTabLabel(tab);
            const context = appTabContext(tab, showMachine);
            const title = [label, context, tab.unavailable === true ? "Unavailable" : undefined].filter((part) => part !== undefined && part !== "").join(" — ");
            return html`
              <div class=${`tab ${active ? "selected" : ""} ${tab.unavailable === true ? "unavailable" : ""}`} data-tab-id=${tab.id} title=${title}>
                <button class="tab-main" aria-current=${active ? "page" : "false"} @click=${() => { this.onSelect?.(tab); }}>
                  ${signal === undefined ? null : html`<span class=${`signal ${signal}`} aria-label=${signalLabel(signal)} title=${signalLabel(signal)}></span>`}
                  ${tab.unavailable === true ? html`<span class="signal unavailable" aria-label="Session unavailable" title="Session unavailable"></span>` : null}
                  <span class="label" dir="auto">${label}</span>
                </button>
                <button class="close" title=${`Close ${label} tab`} aria-label=${`Close ${label} tab`} @click=${() => { this.onClose?.(tab); }}>×</button>
              </div>
            `;
          })}
        </div>
        ${showScrollControls ? this.renderScrollButton("right", this.canScrollRight) : null}
        <div class="actions">
          <button class="icon-button" title="Switch tabs" aria-label="Switch tabs" @click=${() => { this.onShowAll?.(); }}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="4" width="13" height="13" rx="2"></rect><rect x="4" y="7" width="13" height="13" rx="2"></rect></svg>
            ${this.tabs.length > 1 ? html`<span class="count">${this.tabs.length}</span>` : null}
          </button>
          <button class="icon-button" title="New tab" aria-label="New tab" @click=${() => { this.onNewTab?.(); }}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"></path></svg>
          </button>
        </div>
      </nav>
    `;
  }

  private renderScrollButton(direction: "left" | "right", enabled: boolean) {
    const label = `Scroll tabs ${direction}`;
    return html`
      <button type="button" class=${`scroll-button ${direction}`} title=${label} aria-label=${label} aria-controls="session-tabs" ?disabled=${!enabled} @click=${() => { this.scrollTabs(direction); }}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d=${direction === "left" ? "m15 18-6-6 6-6" : "m9 18 6-6-6-6"}></path></svg>
      </button>
    `;
  }

  private scrollTabs(direction: "left" | "right"): void {
    const scroller = this.tabScrollerElement();
    if (scroller === undefined) return;
    const distance = Math.max(120, Math.round(scroller.clientWidth * 0.75));
    scroller.scrollBy({ left: direction === "left" ? -distance : distance, behavior: "smooth" });
  }

  private observeTabScroller(): void {
    const scroller = this.tabScrollerElement();
    if (this.observedTabScroller === scroller) return;
    this.tabScrollerResizeObserver?.disconnect();
    this.observedTabScroller = scroller;
    this.tabScrollerResizeObserver = undefined;
    if (scroller === undefined || typeof ResizeObserver === "undefined") return;
    this.tabScrollerResizeObserver = new ResizeObserver(() => {
      this.updateScrollState();
    });
    this.tabScrollerResizeObserver.observe(scroller);
  }

  private updateScrollState(): void {
    const state = sessionTabScrollState(this.tabScrollerElement());
    if (this.canScrollLeft !== state.canScrollLeft) this.canScrollLeft = state.canScrollLeft;
    if (this.canScrollRight !== state.canScrollRight) this.canScrollRight = state.canScrollRight;
  }

  private tabScrollerElement(): HTMLElement | undefined {
    const scroller = this.tabScroller;
    return scroller instanceof HTMLElement ? scroller : undefined;
  }

  private readonly onTabScroll = () => {
    this.updateScrollState();
  };

  private readonly onTabWheel = (event: WheelEvent) => {
    const scroller = this.tabScrollerElement();
    if (scroller !== undefined && scrollSessionTabsWithWheel(scroller, event)) this.updateScrollState();
  };

  private scrollActiveTabIntoView(): void {
    void this.updateComplete.then(() => {
      const active = this.tabScrollerElement()?.querySelector<HTMLElement>(".tab.selected");
      active?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }

  static override styles = css`
    :host { position: relative; z-index: 10; display: block; flex: 0 0 auto; min-width: 0; border-bottom: 1px solid var(--pi-border); background: var(--pi-bg); color: var(--pi-text); font: 13px system-ui, sans-serif; }
    nav { display: flex; min-width: 0; height: 43px; }
    .tabs { flex: 1 1 auto; min-width: 0; display: flex; align-items: stretch; overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain; scrollbar-width: none; }
    .tabs::-webkit-scrollbar { display: none; }
    .scroll-button { flex: 0 0 29px; width: 29px; display: grid; place-items: center; border: 0; border-radius: 0; background: var(--pi-bg); color: var(--pi-text); padding: 0; cursor: pointer; }
    .scroll-button.left { border-right: 1px solid var(--pi-border-muted); }
    .scroll-button.right { border-left: 1px solid var(--pi-border-muted); }
    .scroll-button:hover:not(:disabled), .scroll-button:focus-visible { background: var(--pi-selection-bg); color: var(--pi-accent); }
    .scroll-button:disabled { color: var(--pi-muted); opacity: .4; cursor: default; }
    .scroll-button svg { width: 15px; height: 15px; stroke-width: 2.5; }
    .tab { position: relative; flex: 0 1 190px; min-width: 112px; max-width: 210px; display: grid; grid-template-columns: minmax(0, 1fr) 30px; align-items: stretch; border-right: 1px solid var(--pi-border-muted); background: var(--pi-surface); color: var(--pi-muted); }
    .tab::after { content: ""; position: absolute; right: 0; bottom: 0; left: 0; height: 2px; background: transparent; }
    .tab:hover { color: var(--pi-text); background: var(--pi-surface-hover); }
    .tab.selected { background: var(--pi-bg); color: var(--pi-text); }
    .tab.selected::after { background: var(--pi-accent); }
    .tab-main, .close { min-width: 0; border: 0; border-radius: 0; background: transparent; color: inherit; font: inherit; cursor: pointer; }
    .tab-main { display: flex; align-items: center; gap: 7px; padding: 0 5px 0 12px; text-align: left; }
    .label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .close { display: grid; place-items: center; padding: 0 7px 2px 3px; color: var(--pi-muted); font-size: 18px; opacity: 0; }
    .tab:hover .close, .tab:focus-within .close, .tab.selected .close { opacity: 1; }
    .close:hover, .close:focus-visible { color: var(--pi-text); }
    .signal { flex: 0 0 auto; width: 7px; height: 7px; border-radius: 50%; background: var(--pi-success); }
    .signal.active { animation: pulse 1s ease-in-out infinite; }
    .signal.sending { background: var(--pi-warning); animation: pulse 1s ease-in-out infinite; }
    .signal.error { background: var(--pi-danger); }
    .signal.unavailable { background: var(--pi-muted); }
    .tab.unavailable .label { opacity: .65; }
    .actions { flex: 0 0 auto; display: flex; align-items: center; gap: 5px; padding: 5px 7px; border-left: 1px solid var(--pi-border-muted); background: var(--pi-bg); }
    .icon-button { position: relative; box-sizing: border-box; width: 32px; height: 32px; display: grid; place-items: center; border: 1px solid var(--pi-border); border-radius: 7px; background: var(--pi-surface); color: var(--pi-text); padding: 0; cursor: pointer; }
    .icon-button:hover, .icon-button:focus-visible { border-color: var(--pi-accent); background: var(--pi-selection-bg); }
    .icon-button:disabled { opacity: .45; cursor: not-allowed; }
    svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; pointer-events: none; }
    .count { position: absolute; top: -3px; right: -3px; box-sizing: border-box; min-width: 14px; border-radius: 999px; background: var(--pi-accent); color: var(--pi-bg); padding: 0 3px; font-size: 9px; font-weight: 700; line-height: 14px; text-align: center; }
    .empty { margin: auto 12px; color: var(--pi-muted); }
    @keyframes pulse { 0%, 100% { transform: scale(.75); opacity: .55; } 50% { transform: scale(1.2); opacity: 1; } }
    @media (max-width: 760px) { :host { display: none; } }
  `;
}

interface HorizontalScrollMetrics {
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
}

interface HorizontalWheelScroller extends HorizontalScrollMetrics {
  scrollBy(options: ScrollToOptions): void;
}

export function sessionTabScrollState(scroller: HorizontalScrollMetrics | undefined): { canScrollLeft: boolean; canScrollRight: boolean } {
  const maxScrollLeft = scroller === undefined ? 0 : Math.max(0, scroller.scrollWidth - scroller.clientWidth);
  return {
    canScrollLeft: scroller !== undefined && scroller.scrollLeft > 1,
    canScrollRight: scroller !== undefined && maxScrollLeft - scroller.scrollLeft > 1,
  };
}

export function scrollSessionTabsWithWheel(
  scroller: HorizontalWheelScroller,
  event: Pick<WheelEvent, "deltaMode" | "deltaX" | "deltaY" | "preventDefault">,
): boolean {
  const rawDelta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
  const delta = event.deltaMode === 1
    ? rawDelta * 16
    : event.deltaMode === 2
      ? rawDelta * scroller.clientWidth
      : rawDelta;
  const state = sessionTabScrollState(scroller);
  const canMove = delta < 0 ? state.canScrollLeft : delta > 0 && state.canScrollRight;
  if (!canMove) return false;
  event.preventDefault();
  scroller.scrollBy({ left: delta, behavior: "auto" });
  return true;
}

function signalLabel(signal: ReturnType<typeof appTabSignal>): string {
  if (signal === "sending") return "Sending message";
  if (signal === "error") return "Session needs attention";
  return "Session active";
}
