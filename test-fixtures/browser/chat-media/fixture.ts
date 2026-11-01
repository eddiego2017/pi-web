import { normalizeMessages } from "../../../src/client/src/chatMessages";
import { DEFAULT_CHAT_BEHAVIORS } from "../../../src/client/src/chatBehaviors";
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
const entries: { entryId: string; media: ChatMediaItem[] }[] = [
  { entryId: "cas-first", media: [image(imageHash, firstImageName), audio(audioHash, firstAudioName)] },
  // Identical bytes in different results must still keep individual entries and players.
  { entryId: "cas-second", media: [image(imageHash, secondImageName), audio(audioHash, secondAudioName)] },
];
if (new URLSearchParams(location.search).has("missing")) {
  entries.push({ entryId: "cas-missing", media: [image(missingImageHash, missingImageName), audio(missingAudioHash, missingAudioName)] });
}

const chat = new ChatView();
chat.machineId = machineId;
chat.sessionId = "cas-chat-media-fixture";
// Keep native scrolling/layout; persistence, automatic history and tail-follow are unrelated.
chat.behaviors = { ...DEFAULT_CHAT_BEHAVIORS, rememberPosition: false, automaticHistory: false, followTail: false, anchorPrepends: false, rememberDisclosures: false };
chat.onNavigationChange = () => undefined;
chat.messages = normalizeMessages(entries.map(({ entryId, media }) => ({
  role: "toolResult", entryId, toolCallId: `call-${entryId}`, toolName: "pi_web_send_media",
  content: [{ type: "text", text: `Published ${entryId}` }], details: { media }, isError: false,
})));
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
document.body.dataset["ready"] = "true";
