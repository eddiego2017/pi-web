import { normalizeMessages } from "../../../src/client/src/chatMessages";
import { DEFAULT_CHAT_BEHAVIORS } from "../../../src/client/src/chatBehaviors";
import { applyTranscriptEvent } from "../../../src/client/src/chatTranscript";
import type { ChatLine } from "../../../src/client/src/chatTypes";
import { messageNavigationEntries, type MessageNavigationEntry } from "../../../src/client/src/messageNavigator";
import type { SessionUiEvent } from "../../../src/client/src/sessionSocket";
import type { ChatMedia } from "../../../src/client/src/components/ChatMedia";
import { ChatView } from "../../../src/client/src/components/ChatView";
import { ConversationLayout } from "../../../src/client/src/components/ConversationLayout";
import type { ChatMediaItem } from "../../../src/shared/chatMedia";
import {
  audioHash, firstAudioName, firstImageName, imageHash, machineId,
  missingAudioHash, missingAudioName, missingImageHash, missingImageName,
  secondAudioName, secondImageName,
} from "./media-data";

const style = document.createElement("style");
style.textContent = `
  :root { --pi-bg: #161616; --pi-surface: #252525; --pi-text: #eee; --pi-text-secondary: #bbb; --pi-border: #555; --pi-muted: #aaa; --pi-accent: #aaf; --pi-overlay: #0008; }
  body { margin: 0; background: var(--pi-bg); color: var(--pi-text); font-family: system-ui; }
  main { position: fixed; inset: 0; display: flex; min-width: 0; min-height: 0; }
  .fixture-boundary { display: flex; flex: 1 1 auto; min-width: 0; min-height: 0; overflow: hidden; }
  .fixture-transport { display: flex; flex-wrap: wrap; gap: 8px; padding: 8px; }
`;
document.head.append(style);

const image = (ref: string, name: string): ChatMediaItem => ({ kind: "image", ref: `sha256:${ref}`, name, mimeType: "image/png", size: 461 });
const audio = (ref: string, name: string): ChatMediaItem => ({ kind: "audio", ref: `sha256:${ref}`, name, mimeType: "audio/wav", size: 64_044 });
const query = new URLSearchParams(location.search);
const retention = query.has("retention");
const entries: { entryId: string; media: ChatMediaItem[] }[] = retention ? [
  { entryId: "cas-first", media: [{ ...audio(audioHash, firstAudioName), size: 960_044 }] },
] : [
  { entryId: "cas-first", media: [image(imageHash, firstImageName), audio(audioHash, firstAudioName)] },
  // Identical bytes in different results must still keep individual entries and players.
  { entryId: "cas-second", media: [image(imageHash, secondImageName), audio(audioHash, secondAudioName)] },
];
if (!retention && query.has("missing")) {
  entries.push({ entryId: "cas-missing", media: [image(missingImageHash, missingImageName), audio(missingAudioHash, missingAudioName)] });
}

const chat = new ChatView();
chat.machineId = machineId;
chat.sessionId = "cas-chat-media-fixture";
// Keep native scrolling/layout; persistence, automatic history and tail-follow are unrelated.
chat.behaviors = { ...DEFAULT_CHAT_BEHAVIORS, rememberPosition: false, automaticHistory: false, followTail: false, anchorPrepends: false, rememberDisclosures: false };
chat.onNavigationChange = () => undefined;
chat.scrollKey = retention ? "retention-tab-one" : "";
chat.messageStart = retention ? 1 : 0;
chat.messages = normalizeMessages([
  ...(retention ? [{
    role: "assistant", entryId: "retention-call", content: [
      { type: "toolCall", id: "call-cas-first", name: "pi_web_send_media", arguments: { paths: [firstAudioName] } },
    ],
  }] : []),
  ...entries.map(({ entryId, media }) => ({
    role: "toolResult", ...(retention ? {} : { entryId }), toolCallId: `call-${entryId}`, toolName: "pi_web_send_media",
    content: [{ type: "text", text: `Published ${entryId}` }], details: { media }, isError: false,
  })),
  ...(retention ? [{ role: "assistant", streamId: "retention-neighbor", content: "Working" }] : []),
]);
const layout = new ConversationLayout();
layout.append(chat);
// Trusted clicks avoid autoplay-policy failures without mocking play(), time or native controls.
const transport = document.createElement("nav");
transport.className = "fixture-transport";
transport.slot = "composer";
transport.setAttribute("aria-label", "Fixture media transport");
entries.forEach(({ media }, index) => {
  const name = media.find((item) => item.kind === "audio")?.name;
  const button = document.createElement("button");
  button.textContent = `Play recording ${String(index + 1)}`;
  button.addEventListener("click", () => {
    const player = [...(chat.shadowRoot?.querySelectorAll("pi-web-chat-media") ?? [])]
      .map((item) => item.shadowRoot?.querySelector("audio"))
      .find((item) => item?.getAttribute("aria-label") === name);
    if (player === undefined || player === null) throw new Error("Missing fixture audio element");
    button.dataset["playResult"] = "pending";
    void player.play().then(
      () => { button.dataset["playResult"] = "resolved"; },
      (error: unknown) => {
        button.dataset["playResult"] = "rejected";
        button.dataset["playError"] = error instanceof Error ? error.name : String(error);
      },
    );
  });
  transport.append(button);
});
layout.append(transport);
const main = document.createElement("main");
const boundary = main.attachShadow({ mode: "open" });
boundary.append(style.cloneNode(true));
const container = document.createElement("section");
container.className = "fixture-boundary";
container.append(layout);
boundary.append(container);
document.body.append(main);
await Promise.all([layout.updateComplete, chat.updateComplete]);

interface RetentionFixture {
  handoffResult(): Promise<void>;
  navigateToMedia(): Promise<void>;
  retireTab(): Promise<void>;
  prependHistory(): Promise<void>;
  completeNeighbor(): Promise<void>;
  handoffNeighbor(): Promise<void>;
  state(): {
    sessionId: string;
    scrollKey: string;
    messageStart: number;
    messages: ChatLine[];
    current: MessageNavigationEntry | undefined;
    capturedTarget: MessageNavigationEntry | undefined;
  };
}

declare global {
  interface Window { chatMediaRetention: RetentionFixture }
}

if (retention) {
  let capturedTarget: MessageNavigationEntry | undefined;
  const settle = async (): Promise<void> => {
    await chat.updateComplete;
    await chat.updateComplete;
    await Promise.all([...chat.renderRoot.querySelectorAll<ChatMedia>("pi-web-chat-media")].map((media) => media.updateComplete));
  };
  const apply = async (event: SessionUiEvent): Promise<void> => {
    const messages = applyTranscriptEvent(chat.messages, event);
    if (messages === undefined) throw new Error(`Unhandled fixture event: ${event.type}`);
    chat.messages = messages;
    await settle();
  };
  window.chatMediaRetention = {
    async handoffResult() {
      await apply({ type: "message.identity", toolCallId: "call-cas-first", entryId: "cas-first" });
      capturedTarget = messageNavigationEntries(chat.messages, chat.messageStart).find((entry) => entry.entryId === "cas-first");
      if (capturedTarget === undefined) throw new Error("Missing durable media navigation target");
    },
    async navigateToMedia() {
      if (capturedTarget === undefined) throw new Error("Capture the media target after its public identity handoff");
      chat.navigateToMessage(capturedTarget);
      await settle();
    },
    async retireTab() {
      chat.scrollKey = "retention-tab-two";
      await settle();
    },
    async prependHistory() {
      // One raw history entry expands into two display lines, moving the captured target's index.
      chat.messages = [...normalizeMessages([{
        role: "assistant", entryId: "retention-earlier", content: [
          { type: "text", text: "Earlier" },
          { type: "toolCall", id: "retention-earlier-call", name: "read", arguments: { path: "earlier.txt" } },
        ],
      }]), ...chat.messages];
      chat.messageStart = 0;
      await settle();
    },
    completeNeighbor: () => apply({ type: "message.end", message: { role: "assistant", streamId: "retention-neighbor", content: "Finished" } }),
    handoffNeighbor: () => apply({ type: "message.identity", streamId: "retention-neighbor", entryId: "retention-reply" }),
    state: () => ({
      sessionId: chat.sessionId, scrollKey: chat.scrollKey, messageStart: chat.messageStart,
      messages: chat.messages, current: chat.currentNavigableMessage(), capturedTarget,
    }),
  };
  await settle();
}
document.body.dataset["ready"] = "true";
