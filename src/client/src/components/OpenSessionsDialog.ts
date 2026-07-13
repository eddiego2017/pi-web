import { LitElement, css, html } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { SessionActivity, SessionStatus } from "../api";
import { openSessionTabContext, openSessionTabLabel, openSessionTabSignal, type OpenSessionTab } from "../openSessionTabs";

@customElement("open-sessions-dialog")
export class OpenSessionsDialog extends LitElement {
  @property({ attribute: false }) tabs: OpenSessionTab[] = [];
  @property() activeKey = "";
  @property() currentMachineId = "local";
  @property({ attribute: false }) statuses: Record<string, SessionStatus> = {};
  @property({ attribute: false }) activities: Record<string, SessionActivity> = {};
  @property({ attribute: false }) sending: Record<string, true> = {};
  @property({ type: Boolean }) canStart = false;
  @property({ attribute: false }) onSelect?: (tab: OpenSessionTab) => void;
  @property({ attribute: false }) onCloseTab?: (tab: OpenSessionTab) => void;
  @property({ attribute: false }) onStart?: () => void;
  @property({ attribute: false }) onCloseAll?: () => void;
  @property({ attribute: false }) onCancel?: () => void;

  override connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener("keydown", this.onKeyDown);
  }

  override disconnectedCallback(): void {
    window.removeEventListener("keydown", this.onKeyDown);
    super.disconnectedCallback();
  }

  override render() {
    const showMachine = new Set(this.tabs.map((tab) => tab.machineId)).size > 1;
    return html`
      <div class="backdrop" @mousedown=${() => { this.onCancel?.(); }}>
        <section role="dialog" aria-modal="true" aria-label="Open sessions" @mousedown=${(event: MouseEvent) => { event.stopPropagation(); }}>
          <header>
            <div><h2>Open sessions</h2><small>${this.tabs.length} open</small></div>
            <div class="header-actions">
              <button class="new-session" ?disabled=${!this.canStart} title="New session in current workspace" @click=${() => { this.onStart?.(); }}>＋</button>
              <button class="dismiss" title="Close session switcher" aria-label="Close session switcher" @click=${() => { this.onCancel?.(); }}>×</button>
            </div>
          </header>
          <div class="sessions">
            ${this.tabs.length === 0 ? html`
              <div class="empty"><strong>No open sessions</strong><span>Choose a session from the sidebar or start a new one.</span></div>
            ` : this.tabs.map((tab) => {
              const active = tab.key === this.activeKey;
              const signal = tab.machineId === this.currentMachineId
                ? openSessionTabSignal(this.statuses[tab.sessionId], this.activities[tab.sessionId], this.sending[tab.sessionId] === true)
                : undefined;
              const label = openSessionTabLabel(tab);
              return html`
                <div class=${`session-row ${active ? "selected" : ""}`}>
                  <button class="session-main" aria-current=${active ? "page" : "false"} @click=${() => { this.onSelect?.(tab); }}>
                    <span class="selection-mark">${active ? "✓" : ""}</span>
                    <span class="session-copy">
                      <strong dir="auto">${label}</strong>
                      <small>${openSessionTabContext(tab, showMachine)}</small>
                    </span>
                    ${signal === undefined ? null : html`<span class=${`signal ${signal}`}>${signalText(signal)}</span>`}
                  </button>
                  <button class="close-tab" title=${`Close ${label} tab`} aria-label=${`Close ${label} tab`} @click=${() => { this.onCloseTab?.(tab); }}>×</button>
                </div>
              `;
            })}
          </div>
          <footer><button class="close-all" ?disabled=${this.tabs.length === 0} @click=${() => { this.onCloseAll?.(); }}>Close all tabs</button></footer>
        </section>
      </div>
    `;
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    this.onCancel?.();
  };

  static override styles = css`
    :host { position: fixed; inset: 0; z-index: 110; color: var(--pi-text); font: 14px system-ui, sans-serif; }
    .backdrop { box-sizing: border-box; width: 100%; height: 100%; display: grid; place-items: center; padding: 16px; background: var(--pi-overlay); }
    section { box-sizing: border-box; width: min(520px, 100%); max-height: min(680px, calc(100dvh - 32px)); display: flex; flex-direction: column; overflow: hidden; border: 1px solid var(--pi-border); border-radius: 12px; background: var(--pi-bg); box-shadow: 0 18px 60px var(--pi-shadow); }
    header { flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 16px; border-bottom: 1px solid var(--pi-border); }
    header > div:first-child { min-width: 0; }
    h2 { margin: 0; font-size: 17px; }
    header small { color: var(--pi-muted); }
    .header-actions { display: flex; gap: 7px; }
    button { border: 1px solid var(--pi-border); border-radius: 8px; background: var(--pi-surface); color: var(--pi-text); padding: 7px 9px; font: inherit; cursor: pointer; }
    button:hover, button:focus-visible { border-color: var(--pi-accent); background: var(--pi-selection-bg); }
    button:disabled { opacity: .45; cursor: not-allowed; }
    .new-session, .dismiss { box-sizing: border-box; width: 34px; height: 34px; display: grid; place-items: center; padding: 0; font-size: 19px; }
    .sessions { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 8px; }
    .session-row { display: grid; grid-template-columns: minmax(0, 1fr) 42px; border: 1px solid transparent; border-radius: 9px; }
    .session-row + .session-row { margin-top: 4px; }
    .session-row:hover { background: var(--pi-surface-hover); }
    .session-row.selected { border-color: var(--pi-accent); background: var(--pi-selection-bg); }
    .session-main { min-width: 0; display: grid; grid-template-columns: 22px minmax(0, 1fr) auto; align-items: center; gap: 8px; border: 0; background: transparent; padding: 10px 8px; text-align: left; }
    .selection-mark { color: var(--pi-accent); font-weight: 700; text-align: center; }
    .session-copy { min-width: 0; display: grid; gap: 3px; }
    .session-copy strong, .session-copy small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .session-copy small { color: var(--pi-muted); }
    .close-tab { align-self: center; justify-self: center; width: 30px; height: 30px; padding: 0; border: 0; background: transparent; color: var(--pi-muted); font-size: 18px; }
    .signal { align-self: center; border: 1px solid var(--pi-success-border); border-radius: 999px; color: var(--pi-success); padding: 2px 6px; font-size: 11px; white-space: nowrap; }
    .signal.sending { border-color: var(--pi-warning-border); color: var(--pi-warning); }
    .signal.error { border-color: var(--pi-danger); color: var(--pi-danger); }
    .empty { display: grid; gap: 6px; padding: 28px 16px; color: var(--pi-muted); text-align: center; }
    .empty strong { color: var(--pi-text); }
    footer { flex: 0 0 auto; padding: 10px 12px; border-top: 1px solid var(--pi-border); }
    footer button { width: 100%; }
    footer .close-all { color: var(--pi-muted); }
    footer .close-all:hover, footer .close-all:focus-visible { color: var(--pi-text); }
    @media (max-width: 760px) {
      .backdrop { place-items: end stretch; padding: 0; }
      section { width: 100%; max-height: min(78dvh, 680px); border-right: 0; border-bottom: 0; border-left: 0; border-radius: 16px 16px 0 0; padding-bottom: var(--pi-app-safe-area-bottom, env(safe-area-inset-bottom)); }
      .session-main { min-height: 58px; }
    }
  `;
}

function signalText(signal: ReturnType<typeof openSessionTabSignal>): string {
  if (signal === "sending") return "Sending";
  if (signal === "error") return "Attention";
  return "Running";
}
