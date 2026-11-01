// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatView } from "./ChatView";
import { normalizeMessages } from "../chatMessages";
import { applyTranscriptEvent, seedStreamingPartial } from "../chatTranscript";
import { corePlugin } from "../plugins/core";
import { PluginRegistry } from "../plugins/registry";

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe("ChatView thinking editing", () => {
  it("saves the complete raw user text including durable image references without a display-text round trip", async () => {
    const reference = `![PI WEB image: image.png](pi-web-media:sha256:${"a".repeat(64)} "image/png 68")`;
    const rawText = `Caption\n\n${reference}\n\nFollowing text`;
    const onEditMessage = vi.fn(() => Promise.resolve());
    const view = new ChatView();
    view.sessionId = "session-1";
    view.messages = normalizeMessages([{ role: "user", entryId: "user-1", content: [
      { type: "text", text: "Caption", displayText: "Visible caption" },
      { type: "text", text: reference },
      { type: "text", text: "Following text" },
    ] }]);
    view.onEditMessage = onEditMessage;
    document.body.append(view);
    await view.updateComplete;

    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>('button[aria-label="Edit user message"]'), "user edit action").click();
    await view.updateComplete;
    const editor = requiredElement(view.shadowRoot?.querySelector<HTMLTextAreaElement>(".inline-editor"), "user editor");
    expect(editor.value).toBe(rawText);
    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>(".edit-actions button"), "save unchanged").click();
    expect(onEditMessage).toHaveBeenCalledExactlyOnceWith("user-1", undefined, rawText);
  });

  it("edits one complete assistant text block when CAS media splits its displayed fragments", async () => {
    const reference = `![PI WEB image: image.png](pi-web-media:sha256:${"a".repeat(64)} "image/png 68")`;
    const rawText = `Caption\n\n${reference}\n\nFollowing text`;
    const onEditMessage = vi.fn(() => Promise.resolve());
    const view = new ChatView();
    view.sessionId = "session-1";
    view.messages = normalizeMessages([{ role: "assistant", entryId: "assistant-1", content: [
      { type: "thinking", thinking: "plan" }, { type: "text", text: rawText },
    ] }]);
    view.onEditMessage = onEditMessage;
    document.body.append(view);
    await view.updateComplete;
    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>('button[aria-label="Edit assistant text part"]'), "assistant edit action").click();
    await view.updateComplete;
    expect(view.shadowRoot?.querySelectorAll(".inline-editor")).toHaveLength(1);
    expect(view.shadowRoot?.querySelector<HTMLTextAreaElement>(".inline-editor")?.value).toBe(rawText);
    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>(".edit-actions button"), "save unchanged").click();
    expect(onEditMessage).toHaveBeenCalledExactlyOnceWith("assistant-1", 1, rawText);
  });

  it.each(["string", "array"] as const)("edits a finalized raw %s reply immediately after its identity handoff without refreshing", async (shape) => {
    const raw = { role: "assistant", streamId: "reply-stream", content: shape === "string" ? "Original" : [{ type: "text", text: "Original" }] };
    const onEditMessage = vi.fn(() => Promise.resolve());
    const view = new ChatView();
    view.sessionId = "session-1";
    view.onEditMessage = onEditMessage;
    view.messages = seedStreamingPartial([], { ...raw, content: [] });
    document.body.append(view);
    await view.updateComplete;
    view.messages = applyTranscriptEvent(view.messages, { type: "assistant.delta", streamId: raw.streamId, text: "Original" }) ?? view.messages;
    view.messages = applyTranscriptEvent(view.messages, { type: "message.end", message: raw }) ?? view.messages;
    await view.updateComplete;
    expect(view.shadowRoot?.querySelector('button[aria-label="Edit assistant text part"]')).toBeNull();
    view.messages = applyTranscriptEvent(view.messages, { type: "message.identity", streamId: raw.streamId, entryId: "saved" }) ?? view.messages;
    await view.updateComplete;
    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>('button[aria-label="Edit assistant text part"]'), "live edit action").click();
    await view.updateComplete;
    const editor = requiredElement(view.shadowRoot?.querySelector<HTMLTextAreaElement>(".inline-editor"), "live editor");
    expect(editor.value).toBe("Original");
    editor.value = "Replacement";
    editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>(".edit-actions button"), "save live reply").click();
    expect(onEditMessage).toHaveBeenCalledExactlyOnceWith("saved", 0, "Replacement");
  });

  it("edits live CAS fragments and thinking at their original raw indexes after tool coalescing", async () => {
    const reference = `![PI WEB image: image.png](pi-web-media:sha256:${"a".repeat(64)} "image/png 68")`;
    const rawText = `Caption\n\n${reference}\n\nFollowing text`;
    const raw = { role: "assistant", streamId: "reply-stream", content: [
      { type: "text", text: "" },
      { type: "toolCall", id: "call", name: "bash", arguments: {} },
      { type: "thinking", thinking: "raw plan", displayText: "visible plan" },
      { type: "text", text: rawText },
      { type: "text", text: rawText },
    ] };
    const onEditMessage = vi.fn(() => Promise.resolve());
    const view = new ChatView();
    view.sessionId = "session-1";
    view.onEditMessage = onEditMessage;
    view.messages = seedStreamingPartial([], raw);
    document.body.append(view);
    await view.updateComplete;
    view.messages = applyTranscriptEvent(view.messages, { type: "message.end", message: raw }) ?? view.messages;
    view.messages = applyTranscriptEvent(view.messages, { type: "message.identity", streamId: raw.streamId, entryId: "saved" }) ?? view.messages;
    await view.updateComplete;

    // Equal text in another raw block must not collapse either block's identity.
    const fragments = view.shadowRoot?.querySelectorAll<HTMLButtonElement>('button[aria-label="Edit assistant text part"]');
    expect(fragments).toHaveLength(4);
    requiredElement(fragments?.item(3), "last CAS fragment edit action").click();
    await view.updateComplete;
    expect(view.shadowRoot?.querySelectorAll(".inline-editor")).toHaveLength(1);
    expect(view.shadowRoot?.querySelector<HTMLTextAreaElement>(".inline-editor")?.value).toBe(rawText);
    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>(".edit-actions button"), "save full raw block").click();
    expect(onEditMessage).toHaveBeenNthCalledWith(1, "saved", 4, rawText);
    await vi.waitFor(() => { expect(view.shadowRoot?.querySelector(".inline-editor")).toBeNull(); });

    for (const group of view.shadowRoot?.querySelectorAll<HTMLDetailsElement>("details.event-group") ?? []) {
      group.open = true;
      group.dispatchEvent(new Event("toggle"));
    }
    await view.updateComplete;
    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>('button[aria-label="Edit assistant thinking part"]'), "thinking edit action").click();
    await view.updateComplete;
    expect(view.shadowRoot?.querySelectorAll(".inline-editor")).toHaveLength(1);
    expect(view.shadowRoot?.querySelector<HTMLTextAreaElement>(".inline-editor")?.value).toBe("raw plan");
    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>(".edit-actions button"), "save raw thinking").click();
    expect(onEditMessage).toHaveBeenNthCalledWith(2, "saved", 2, "raw plan");
  });

  it("offers the assistant message edit action for a thinking-only event and saves that part", async () => {
    const onEditMessage = vi.fn(() => Promise.resolve());
    const view = new ChatView();
    view.sessionId = "session-1";
    view.messages = [{
      role: "assistant",
      entryId: "assistant-1",
      parts: [
        { type: "thinking", text: "old plan", partIndex: 0 },
        { type: "toolCall", toolName: "read", summary: "inspect files" },
      ],
    }];
    view.onEditMessage = onEditMessage;
    document.body.append(view);
    await view.updateComplete;

    const eventGroup = requiredElement(view.shadowRoot?.querySelector<HTMLDetailsElement>("details.event-group"), "event group");
    eventGroup.open = true;
    eventGroup.dispatchEvent(new Event("toggle"));
    await view.updateComplete;

    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>('button[aria-label="Edit assistant message"]'), "assistant edit action").click();
    await view.updateComplete;

    const editor = requiredElement(view.shadowRoot?.querySelector<HTMLTextAreaElement>(".thinking-part .inline-editor"), "thinking editor");
    editor.value = "new plan";
    editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>(".thinking-part .edit-actions button"), "save action").click();

    expect(onEditMessage).toHaveBeenCalledExactlyOnceWith("assistant-1", 0, "new plan");
  });

  it("does not save while busy and keeps failed edit text recoverable", async () => {
    const view = new ChatView();
    view.sessionId = "session-1";
    view.messages = [{ role: "assistant", entryId: "assistant-1", parts: [{ type: "thinking", text: "plan", partIndex: 0 }] }];
    const onEditMessage = vi.fn(() => Promise.reject(new Error("stale history")));
    view.onEditMessage = onEditMessage;
    document.body.append(view);
    await view.updateComplete;

    const eventGroup = requiredElement(view.shadowRoot?.querySelector<HTMLDetailsElement>("details.event-group"), "event group");
    eventGroup.open = true;
    eventGroup.dispatchEvent(new Event("toggle"));
    await view.updateComplete;

    const editButton = requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>('button[aria-label="Edit assistant thinking part"]'), "thinking edit button");
    editButton.click();
    await view.updateComplete;
    const editor = requiredElement(view.shadowRoot?.querySelector<HTMLTextAreaElement>(".inline-editor"), "editor");
    editor.value = "keep my draft";
    editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
    view.isSendingPrompt = true;
    await view.updateComplete;
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    expect(onEditMessage).not.toHaveBeenCalled();
    view.isSendingPrompt = false;
    await view.updateComplete;
    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>(".edit-actions button"), "save").click();
    await vi.waitFor(() => { expect(view.shadowRoot?.querySelector('[role="alert"]')?.textContent).toContain("stale history"); });
    expect(view.shadowRoot?.querySelector<HTMLTextAreaElement>(".inline-editor")?.value).toBe("keep my draft");
    view.scrollKey = "another-tab:same-machine:same-session";
    await view.updateComplete;
    expect(view.shadowRoot?.querySelector(".inline-editor")).toBeNull();
    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>('button[aria-label="Edit assistant thinking part"]'), "reopen editor").click();
    await view.updateComplete;
    expect(view.shadowRoot?.querySelector(".inline-editor")).not.toBeNull();
    view.machineId = "another-machine";
    await view.updateComplete;
    expect(view.shadowRoot?.querySelector(".inline-editor")).toBeNull();
  });

  it.each(["resolve", "reject"] as const)("ignores a pending live edit's stale %s after switching tabs for the same conversation", async (settlement) => {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    const onEditMessage = vi.fn(() => pending);
    const raw = { role: "assistant", streamId: "reply-stream", content: "Original" };
    const view = new ChatView();
    view.sessionId = "session-1";
    view.scrollKey = "tab-1:session-1";
    view.onEditMessage = onEditMessage;
    view.messages = applyTranscriptEvent([], { type: "message.end", message: raw }) ?? [];
    view.messages = applyTranscriptEvent(view.messages, { type: "message.identity", streamId: raw.streamId, entryId: "saved" }) ?? view.messages;
    document.body.append(view);
    await view.updateComplete;
    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>('button[aria-label="Edit assistant text part"]'), "old tab edit").click();
    await view.updateComplete;
    const oldEditor = requiredElement(view.shadowRoot?.querySelector<HTMLTextAreaElement>(".inline-editor"), "old editor");
    oldEditor.value = "Old tab draft";
    oldEditor.dispatchEvent(new InputEvent("input", { bubbles: true }));
    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>(".edit-actions button"), "save old draft").click();
    expect(onEditMessage).toHaveBeenCalledExactlyOnceWith("saved", 0, "Old tab draft");

    view.scrollKey = "tab-2:session-1";
    await view.updateComplete;
    expect(view.shadowRoot?.querySelector(".inline-editor")).toBeNull();
    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>('button[aria-label="Edit assistant text part"]'), "new tab edit").click();
    await view.updateComplete;
    const currentEditor = requiredElement(view.shadowRoot?.querySelector<HTMLTextAreaElement>(".inline-editor"), "new editor");
    expect(currentEditor.value).toBe("Original");
    currentEditor.value = "New tab draft";
    currentEditor.dispatchEvent(new InputEvent("input", { bubbles: true }));
    if (settlement === "resolve") resolve();
    else reject(new Error("old tab edit failed"));
    await pending.catch(() => undefined);
    await view.updateComplete;
    expect(view.shadowRoot?.querySelector<HTMLTextAreaElement>(".inline-editor")?.value).toBe("New tab draft");
    expect(view.shadowRoot?.querySelector('[role="alert"]')).toBeNull();
    expect(view.shadowRoot?.querySelector<HTMLButtonElement>(".edit-actions button")?.disabled).toBe(false);
    expect(onEditMessage).toHaveBeenCalledTimes(1);
  });

  it("preserves core clone/go-back and plugin actions alongside editing controls", async () => {
    const registry = new PluginRegistry();
    await registry.register({ id: "core", plugin: corePlugin });
    const view = new ChatView();
    view.sessionId = "session-1";
    view.messages = [{ role: "user", entryId: "user-1", parts: [{ type: "text", text: "prompt" }] }];
    view.messageActionContext = { machine: { id: "local", name: "Local", kind: "local" },
      session: { id: "session-1", cwd: "/repo", archived: false, pending: false, busy: false } };
    view.messageActions = registry.getMessageActions("local");
    const onAction = vi.fn(() => Promise.resolve());
    view.onMessageAction = onAction;
    view.onEditMessage = vi.fn();
    document.body.append(view);
    await view.updateComplete;
    const clone = view.messageActions.find((action) => action.id === "core:message.fork");
    if (clone === undefined) throw new Error("Expected clone action");
    requiredElement(Array.from(view.shadowRoot?.querySelectorAll<HTMLButtonElement>("button") ?? []).find((button) => button.title === clone.title), "clone action").click();
    const expectedMessage: unknown = expect.objectContaining({ entryId: "user-1" });
    await vi.waitFor(() => { expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ message: expectedMessage }), "core:message.fork"); });
    expect(view.shadowRoot?.querySelector('button[aria-label="Edit user message"]')).not.toBeNull();
    expect(view.messageActions.some((action) => action.id === "core:message.back")).toBe(true);
  });

  it("keeps raw part editing on split output without offering disabled regeneration", async () => {
    const view = new ChatView();
    view.sessionId = "session-1";
    view.messages = normalizeMessages([{ role: "assistant", entryId: "assistant-1", content: [
      { type: "toolCall", id: "tool", name: "read", arguments: {} },
      { type: "thinking", thinking: "raw plan", displayText: "visible plan" },
      { type: "text", text: "raw answer", displayText: "visible answer" },
    ] }]);
    const onEditMessage = vi.fn(() => Promise.resolve());
    view.onEditMessage = onEditMessage;
    document.body.append(view);
    await view.updateComplete;
    expect(view.shadowRoot?.querySelector('button[aria-label="Regenerate last assistant message"]')).toBeNull();
    expect(view.shadowRoot?.querySelector('button[aria-label="Edit assistant text part"]')).not.toBeNull();
    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>('button[aria-label="Edit assistant text part"]'), "edit text").click();
    await view.updateComplete;
    const editor = requiredElement(view.shadowRoot?.querySelector<HTMLTextAreaElement>(".inline-editor"), "editor");
    expect(editor.value).toBe("raw answer");
    editor.value = "replacement";
    editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
    requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>(".edit-actions button"), "save").click();
    expect(onEditMessage).toHaveBeenCalledExactlyOnceWith("assistant-1", 2, "replacement");
  });
});

function requiredElement<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}
