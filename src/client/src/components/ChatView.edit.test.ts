// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatView } from "./ChatView";

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe("ChatView thinking editing", () => {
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

  it("shows an outline edit button on an expanded thinking part", async () => {
    const view = new ChatView();
    view.sessionId = "session-1";
    view.messages = [{ role: "assistant", entryId: "assistant-1", parts: [{ type: "thinking", text: "plan", partIndex: 0 }] }];
    view.onEditMessage = vi.fn();
    document.body.append(view);
    await view.updateComplete;

    const eventGroup = requiredElement(view.shadowRoot?.querySelector<HTMLDetailsElement>("details.event-group"), "event group");
    eventGroup.open = true;
    eventGroup.dispatchEvent(new Event("toggle"));
    await view.updateComplete;

    const editButton = requiredElement(view.shadowRoot?.querySelector<HTMLButtonElement>('button[aria-label="Edit assistant thinking part"]'), "thinking edit button");
    expect(editButton.textContent).toBe("✎");
  });
});

function requiredElement<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}
