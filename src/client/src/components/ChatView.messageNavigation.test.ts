// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { MANUAL_CHAT_BEHAVIORS } from "../chatBehaviors.testSupport";
import { normalizeMessages } from "../chatMessages";
import { applyTranscriptEvent } from "../chatTranscript";
import { settleDeferredContent, useDeferredContent } from "../formatting/deferredContent.testSupport";
import { messageNavigationEntries } from "../messageNavigator";
import type { ChatLine } from "../chatTypes";
import { ChatView, chatMessageAnchorKey } from "./ChatView";
import type { FormattedText } from "./FormattedText";
import type { ChatMedia } from "./ChatMedia";

useDeferredContent();

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

async function mount(messages: ChatLine[]): Promise<ChatView> {
  const view = new ChatView();
  view.behaviors = MANUAL_CHAT_BEHAVIORS;
  view.sessionId = "navigator";
  view.messages = messages;
  document.body.append(view);
  await view.updateComplete;
  return view;
}

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing fixture element");
  return value;
}

function geometry(element: Element, top: number, bottom: number): void {
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, top, 600, bottom - top));
}

describe("ChatView message navigation", () => {
  it("navigates a captured durable identity after prepend without altering anchors or render ownership", async () => {
    const messages = normalizeMessages([
      { entryId: "prompt", role: "user", content: "Prompt" },
      { entryId: "answer", role: "assistant", content: [{ type: "text", text: "First" }, { type: "toolCall", id: "read-1", name: "read", arguments: {} }, { type: "text", text: "Second" }] },
    ]);
    const view = await mount(messages);
    const target = required(messageNavigationEntries(messages).at(-1));
    const article = required(Array.from(view.renderRoot.querySelectorAll<HTMLElement>("article[data-message-navigation-key]"))
      .find((element) => element.dataset["messageNavigationKey"] === target.key));
    const anchor = article.getAttribute("data-scroll-anchor-id");
    view.messages = [{ entryId: "earlier", role: "user", parts: [{ type: "text", text: "Earlier" }] }, ...messages];
    await view.updateComplete;
    expect(article.isConnected).toBe(true);
    expect(article.getAttribute("data-scroll-anchor-id")).toBe(anchor);
    const chat = required(view.renderRoot.querySelector<HTMLElement>(".chat"));
    Object.defineProperty(chat, "clientHeight", { value: 400 });
    geometry(chat, 100, 500);
    geometry(article, 600, 700);
    view.navigateToMessage(target);
    await view.updateComplete;
    expect(chat.scrollTop).toBe(440);
    expect(view.currentNavigableMessage()?.key).toBe(target.key);
    expect(article.classList.contains("navigation-highlight")).toBe(true);
    expect(article.getAttribute("data-scroll-anchor-id")).toBe(anchor);
  });

  it("navigates media-only streams after durable finalization, without inventing persistent anchors", async () => {
    const view = await mount([{ role: "assistant", streamId: "media-stream", parts: [{ type: "image", mimeType: "image/png", data: "abc" }] }]);
    const target = required(messageNavigationEntries(view.messages)[0]);
    expect(view.renderRoot.querySelector("[data-scroll-anchor-id]")).toBeNull();
    const oldArticle = view.renderRoot.querySelector("article.msg");
    view.messages = applyTranscriptEvent(view.messages, { type: "message.end", message: { role: "assistant", streamId: "media-stream", content: [{ type: "image", mimeType: "image/png", data: "abc" }] } }) ?? view.messages;
    await view.updateComplete;
    view.messages = applyTranscriptEvent(view.messages, { type: "message.identity", streamId: "media-stream", entryId: "media-entry" }) ?? view.messages;
    await view.updateComplete;
    const article = required(view.renderRoot.querySelector<HTMLElement>("article.msg"));
    expect(article).toBe(oldArticle);
    const chat = required(view.renderRoot.querySelector<HTMLElement>(".chat"));
    Object.defineProperty(chat, "clientHeight", { value: 400 });
    geometry(chat, 0, 400);
    geometry(article, 200, 300);
    view.navigateToMessage(target);
    expect(chat.scrollTop).toBe(140);
    expect(view.currentNavigableMessage()?.entryId).toBe("media-entry");
    expect(article.getAttribute("data-scroll-anchor-id")).toBe(chatMessageAnchorKey(0, view.messages[0]));
  });

  it("keeps the selected live projection through durable finalization instead of reverting to the latest message", async () => {
    const partial: ChatLine = { role: "assistant", streamId: "selected-stream", parts: [{ type: "text", text: "Selected" }] };
    const later: ChatLine = { role: "user", entryId: "later", parts: [{ type: "text", text: "Later" }] };
    const view = await mount([partial, later]);
    const target = required(messageNavigationEntries(view.messages)[0]);
    view.navigateToMessage(target);
    view.messages = applyTranscriptEvent(view.messages, { type: "message.end", message: { role: "assistant", streamId: "selected-stream", content: "Saved reply" } }) ?? view.messages;
    await view.updateComplete;
    expect(view.currentNavigableMessage()?.streamId).toBe("selected-stream");
    view.messages = applyTranscriptEvent(view.messages, { type: "message.identity", streamId: "selected-stream", entryId: "saved" }) ?? view.messages;
    await view.updateComplete;
    expect(view.currentNavigableMessage()?.entryId).toBe("saved");
    // A later snapshot need not retain the provisional identity once selection
    // has acquired its authoritative entry; a captured dialog target still can.
    view.messages = [...normalizeMessages([{ role: "assistant", streamId: "selected-stream", entryId: "saved", content: "Saved reply" }]), later];
    await view.updateComplete;
    view.navigateToMessage(target);
    expect(view.currentNavigableMessage()?.entryId).toBe("saved");
    view.messages = [...normalizeMessages([{ role: "assistant", entryId: "saved", content: "Saved reply" }]), later];
    await view.updateComplete;
    expect(view.currentNavigableMessage()?.entryId).toBe("saved");
    const highlighted = required(view.renderRoot.querySelector<HTMLElement>(".navigation-highlight"));
    const formatted = required(highlighted.querySelector<FormattedText>("formatted-text"));
    await settleDeferredContent(formatted);
    expect(highlighted.dataset["messageNavigationKey"]).toBe(view.currentNavigableMessage()?.key);
    expect(formatted.renderRoot.textContent).toContain("Saved reply");
  });

  it("retains CAS audio across result identity handoff, navigation, prepend and neighboring stream completion", async () => {
    const raw = [
      { entryId: "media-call-entry", role: "assistant", content: [{ type: "toolCall", id: "media-call", name: "pi_web_send_media", arguments: { paths: ["clip.mp3"] } }] },
      { role: "toolResult", toolCallId: "media-call", toolName: "pi_web_send_media", content: [], details: { media: [
        { ref: `sha256:${"a".repeat(64)}`, name: "clip.mp3", kind: "audio", mimeType: "audio/mpeg", size: 5 },
      ] } },
    ];
    const messages: ChatLine[] = [...normalizeMessages(raw), { role: "assistant", streamId: "live", parts: [{ type: "text", text: "Working" }] }];
    const view = await mount(messages);
    const media = required(view.renderRoot.querySelector<ChatMedia>("pi-web-chat-media"));
    const article = required(media.closest("article"));
    await media.updateComplete;
    const audio = required(media.renderRoot.querySelector("audio"));
    const source = audio.src;
    view.messages = applyTranscriptEvent(view.messages, { type: "message.identity", toolCallId: "media-call", entryId: "media-entry" }) ?? view.messages;
    await view.updateComplete;
    await media.updateComplete;
    expect(media.renderRoot.querySelector("audio")).toBe(audio);
    expect(article.isConnected).toBe(true);
    const target = required(messageNavigationEntries(view.messages).find((entry) => entry.entryId === "media-entry"));
    expect(article.dataset["messageNavigationKey"]).toBe(target.key);
    expect(view.messages.find((line) => line.role === "tool")).toMatchObject({ entryId: "media-call-entry", toolResultEntryId: "media-entry" });
    view.messages = [{ entryId: "earlier", role: "user", parts: [{ type: "text", text: "Earlier" }] }, ...view.messages];
    await view.updateComplete;
    const chat = required(view.renderRoot.querySelector<HTMLElement>(".chat"));
    Object.defineProperty(chat, "clientHeight", { value: 400 });
    geometry(chat, 0, 400);
    geometry(article, 200, 300);
    view.navigateToMessage(target);
    await view.updateComplete;
    view.messages = applyTranscriptEvent(view.messages, {
      type: "message.end", message: { role: "assistant", streamId: "live", content: "Finished" },
    }) ?? view.messages;
    await view.updateComplete;
    view.messages = applyTranscriptEvent(view.messages, { type: "message.identity", streamId: "live", entryId: "reply" }) ?? view.messages;
    await view.updateComplete;
    await media.updateComplete;
    expect(article.isConnected).toBe(true);
    expect(article.classList.contains("navigation-highlight")).toBe(true);
    expect(view.currentNavigableMessage()?.entryId).toBe("media-entry");
    expect(article.querySelector("pi-web-chat-media")).toBe(media);
    expect(media.renderRoot.querySelector("audio")).toBe(audio);
    expect(audio.src).toBe(source);
    expect(new URL(source).pathname).toContain(`/media/blobs/${"a".repeat(64)}`);
    expect(view.messages.find((line) => line.mediaToolCallIds !== undefined)?.mediaToolCallIds).toEqual(["media-call"]);
  });

  it("clears navigator selection across same-session tabs without remounting CAS audio", async () => {
    const view = await mount([
      { entryId: "media", role: "assistant", parts: [{ type: "media", ref: `sha256:${"a".repeat(64)}`, name: "clip.mp3", kind: "audio", mimeType: "audio/mpeg", size: 5 }] },
      { entryId: "latest", role: "user", parts: [{ type: "text", text: "Latest" }] },
    ]);
    view.scrollKey = "tab-one";
    await view.updateComplete;
    const media = required(view.renderRoot.querySelector<ChatMedia>("pi-web-chat-media"));
    await media.updateComplete;
    const audio = required(media.renderRoot.querySelector("audio"));
    const target = required(messageNavigationEntries(view.messages)[0]);
    view.navigateToMessage(target);
    await view.updateComplete;
    expect(view.currentNavigableMessage()?.entryId).toBe("media");
    expect(view.renderRoot.querySelector(".navigation-highlight")).not.toBeNull();

    view.scrollKey = "tab-two";
    await view.updateComplete;

    expect(view.currentNavigableMessage()?.entryId).toBe("latest");
    expect(view.renderRoot.querySelector(".navigation-highlight")).toBeNull();
    expect(view.renderRoot.querySelector("pi-web-chat-media")).toBe(media);
    expect(media.renderRoot.querySelector("audio")).toBe(audio);
  });

  it("resolves a selected stream directly from a reconnect snapshot when its handoff event was missed", async () => {
    const partial: ChatLine = { role: "assistant", streamId: "reconnect-stream", parts: [{ type: "text", text: "Selected" }] };
    const later: ChatLine = { role: "user", entryId: "later", parts: [{ type: "text", text: "Later" }] };
    const view = await mount([partial, later]);
    const target = required(messageNavigationEntries(view.messages)[0]);
    view.navigateToMessage(target);
    view.messages = [...normalizeMessages([{ role: "assistant", entryId: "saved", streamId: "reconnect-stream", content: "Saved reply" }]), later];
    await view.updateComplete;
    expect(view.currentNavigableMessage()?.entryId).toBe("saved");
  });

  it("does not jump to a different branch reusing the same display offset", async () => {
    const view = await mount([{ entryId: "old", role: "user", parts: [{ type: "text", text: "Old" }] }]);
    const target = required(messageNavigationEntries(view.messages)[0]);
    view.messages = [{ entryId: "replacement", role: "user", parts: [{ type: "text", text: "New" }] }];
    await view.updateComplete;
    const chat = required(view.renderRoot.querySelector<HTMLElement>(".chat"));
    chat.scrollTop = 75;
    view.navigateToMessage(target);
    expect(chat.scrollTop).toBe(75);
  });

  it("tracks the visible readable message and wires previous, next and modal actions", async () => {
    const view = await mount([
      { entryId: "first", role: "user", parts: [{ type: "text", text: "First" }] },
      { entryId: "last", role: "assistant", parts: [{ type: "text", text: "Last" }] },
    ]);
    const open = vi.fn();
    view.onOpenMessageNavigator = open;
    await view.updateComplete;
    const chat = required(view.renderRoot.querySelector<HTMLElement>(".chat"));
    const articles = Array.from(view.renderRoot.querySelectorAll<HTMLElement>("article.msg"));
    geometry(chat, 100, 500);
    geometry(required(articles[0]), 90, 180);
    geometry(required(articles[1]), 250, 350);
    chat.dispatchEvent(new Event("scroll"));
    await view.updateComplete;
    expect(view.currentNavigableMessage()?.entryId).toBe("first");
    required(view.renderRoot.querySelector<HTMLButtonElement>('button[aria-label="Jump to message"]')).click();
    expect(open).toHaveBeenCalledOnce();
    required(view.renderRoot.querySelector<HTMLButtonElement>('button[aria-label="Next message"]')).click();
    expect(view.currentNavigableMessage()?.entryId).toBe("last");
    await view.updateComplete;
    required(view.renderRoot.querySelector<HTMLButtonElement>('button[aria-label="Previous message"]')).click();
    expect(view.currentNavigableMessage()?.entryId).toBe("first");
  });
});
