import { html, nothing, type TemplateResult } from "lit";
import type { ChatLine, ChatPart } from "../chatTypes";

type EditableChatPart = Extract<ChatPart, { type: "text" | "thinking" }>;

interface EditingInputs {
  machineId: string;
  sessionId: string;
  messages: readonly ChatLine[];
  busy: boolean;
  onRegenerate?: (message: ChatLine) => Promise<void> | void;
  onEditMessage?: (entryId: string, partIndex: number | undefined, text: string) => Promise<void> | void;
}

function isLatestAssistantChatLine(message: ChatLine, messages: readonly ChatLine[]): boolean {
  if (message.role !== "assistant" || message.entryId === undefined) return false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const line = messages[index];
    if (line?.role === "assistant") return line.entryId === message.entryId;
  }
  return false;
}

function assistantEntryLineIndex(message: ChatLine, messages: readonly ChatLine[]): number {
  const direct = messages.indexOf(message);
  return direct >= 0 ? direct : messages.findIndex((line) => line.role === "assistant" && line.entryId === message.entryId);
}

/** Local editor state; all durable writes still belong to the session service. */
export class ChatMessageEditingController {
  private editing: { key: string; text: string } | undefined;
  private pending = false;
  private error: string | undefined;
  private generation = 0;

  constructor(private readonly inputs: () => EditingInputs, private readonly update: () => void) {}

  reset(): void {
    this.generation += 1;
    this.editing = undefined;
    this.pending = false;
    this.error = undefined;
  }

  private key(message: ChatLine, part?: EditableChatPart): string {
    return JSON.stringify([this.inputs().machineId, this.inputs().sessionId, message.entryId, message.role === "user" ? null : part?.partIndex ?? 0]);
  }

  private editable(message: ChatLine, part: EditableChatPart): boolean {
    return this.inputs().onEditMessage !== undefined && message.entryId !== undefined
      && (message.role === "user" || (message.role === "assistant" && part.partIndex !== undefined));
  }

  renderActions(source: ChatLine, displayed: ChatLine, includeEntryActions: boolean) {
    if (!includeEntryActions) return nothing;
    const input = this.inputs();
    const part = source.parts.find((part): part is EditableChatPart => part.type === "text")
      ?? source.parts.find((part): part is EditableChatPart => part.type === "thinking");
    const editable = part !== undefined && this.editable(source, part);
    const regenerate = input.onRegenerate !== undefined && isLatestAssistantChatLine(displayed, input.messages);
    const disabled = input.busy || this.pending;
    return html`
      ${regenerate ? html`<button type="button" class="msg-action ui-button ui-button--icon ui-button--small" aria-label="Regenerate last assistant message" title="Regenerate response" ?disabled=${disabled} @click=${(event: MouseEvent) => { event.stopPropagation(); void this.regenerate(source); }}>⟳</button>` : nothing}
      ${editable ? html`<button type="button" class="msg-action ui-button ui-button--icon ui-button--small" aria-label=${`Edit ${source.role} message`} title="Edit message" ?disabled=${disabled} @click=${(event: MouseEvent) => { event.stopPropagation(); this.start(source, part); }}>✎</button>` : nothing}
      ${this.error === undefined ? nothing : html`<span role="alert">${this.error}</span>`}
    `;
  }

  renderPart(message: ChatLine, part: EditableChatPart, content: TemplateResult) {
    if (!this.editable(message, part)) return content;
    const key = this.key(message, part);
    if (this.editing?.key === key) {
      // A user edit replaces all raw text blocks, but leaves images and other
      // nontext blocks in their original positions. Render just one editor.
      if (message.role === "user" && message.parts.find((item) => item.type === "text") !== part) return nothing;
      if (message.role === "assistant" && message.parts.find((item) => (item.type === "text" || item.type === "thinking") && item.partIndex === part.partIndex) !== part) return nothing;
      const rows = Math.max(4, Math.min(24, Math.max(this.editing.text.split("\n").length, Math.ceil(this.editing.text.length / 80))));
      return html`<div class="edit-shell">
        <textarea class="inline-editor ui-input" aria-label="Message text" rows=${rows} .value=${this.editing.text} ?disabled=${this.pending}
          @input=${(event: InputEvent) => { if (this.editing !== undefined && event.target instanceof HTMLTextAreaElement) this.editing.text = event.target.value; }}
          @keydown=${(event: KeyboardEvent) => {
            if (event.key === "Escape" && !this.pending) { event.preventDefault(); this.cancel(); }
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { event.preventDefault(); void this.save(message, part); }
          }}></textarea>
        <div class="edit-actions">
          <button type="button" class="ui-button ui-button--compact" ?disabled=${this.pending || this.inputs().busy} @click=${() => { void this.save(message, part); }}>Save</button>
          <button type="button" class="ui-button ui-button--compact" ?disabled=${this.pending} @click=${() => { this.cancel(); }}>Cancel</button>
        </div>
        ${this.error === undefined ? nothing : html`<span role="alert">${this.error}</span>`}
      </div>`;
    }
    return html`<div class="editable-part">${content}
      ${message.role !== "assistant" ? nothing : html`<button type="button" class="inline-edit-button ui-button ui-button--icon ui-button--small" aria-label=${`Edit assistant ${part.type} part`} title="Edit part" ?disabled=${this.inputs().busy || this.pending} @click=${(event: MouseEvent) => { event.stopPropagation(); this.start(message, part); }}>✎</button>`}
    </div>`;
  }

  private start(message: ChatLine, part: EditableChatPart): void {
    if (this.inputs().busy || this.pending || !this.editable(message, part)) return;
    this.error = undefined;
    this.editing = { key: this.key(message, part), text: message.role === "user"
      ? message.editText ?? this.inputs().messages.filter((line) => line.role === "user" && line.entryId === message.entryId)
        .flatMap((line) => line.parts.flatMap((item) => item.type === "text" ? [item.text] : [])).join("\n\n") : part.type === "text" ? part.editText ?? part.text : part.text };
    this.update();
  }

  private cancel(): void {
    this.editing = undefined;
    this.error = undefined;
    this.update();
  }

  private async save(message: ChatLine, part: EditableChatPart): Promise<void> {
    const { onEditMessage, busy } = this.inputs();
    if (busy || this.pending || this.editing?.key !== this.key(message, part) || message.entryId === undefined || onEditMessage === undefined) return;
    const text = this.editing.text;
    const entryId = message.entryId;
    await this.perform(async () => {
      await onEditMessage(entryId, message.role === "assistant" ? part.partIndex : undefined, text);
    }, true);
  }

  private async regenerate(message: ChatLine): Promise<void> {
    const input = this.inputs();
    if (input.busy || this.pending || input.onRegenerate === undefined || !isLatestAssistantChatLine(message, input.messages)) return;
    const index = assistantEntryLineIndex(message, input.messages);
    let userIndex = index - 1;
    while (userIndex >= 0 && input.messages[userIndex]?.role !== "user") userIndex -= 1;
    const effects = input.messages.slice(Math.max(0, userIndex + 1)).some((line) => line.role === "bash"
      || line.parts.some((part) => part.type === "toolCall" || part.type === "toolExecution" || part.type === "toolResult"));
    if (effects && !window.confirm("Regenerate the last response? Files, shell commands, and other side effects will not be reverted.")) return;
    await this.perform(async () => { await input.onRegenerate?.(message); }, false);
  }

  private async perform(action: () => Promise<void>, closeEditor: boolean): Promise<void> {
    const generation = this.generation;
    this.pending = true;
    this.error = undefined;
    this.update();
    try {
      await action();
      if (generation === this.generation && closeEditor) this.editing = undefined;
    } catch (error: unknown) {
      if (generation === this.generation) this.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (generation === this.generation) { this.pending = false; this.update(); }
    }
  }
}
