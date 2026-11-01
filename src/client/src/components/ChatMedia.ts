import { LitElement, css, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { ChatMediaItem } from "../../../shared/chatMedia";
import { isLocalMediaRef } from "../../../shared/mediaReferences";
import { mediaBlobUrl, workspaceFilePreviewUrl } from "../api/urls";
import type { MarkdownWorkspaceContext } from "../formatting/workspaceLinks";
import { LocalizationController } from "../localization/browser";
import { imageMessages } from "../imageMessages";
import { stylesheetIntegrationCapability } from "../plugins/styles";
import "./ImagePresentation";

/** Legacy workspace audio needs the separately integrated workspace audio route. */
export function chatMediaSource(item: ChatMediaItem, machineId: string, workspace?: MarkdownWorkspaceContext): string | undefined {
  if (item.ref !== undefined) return isLocalMediaRef(item.ref) ? mediaBlobUrl(item.ref, machineId) : undefined;
  if (item.kind !== "image" || item.path === undefined || workspace?.machineId !== machineId) return undefined;
  return workspaceFilePreviewUrl(workspace.projectId, workspace.workspaceId, item.path, { machineId });
}

@customElement("pi-web-chat-media")
export class ChatMedia extends LitElement {
  constructor() {
    super();
    stylesheetIntegrationCapability.createController(this);
    new LocalizationController(this);
  }

  @property({ attribute: false }) item: ChatMediaItem | undefined;
  @property({ attribute: false }) workspaceContext: MarkdownWorkspaceContext | undefined;
  @property() machineId = "local";
  @property({ type: Boolean }) loadingDisabled = false;

  override render() {
    const item = this.item;
    if (item === undefined) return nothing;
    const label = item.name ?? item.path?.split(/[\\/]/u).pop() ?? item.kind;
    const source = this.loadingDisabled ? undefined : chatMediaSource(item, this.machineId, this.workspaceContext);
    if (item.kind === "image") return html`<pi-web-image-presentation
      .source=${source} .description=${label} .label=${label} .requestDisabled=${true}
      .pendingLabel=${this.loadingDisabled ? imageMessages.t("loadingDisabled") : imageMessages.t("unavailable")}
    ></pi-web-image-presentation>`;
    return source === undefined ? html`<span>${imageMessages.t("unavailable")}: ${label}</span>` : html`
      <figure><audio controls preload="metadata" aria-label=${label} src=${source}></audio><figcaption>${label}</figcaption></figure>
    `;
  }

  static override styles = css`
    :host { display: block; min-width: 0; max-width: 100%; }
    figure { margin: 0; }
    audio { display: block; width: 100%; }
    figcaption { overflow-wrap: anywhere; font-size: .85em; color: var(--pi-text-secondary); }
  `;
}
