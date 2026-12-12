import { LitElement, html } from "lit";
import { AppShellController } from "../../src/client/src/appShell/appShellController";
import { mainViewClass } from "../../src/client/src/appShell/panelCollapseController";
import { AppTabStore, navigationForAppTab, type AppTab } from "../../src/client/src/openSessionTabs";
import type { AppMobileMainTab, AppMobileMainTabId } from "../../src/client/src/components/appShell/AppMobileMainTabs";
import type { WorkspaceToolPanel } from "../../src/client/src/components/WorkspacePanel";
import "../../src/client/src/components/appShell/AppContextBar";
import "../../src/client/src/components/appShell/AppMobileMainTabs";
import "../../src/client/src/components/appShell/NavigationDialog";
import "../../src/client/src/components/SessionTabBar";
import "../../src/client/src/components/OpenSessionsDialog";
import "../../src/client/src/components/ConversationLayout";
import "../../src/client/src/components/WorkspacePanel";
import { appStyles } from "../../src/client/src/components/shared";

// Component composition, NOT PiWebApp: real shadow roots, shell CSS, responsive
// controller and tab store. Playwright replaces only api/tabs. Route/session
// restoration, plugin discovery and tabs.updated delivery are outside this seam.

class AppTabsFixture extends LitElement {
  static override styles = appStyles;
  private readonly layout = new AppShellController(this);
  private readonly store = new AppTabStore({
    onRemoteChange: () => { this.requestUpdate(); },
    onBackgroundError: (error) => { throw new Error("Fixture tab synchronization failed", { cause: error }); },
  });
  private view: "chat" | "workspace" = "chat";
  private tool: "fixture:files" | "fixture:terminal" = "fixture:files";
  private sessionsOpen = false;
  private navigationOpen = false;
  private readonly destinations: AppMobileMainTab[] = [
    { id: "chat", label: "Chat", icon: "chat" },
    { id: "fixture:files", label: "Files" },
    { id: "fixture:terminal", label: "Terminal" },
  ];
  private readonly panels: WorkspaceToolPanel[] = [
    { id: "fixture:files", title: "Files", render: () => html`<p data-surface="files">Fixture file content</p>` },
    { id: "fixture:terminal", title: "Terminal", render: () => html`<p data-surface="terminal">Fixture terminal content</p>` },
  ];

  async refresh(): Promise<void> {
    const before = this.store.state();
    const activeIndex = before.tabs.findIndex((tab) => tab.id === before.activeTabId);
    const after = await this.store.refresh();
    // PiWebApp owns replacement selection after a remote close. Mirror that
    // policy in this isolated shell rather than relying on a store fallback.
    if (activeIndex >= 0 && after.activeTabId === "") {
      const next = after.tabs[activeIndex] ?? after.tabs[activeIndex - 1];
      if (next !== undefined) this.selectTab(next);
    }
    this.requestUpdate();
    await this.updateComplete;
  }

  private readonly selectTab = (tab: AppTab): void => {
    this.store.activate(tab.id);
    const navigation = navigationForAppTab(tab);
    if (navigation.tool === "fixture:files" || navigation.tool === "fixture:terminal") this.tool = navigation.tool;
    this.view = navigation.view === "workspace" ? "workspace" : "chat";
    this.sessionsOpen = false;
    this.requestUpdate();
  };

  private readonly closeTab = (tab: AppTab): void => {
    this.store.close(tab.id);
    this.requestUpdate();
  };

  private readonly selectDestination = (id: AppMobileMainTabId): void => {
    if (id === "chat") this.view = "chat";
    else if (id === "fixture:files" || id === "fixture:terminal") {
      this.tool = id;
      this.view = "workspace";
    }
    this.requestUpdate();
  };

  private readonly showSessions = (): void => { this.sessionsOpen = true; this.requestUpdate(); };
  private readonly hideSessions = (): void => { this.sessionsOpen = false; this.requestUpdate(); };
  private readonly showNavigation = (): void => { this.navigationOpen = true; this.requestUpdate(); };
  private readonly hideNavigation = (): void => { this.navigationOpen = false; this.requestUpdate(); };

  override render() {
    const state = this.store.state();
    const active = state.tabs.find((tab) => tab.id === state.activeTabId);
    const sideBySide = this.layout.isDesktopSideBySideLayout;
    const selectedDestination = sideBySide || this.view === "workspace" ? this.tool : "chat";
    return html`
      <div class=${`shell ${mainViewClass(this.view)}${sideBySide ? "" : " two-column-layout"}`}>
        <aside></aside>
        <main class=${mainViewClass(this.view)}>
          ${this.layout.isMobileNavigationLayout ? html`<app-context-bar
            .session=${active?.sessionId === undefined ? undefined : {
              id: active.sessionId, name: active.sessionName, firstMessage: active.firstMessage ?? "",
              cwd: "/fixture", path: `/fixture/${active.sessionId}.jsonl`, created: "2026-10-01", modified: "2026-10-01", messageCount: 0,
            }}
            .onShowSessions=${this.showSessions}
          ></app-context-bar>` : null}
          <session-tab-bar .tabs=${state.tabs} .activeTabId=${state.activeTabId}
            .onSelect=${this.selectTab} .onClose=${this.closeTab} .onShowAll=${this.showSessions}
          ></session-tab-bar>
          <app-mobile-main-tabs .controlsOnly=${sideBySide} .tabs=${this.destinations}
            .selectedTab=${selectedDestination} .onSelect=${this.selectDestination} .onShowNavigation=${this.showNavigation}
          ></app-mobile-main-tabs>
          <conversation-layout><p data-surface="chat">${active?.sessionName ?? "No selected tab"}</p></conversation-layout>
        </main>
        <workspace-panel .panels=${this.panels} .tool=${this.tool} .hideToolTabs=${!sideBySide}
          .onSelectTool=${this.selectDestination} .onShowNavigation=${this.showNavigation}
        ></workspace-panel>
        ${this.sessionsOpen ? html`<open-sessions-dialog .tabs=${state.tabs} .activeTabId=${state.activeTabId}
          .onSelect=${this.selectTab} .onCloseTab=${this.closeTab} .onCancel=${this.hideSessions}
        ></open-sessions-dialog>` : null}
        ${this.navigationOpen ? html`<navigation-dialog .tabs=${this.destinations} .selectedTab=${selectedDestination}
          .onSelect=${this.selectDestination} .onClose=${this.hideNavigation}
        ></navigation-dialog>` : null}
      </div>
    `;
  }
}
customElements.define("app-tabs-fixture", AppTabsFixture);
const style = document.createElement("style");
style.textContent = `
  :root { --pi-bg: #161616; --pi-surface: #252525; --pi-surface-hover: #303030; --pi-text: #eee; --pi-border: #555; --pi-border-muted: #444; --pi-muted: #aaa; --pi-accent: #aaf; --pi-selection-bg: #303044; --pi-overlay: #0008; }
  body { margin: 0; }
`;
document.head.append(style);
const fixture = new AppTabsFixture();
document.body.append(fixture);
await fixture.refresh();
declare global {
  interface Window { appTabsFixture: { refresh: () => Promise<void> }; }
}
window.appTabsFixture = { refresh: () => fixture.refresh() };
document.body.dataset["ready"] = "true";
