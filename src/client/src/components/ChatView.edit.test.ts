// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatView } from "./ChatView";
import { normalizeMessages } from "../chatMessages";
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
    view.machineId = "another-machine";
    await view.updateComplete;
    expect(view.shadowRoot?.querySelector(".inline-editor")).toBeNull();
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

  it("edits raw text/part indexes rather than display transformations and keeps one regenerate action on split output", async () => {
    const view = new ChatView();
    view.sessionId = "session-1";
    view.messages = normalizeMessages([{ role: "assistant", entryId: "assistant-1", content: [
      { type: "toolCall", id: "tool", name: "read", arguments: {} },
      { type: "thinking", thinking: "raw plan", displayText: "visible plan" },
      { type: "text", text: "raw answer", displayText: "visible answer" },
    ] }]);
    const onEditMessage = vi.fn(() => Promise.resolve());
    view.onEditMessage = onEditMessage;
    view.onRegenerate = vi.fn();
    document.body.append(view);
    await view.updateComplete;
    expect(view.shadowRoot?.querySelectorAll('button[aria-label="Regenerate last assistant message"]')).toHaveLength(1);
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
