import { LitElement, css, html, type PropertyValues } from "lit";
import { customElement, property, query } from "lit/decorators.js";
import type { SessionActivity, SessionStatus } from "../api";
import { openSessionTabContext, openSessionTabLabel, openSessionTabSignal, type OpenSessionTab } from "../openSessionTabs";

@customElement("session-tab-bar")
export class SessionTabBar extends LitElement {
  @property({ attribute: false }) tabs: OpenSessionTab[] = [];
  @property() activeKey = "";
  @property() currentMachineId = "local";
  @property({ attribute: false }) statuses: Record<string, SessionStatus> = {};
  @property({ attribute: false }) activities: Record<string, SessionActivity> = {};
  @property({ attribute: false }) sending: Record<string, true> = {};
  @property({ type: Boolean }) canStart = false;
  @property({ attribute: false }) onSelect?: (tab: OpenSessionTab) => void;
  @property({ attribute: false }) onClose?: (tab: OpenSessionTab) => void;
  @property({ attribute: false }) onShowAll?: () => void;
  @property({ attribute: false }) onStart?: () => void;
  @query(".tabs") private tabScroller?: HTMLElement | null;

  protected override updated(changed: PropertyValues<this>): void {
    if (changed.has("activeKey") || changed.has("tabs")) this.scrollActiveTabIntoView();
  }

  override render() {
    const showMachine = new Set(this.tabs.map((tab) => tab.machineId)).size > 1;
    return html`
      <nav aria-label="Open sessions">
        <div class="tabs">
          ${this.tabs.length === 0 ? html`<span class="empty">No open sessions</span>` : this.tabs.map((tab) => {
            const active = tab.key === this.activeKey;
            const signal = tab.machineId === this.currentMachineId
              ? openSessionTabSignal(this.statuses[tab.sessionId], this.activities[tab.sessionId], this.sending[tab.sessionId] === true)
              : undefined;
            const label = openSessionTabLabel(tab);
            const context = openSessionTabContext(tab, showMachine);
            return html`
              <div class=${`tab ${active ? "selected" : ""}`} data-tab-key=${tab.key} title=${`${label} — ${context}`}>
                <button class="tab-main" aria-current=${active ? "page" : "false"} @click=${() => { this.onSelect?.(tab); }}>
                  ${signal === undefined ? null : html`<span class=${`signal ${signal}`} aria-label=${signalLabel(signal)} title=${signalLabel(signal)}></span>`}
                  <span class="label" dir="auto">${label}</span>
                </button>
                <button class="close" title=${`Close ${label} tab`} aria-label=${`Close ${label} tab`} @click=${() => { this.onClose?.(tab); }}>×</button>
              </div>
            `;
          })}
        </div>
        <div class="actions">
          <button class="icon-button" title="Switch open sessions" aria-label="Switch open sessions" @click=${() => { this.onShowAll?.(); }}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="4" width="13" height="13" rx="2"></rect><rect x="4" y="7" width="13" height="13" rx="2"></rect></svg>
            ${this.tabs.length > 1 ? html`<span class="count">${this.tabs.length}</span>` : null}
          </button>
          <button class="icon-button" title="New session in current workspace" aria-label="New session in current workspace" ?disabled=${!this.canStart} @click=${() => { this.onStart?.(); }}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"></path></svg>
          </button>
        </div>
      </nav>
    `;
  }

  private scrollActiveTabIntoView(): void {
    void this.updateComplete.then(() => {
      const active = this.tabScroller?.querySelector<HTMLElement>(".tab.selected");
      active?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }

  static override styles = css`
    :host { position: relative; z-index: 10; display: block; flex: 0 0 auto; min-width: 0; border-bottom: 1px solid var(--pi-border); background: var(--pi-bg); color: var(--pi-text); font: 13px system-ui, sans-serif; }
    nav { display: flex; min-width: 0; height: 43px; }
    .tabs { flex: 1 1 auto; min-width: 0; display: flex; align-items: stretch; overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain; scrollbar-width: none; }
    .tabs::-webkit-scrollbar { display: none; }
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

function signalLabel(signal: ReturnType<typeof openSessionTabSignal>): string {
  if (signal === "sending") return "Sending message";
  if (signal === "error") return "Session needs attention";
  return "Session active";
}
