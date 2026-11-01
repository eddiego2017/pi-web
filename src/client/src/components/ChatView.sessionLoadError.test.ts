// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatView } from "./ChatView";

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe("ChatView session refresh recovery", () => {
  it("keeps the conversation visible and offers an explicit retry action", async () => {
    const retry = vi.fn();
    const view = new ChatView();
    view.sessionId = "session-1";
    view.sessionLabel = "Cache recovery";
    view.sessionLoadError = "Request timed out after 30 seconds";
    view.onRetrySessionLoad = retry;
    view.messages = [{ role: "user", parts: [{ type: "text", text: "cached question" }] }];
    document.body.append(view);
    await view.updateComplete;

    const alert = requiredElement(view.shadowRoot?.querySelector<HTMLElement>("[role=alert]"), "session refresh alert");
    expect(view.messages).toEqual([{ role: "user", parts: [{ type: "text", text: "cached question" }] }]);
    expect(view.shadowRoot?.querySelector(".chat .msg")).not.toBeNull();
    expect(alert.textContent).toContain("Couldn’t refresh Cache recovery");
    expect(alert.textContent).toContain("Request timed out after 30 seconds");

    requiredElement(alert.querySelector<HTMLButtonElement>("button"), "retry button").click();
    expect(retry).toHaveBeenCalledOnce();
  });

  it("does not render recovery UI without a refresh failure", async () => {
    const view = new ChatView();
    document.body.append(view);
    await view.updateComplete;

    expect(view.shadowRoot?.querySelector("[aria-label='Session loading failed']")).toBeNull();
  });
});

function requiredElement<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}
