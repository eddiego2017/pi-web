import { describe, expect, it } from "vitest";
import { ASK_USER_ANSWERS_CUSTOM_TYPE, type AskUserOutcome, type AskUserRequest } from "../../shared/apiTypes";
import { groupChatMessages } from "./chatGroups";
import { normalizeMessages, textMessage } from "./chatMessages";
import { conversationTail, openTranscriptQuestion, transcriptQuestionOutcomes } from "./chatQuestions";
import { applyTranscriptEvent, seedStreamingPartial, seedStreamingSnapshot } from "./chatTranscript";
import type { ChatLine } from "./components/shared";

const askUserOutcome: AskUserOutcome = {
  askId: "ask-1",
  reason: "submitted",
  askedAt: "2026-07-20T10:00:00.000Z",
  closedAt: "2026-07-20T10:05:00.000Z",
  questions: [
    {
      question: { id: "editor", question: "Which editor?", options: [{ value: "vim", label: "Vim" }] },
      answered: true,
      values: ["vim"],
    },
    {
      question: { id: "region", question: "Which region?", options: [{ value: "eu", label: "Europe" }] },
      answered: false,
      values: [],
    },
  ],
  answeredCount: 1,
  unansweredIds: ["region"],
  summary: "Answered 1 of 2; unanswered: region",
};

const askUserRequest: AskUserRequest = {
  askId: askUserOutcome.askId, askedAt: askUserOutcome.askedAt,
  questions: askUserOutcome.questions.map((record) => record.question),
};

const supersededAskUserOutcome: AskUserOutcome = {
  ...askUserOutcome,
  reason: "superseded",
  questions: askUserOutcome.questions.map((record) => ({ question: record.question, answered: false, values: [] })),
  answeredCount: 0,
  unansweredIds: ["editor", "region"],
  summary: "Answered 0 of 2; unanswered: editor, region",
};

const finalAssistant = {
  role: "assistant",
  content: [
    { type: "thinking", thinking: "plan" },
    { type: "text", text: "answer" },
  ],
  timestamp: "2026-05-09T12:00:00.000Z",
  provider: "test",
  model: "model",
};

describe("assistant stream identity", () => {
  const start = { ...finalAssistant, streamId: "stream-1", content: [] };
  const toolStart = { type: "tool.start" as const, toolCallId: "call-1", toolName: "bash", summary: "pwd" };

  it.each(["assistant.delta", "assistant.thinking.delta"] as const)("reconciles %s in place across an intervening tool", (type) => {
    let messages = applyTranscriptEvent([], { type: "assistant.start", message: start }) ?? [];
    messages = applyTranscriptEvent(messages, { type, streamId: start.streamId, text: "first" }) ?? messages;
    expect(messages[0]?.meta).toEqual(normalizeMessages([finalAssistant])[0]?.meta);
    messages = applyTranscriptEvent(messages, toolStart) ?? messages;
    messages = applyTranscriptEvent(messages, { type, streamId: start.streamId, text: " second" }) ?? messages;
    expect(messages[0]?.parts).toEqual([{ type: type === "assistant.delta" ? "text" : "thinking", text: "first second" }]);
    const final = { ...start, content: type === "assistant.delta"
      ? [{ type: "text", text: "authoritative" }]
      : [{ type: "thinking", thinking: "authoritative" }] };
    const tool = messages[1];
    messages = applyTranscriptEvent(messages, { type: "message.end", message: final }) ?? messages;
    expect(messages).toEqual([...normalizeMessages([final]), tool]);
    expect(applyTranscriptEvent(messages, { type: "message.end", message: final })).toEqual(messages);
  });

  it("keeps separate assistant messages distinct even with identical text and no tool between them", () => {
    const first = { ...start, content: [{ type: "text", text: "same" }] };
    let messages = applyTranscriptEvent([], { type: "message.end", message: first }) ?? [];
    const second = { ...start, streamId: "stream-2" };
    messages = applyTranscriptEvent(messages, { type: "assistant.start", message: second }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "assistant.delta", streamId: second.streamId, text: "same" }) ?? messages;
    const final = { ...second, content: first.content };
    messages = applyTranscriptEvent(messages, { type: "message.end", message: final }) ?? messages;
    expect(messages).toEqual(normalizeMessages([first, final]));
  });

  it("retains snapshot identity across tool-call projection, streaming, and finalization", () => {
    const partial = { ...start, content: [
      { type: "text", text: "before" },
      { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pwd" } },
    ] };
    let messages = seedStreamingPartial([], partial);
    messages = applyTranscriptEvent(messages, { type: "assistant.delta", streamId: start.streamId, text: " after" }) ?? messages;
    expect(messages[0]?.parts).toEqual([{ type: "text", text: "before after" }]);
    const final = { ...start, content: [{ type: "text", text: "before after" }, partial.content[1]] };
    messages = applyTranscriptEvent(messages, { type: "message.end", message: final }) ?? messages;
    expect(messages).toEqual(normalizeMessages([final]));
  });

  it("keeps identity when joining an empty stream or a tool-call-only partial", () => {
    for (const content of [[], [{ type: "toolCall", id: "call-1", name: "bash", arguments: {} }]]) {
      let messages = seedStreamingPartial([], { ...start, content });
      messages = applyTranscriptEvent(messages, { ...toolStart, toolCallId: "call-2" }) ?? messages;
      messages = applyTranscriptEvent(messages, { type: "assistant.delta", streamId: start.streamId, text: "answer" }) ?? messages;
      // Delta-only parts have no SDK content index until raw finalization.
      expect(messages.filter((line) => line.role === "assistant")).toEqual([
        { role: "assistant", streamId: start.streamId, meta: normalizeMessages([finalAssistant])[0]?.meta, parts: [{ type: "text", text: "answer" }] },
      ]);
    }
  });

  it("removes an empty provisional assistant on finalization without removing its tool", () => {
    let messages = applyTranscriptEvent([], { type: "assistant.start", message: start }) ?? [];
    messages = applyTranscriptEvent(messages, toolStart) ?? messages;
    const tool = messages[1];
    expect(applyTranscriptEvent(messages, { type: "message.end", message: start })).toEqual([tool]);
    const toolOnlyFinal = { ...start, content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: {} }] };
    expect(applyTranscriptEvent(messages, { type: "message.end", message: toolOnlyFinal })).toEqual([tool]);
  });

  it.each([true, false])("reconciles identified skill reads without duplicating the streamed skill row (thinking: %s)", (thinking) => {
    const parts = thinking ? [{ type: "thinking", thinking: "load skill" }] : [];
    const final = { ...start, content: [...parts,
      { type: "toolCall", id: "skill-1", name: "read", arguments: { path: "/skills/playwright/SKILL.md" } },
    ] };
    let messages = applyTranscriptEvent([], { type: "assistant.start", message: start }) ?? [];
    if (thinking) messages = applyTranscriptEvent(messages, { type: "assistant.thinking.delta", streamId: start.streamId, text: "load skill" }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "tool.start", toolName: "read", toolCallId: "skill-1", summary: "read skill", args: { path: "/skills/playwright/SKILL.md" } }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "message.end", message: final }) ?? messages;
    expect(messages).toEqual(normalizeMessages([final]));
    expect(applyTranscriptEvent(messages, { type: "message.end", message: final })).toEqual(messages);
  });

  it("does not append an identified delta to a neighboring message if start was unavailable", () => {
    const history = normalizeMessages([finalAssistant]);
    const messages = applyTranscriptEvent(history, { type: "assistant.delta", streamId: "new", text: "new" });
    expect(messages).toEqual([...history, { role: "assistant", streamId: "new", parts: [{ type: "text", text: "new" }] }]);
  });
});

describe("post-persistence message identity", () => {
  it.each(["string", "array"] as const)("preserves a raw %s text index through finalization and the durable handoff", (shape) => {
    const raw = { role: "assistant", streamId: "stream", content: shape === "string" ? "Same" : [{ type: "text", text: "Same" }] };
    let live = applyTranscriptEvent([], { type: "assistant.start", message: { ...raw, content: [] } }) ?? [];
    live = applyTranscriptEvent(live, { type: "assistant.delta", streamId: raw.streamId, text: "Same" }) ?? live;
    expect(live[0]?.parts).toEqual([{ type: "text", text: "Same" }]);
    live = applyTranscriptEvent(live, { type: "message.end", message: raw }) ?? live;
    expect(live[0]?.entryId).toBeUndefined();
    expect(live[0]?.parts).toEqual([{ type: "text", text: "Same", partIndex: 0 }]);
    const handoff = { type: "message.identity" as const, streamId: raw.streamId, entryId: "saved" };
    const saved = applyTranscriptEvent(live, handoff) ?? [];
    expect(saved).toEqual(normalizeMessages([{ ...raw, entryId: "saved" }]));
    expect(applyTranscriptEvent(saved, handoff)).toEqual(saved);
  });

  it("retains original SDK indexes and whole CAS blocks across filtering, tool coalescing and the identity handoff", () => {
    const rawText = `Caption\n\n![PI WEB image: image.png](pi-web-media:sha256:${"a".repeat(64)} "image/png 68")\n\nFollowing text`;
    const raw = { role: "assistant", streamId: "stream", content: [
      { type: "text", text: "" },
      { type: "toolCall", id: "call", name: "bash", arguments: {} },
      { type: "thinking", thinking: "raw plan", displayText: "visible plan" },
      { type: "text", text: rawText },
      { type: "text", text: rawText },
    ] };
    let live = seedStreamingPartial([], raw);
    live = applyTranscriptEvent(live, { type: "message.end", message: raw }) ?? live;
    expect(live.every((line) => line.entryId === undefined)).toBe(true);
    const saved = applyTranscriptEvent(live, { type: "message.identity", streamId: raw.streamId, entryId: "saved" }) ?? [];
    const editableParts = saved.flatMap((line) => line.parts.filter((part) => part.type === "text" || part.type === "thinking"));
    expect(editableParts).toEqual([
      { type: "thinking", text: "raw plan", displayText: "visible plan", partIndex: 2 },
      { type: "text", text: "Caption\n\n", partIndex: 3, editText: rawText },
      { type: "text", text: "\n\nFollowing text", partIndex: 3, editText: rawText },
      { type: "text", text: "Caption\n\n", partIndex: 4, editText: rawText },
      { type: "text", text: "\n\nFollowing text", partIndex: 4, editText: rawText },
    ]);
    expect(saved).toEqual(normalizeMessages([{ ...raw, entryId: "saved" }]));
  });

  it("does not invent edit indexes from a rendered-only stream during a handoff", () => {
    const rendered: ChatLine[] = [{ role: "assistant", streamId: "stream", parts: [
      { type: "thinking", text: "plan" }, { type: "text", text: "answer" },
    ] }];
    expect(applyTranscriptEvent(rendered, { type: "message.identity", streamId: "stream", entryId: "saved" }))
      .toEqual([{ ...rendered[0], entryId: "saved" }]);
  });

  it("assigns only the named stream and never overwrites a different durable entry", () => {
    const messages = normalizeMessages([
      { role: "assistant", streamId: "selected", content: "Same" },
      { role: "assistant", streamId: "other", content: "Same" },
      { role: "assistant", streamId: "selected", entryId: "other-branch", content: "Same" },
    ]);
    const event = { type: "message.identity" as const, streamId: "selected", entryId: "saved" };
    const next = applyTranscriptEvent(messages, event) ?? [];
    expect(next.map((line) => line.entryId)).toEqual(["saved", undefined, "other-branch"]);
    expect(applyTranscriptEvent(next, event)).toEqual(next);
    expect(messages[0]?.entryId).toBeUndefined();
  });

  it("hands a committed CAS bubble and its execution to the result entry without merging equal media or overwriting another branch", () => {
    const media = [{ ref: `sha256:${"a".repeat(64)}`, name: "clip.mp3", kind: "audio", mimeType: "audio/mpeg", size: 5 }];
    const call = { role: "assistant", entryId: "call-entry", content: [{ type: "toolCall", id: "media-call", name: "pi_web_send_media", arguments: {} }] };
    const result = { role: "toolResult", toolCallId: "media-call", toolName: "pi_web_send_media", content: [], details: { media }, isError: false };
    let live = applyTranscriptEvent(normalizeMessages([call]), {
      type: "tool.end", toolCallId: "media-call", toolName: "pi_web_send_media", text: "", content: [], details: { media }, isError: false,
    }) ?? [];
    expect(live.some((line) => line.mediaToolCallIds !== undefined)).toBe(false);
    live = applyTranscriptEvent(live, { type: "message.end", message: result }) ?? live;
    const event = { type: "message.identity" as const, toolCallId: "media-call", entryId: "result-entry" };
    const identified = applyTranscriptEvent(live, event) ?? [];
    const saved = normalizeMessages([call, { ...result, entryId: "result-entry" }]);
    expect(identified).toEqual(saved);
    expect(identified.find((line) => line.role === "tool")).toMatchObject({ entryId: "call-entry", toolResultEntryId: "result-entry" });
    expect(identified.find((line) => line.mediaToolCallIds !== undefined)).toMatchObject({ entryId: "result-entry", mediaToolCallIds: ["media-call"] });
    expect(live.find((line) => line.mediaToolCallIds !== undefined)?.entryId).toBeUndefined();
    expect(applyTranscriptEvent(identified, event)).toEqual(identified);

    const otherBranch = normalizeMessages([{ ...call, entryId: "other-call-entry" }, { ...result, entryId: "other-result-entry" }]);
    const equalMedia = normalizeMessages([{ ...result, toolCallId: "different-call" }]);
    expect(applyTranscriptEvent([...otherBranch, ...equalMedia, ...live], event)).toEqual([...otherBranch, ...equalMedia, ...saved]);
  });

  it("gives live and saved tool-image slices the result entry, not the coalesced call entry", () => {
    const image = { type: "image" as const, mimeType: "image/png", data: "QUJD" };
    const call = { role: "assistant", entryId: "call-entry", content: [{ type: "toolCall", id: "capture", name: "capture", arguments: {} }] };
    const result = { role: "toolResult", entryId: "result-entry", toolCallId: "capture", toolName: "capture", content: [image], isError: false };
    const initial = normalizeMessages([call]);
    const live = applyTranscriptEvent(initial, { type: "message.end", message: { ...result, entryId: undefined } }) ?? [];
    const identified = applyTranscriptEvent(live, { type: "message.identity", toolCallId: "capture", entryId: "result-entry" }) ?? [];
    const final = applyTranscriptEvent(initial, { type: "message.end", message: result }) ?? [];
    const saved = normalizeMessages([call, result]);
    const imageSlices = (lines: ChatLine[]) => groupChatMessages(lines).flatMap((group) => group.kind === "tool-image" ? [group.message] : []);
    expect(imageSlices(identified)).toEqual(imageSlices(saved));
    expect(imageSlices(final)).toEqual(imageSlices(saved));
    expect(imageSlices(identified)[0]?.entryId).toBe("result-entry");
    expect(saved[0]?.entryId).toBe("call-entry");
    expect(final[0]?.entryId).toBe("call-entry");
    expect(identified[0]?.entryId).toBe("call-entry");
  });
});

describe("applyTranscriptEvent", () => {
  it("streams thinking and text into one assistant message", () => {
    let messages: ChatLine[] = [];
    messages = applyTranscriptEvent(messages, { type: "assistant.thinking.delta", text: "pla" }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "assistant.thinking.delta", text: "n" }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "assistant.delta", text: "answer" }) ?? messages;

    expect(messages).toEqual([
      { role: "assistant", parts: [{ type: "thinking", text: "plan" }, { type: "text", text: "answer" }] },
    ]);
  });

  it("projects finalized ask_user answers identically to rehydrated history", () => {
    const rawMessage = {
      role: "custom",
      customType: ASK_USER_ANSWERS_CUSTOM_TYPE,
      content: "The user submitted answers to your questions.",
      details: askUserOutcome,
      entryId: "response-entry",
    };
    const hydrated = normalizeMessages([rawMessage]);
    const live = applyTranscriptEvent([], { type: "message.end", message: rawMessage });

    expect(live).toEqual(hydrated);
    expect(live).toEqual([{
      role: "system",
      parts: [{ type: "customMessage", customType: ASK_USER_ANSWERS_CUSTOM_TYPE,
        content: rawMessage.content, details: askUserOutcome,
        parts: [{ type: "askUserRecord", outcome: askUserOutcome }] }],
      entryId: "response-entry",
    }]);
    expect(applyTranscriptEvent(live ?? [], { type: "message.end", message: rawMessage })).toEqual(live);

    const nextOutcome = { ...askUserOutcome, askId: "ask-2" };
    const nextRawMessage = { ...rawMessage, entryId: "next-response-entry", details: nextOutcome };
    expect(applyTranscriptEvent(live ?? [], { type: "message.end", message: nextRawMessage })).toEqual([
      ...hydrated,
      ...normalizeMessages([nextRawMessage]),
    ]);
  });

  it("does not duplicate a wrapped response when a later tool result carries the same outcome", () => {
    const response = { role: "custom", customType: ASK_USER_ANSWERS_CUSTOM_TYPE,
      content: "Answers sent", details: askUserOutcome, entryId: "answer-1" };
    let live = applyTranscriptEvent([], { type: "message.end", message: response }) ?? [];
    live = applyTranscriptEvent(live, { type: "message.end", message: {
      role: "toolResult", toolName: "ask_user", toolCallId: "ask-call",
      content: "Next step", details: { superseded: askUserOutcome }, isError: false,
    } }) ?? live;
    expect(transcriptQuestionOutcomes(live).get(askUserOutcome.askId)).toEqual([askUserOutcome]);
    expect(live[0]?.parts[0]).toMatchObject({ type: "customMessage", customType: ASK_USER_ANSWERS_CUSTOM_TYPE });
  });

  it("keeps superseded ask records identical across live tool events and hydrated history", () => {
    const args = { questions: [{ id: "next", question: "Try again?", options: [] }] };
    const details = { ask: { askId: "ask-2" }, superseded: supersededAskUserOutcome };
    const finalResult = {
      role: "toolResult",
      toolCallId: "ask-call",
      toolName: "ask_user",
      content: [{ type: "text", text: "Posted a newer question set." }],
      details,
      isError: false,
    };
    const hydrated = normalizeMessages([
      { role: "assistant", content: [{ type: "toolCall", id: "ask-call", name: "ask_user", arguments: args }] },
      finalResult,
    ]);
    let live: ChatLine[] = [];

    live = applyTranscriptEvent(live, { type: "tool.start", toolName: "ask_user", toolCallId: "ask-call", summary: "", args }) ?? live;
    live = applyTranscriptEvent(live, {
      type: "tool.end",
      toolName: "ask_user",
      toolCallId: "ask-call",
      text: "Posted a newer question set.",
      content: finalResult.content,
      details,
      isError: false,
    }) ?? live;
    live = applyTranscriptEvent(live, { type: "message.end", message: finalResult }) ?? live;

    expect(live).toEqual(hydrated);
    expect(live.filter((line) => line.parts.some((part) => part.type === "askUserRecord"))).toHaveLength(1);
    expect(groupChatMessages(live).map((group) => group.kind)).toEqual(["group", "message"]);
  });

  it("reconciles tool.end and message.end into one durable question, matching replay", () => {
    const args = { questions: askUserRequest.questions };
    const content = [{ type: "text", text: "Questions posted" }];
    const details = { ask: askUserRequest };
    const finalResult = { role: "toolResult", toolName: "ask_user", toolCallId: "ask-call", content, details, isError: false,
      entryId: "question-entry", timestamp: askUserRequest.askedAt };
    let live = applyTranscriptEvent([], { type: "tool.start", toolName: "ask_user", toolCallId: "ask-call", summary: "", args }) ?? [];
    live = applyTranscriptEvent(live, { type: "message.append", message: { role: "user", content: "Intervening conversation" } }) ?? live;
    live = applyTranscriptEvent(live, { type: "tool.end", toolName: "ask_user", toolCallId: "ask-call", text: "Questions posted", content, details, isError: false }) ?? live;
    expect(live.flatMap((line) => line.parts).some((part) => part.type === "askUserQuestion")).toBe(false);
    live = applyTranscriptEvent(live, { type: "message.end", message: finalResult }) ?? live;
    expect(live).toEqual(normalizeMessages([
      { role: "assistant", content: [{ type: "toolCall", id: "ask-call", name: "ask_user", arguments: args }] },
      { role: "user", content: "Intervening conversation" }, finalResult,
    ]));
    expect(live.flatMap((line) => line.parts).filter((part) => part.type === "askUserQuestion")).toHaveLength(1);

    const later = applyTranscriptEvent(live, { type: "assistant.delta", text: "Continue" }) ?? live;
    const reconciled = applyTranscriptEvent(later, { type: "message.end", message: finalResult }) ?? later;
    expect(reconciled.at(-1)).toEqual(textMessage("assistant", "Continue"));
    expect(openTranscriptQuestion(reconciled, { historyReady: true, writable: true, messageEnd: 4, messageTotal: 4 })).toBeUndefined();
  });

  it.each([
    { details: {}, isError: false },
    { details: undefined, isError: false },
    { details: { ask: { askId: "malformed" } }, isError: false },
    { details: { ask: askUserRequest }, isError: true },
  ])("uses the final message when an extension replaces provisional ask details (%j)", (replacement) => {
    const args = { questions: askUserRequest.questions };
    const content = [{ type: "text", text: "Questions posted" }];
    const finalResult = { role: "toolResult", toolName: "ask_user", toolCallId: "ask-call", content, ...replacement };
    let live = applyTranscriptEvent([], { type: "tool.start", toolName: "ask_user", toolCallId: "ask-call", summary: "", args }) ?? [];
    live = applyTranscriptEvent(live, { type: "tool.end", toolName: "ask_user", toolCallId: "ask-call", text: "Questions posted", content,
      details: { ask: askUserRequest, superseded: supersededAskUserOutcome }, isError: false }) ?? live;
    live = applyTranscriptEvent(live, { type: "message.end", message: finalResult }) ?? live;

    expect(live).toEqual(normalizeMessages([
      { role: "assistant", content: [{ type: "toolCall", id: "ask-call", name: "ask_user", arguments: args }] }, finalResult,
    ]));
    expect(live.flatMap((line) => line.parts).some((part) => part.type === "askUserQuestion" || part.type === "askUserRecord")).toBe(false);
  });

  it.each([{ content: [] }, { content: "" }, { content: [{ type: "text", text: "" }] }])("keeps an empty result after a question closed in live and replay (%j)", ({ content }) => {
    const args = { command: "true" };
    const call = { role: "assistant", content: [{ type: "toolCall", id: "other", name: "bash", arguments: args }] };
    const question = { role: "toolResult", toolName: "ask_user", content: [], details: { ask: askUserRequest }, isError: false };
    const result = { role: "toolResult", toolName: "bash", toolCallId: "other", content, isError: false, entryId: "empty-result" };
    const tail = { historyReady: true, writable: true, messageEnd: 3, messageTotal: 3 };
    // Both a coalesced result and a page starting after its call must retain chronology.
    for (const history of [[call, question], [question]]) {
      const before = normalizeMessages(history);
      expect(openTranscriptQuestion(before, tail)).toEqual(askUserRequest);
      const replay = normalizeMessages([...history, result]);
      expect(openTranscriptQuestion(replay, tail)).toBeUndefined();
      for (const type of ["message.end", "message.append"] as const) {
        const live = applyTranscriptEvent(before, { type, message: result }) ?? before;
        expect(openTranscriptQuestion(live, tail)).toBeUndefined();
        expect(live.at(-1)?.entryId).toBe("empty-result");
        // Without the call, live uses an execution card and replay a result card.
        if (history.length === 2) expect(live).toEqual(replay);
      }
    }
  });

  it.each([true, false])("keeps a question open through a passive notice but closes on a coalesced result (display=%s)", (display) => {
    const call = { role: "assistant", content: [{ type: "toolCall", id: "other", name: "bash", arguments: {} }] };
    const question = { role: "toolResult", toolName: "ask_user", content: [], details: { ask: askUserRequest }, isError: false };
    const notice = { role: "custom", customType: "extension.notice", content: "Build finished", display };
    const result = { role: "toolResult", toolName: "bash", toolCallId: "other", content: [], isError: false, entryId: "later-result" };
    const history = [call, question, notice];
    const tail = { historyReady: true, writable: true, messageEnd: 4, messageTotal: 4 };
    const before = normalizeMessages(history);
    const beforeLive = applyTranscriptEvent(normalizeMessages([call, question]), { type: "message.append", message: notice }) ?? before;
    expect(openTranscriptQuestion(before, tail)).toEqual(askUserRequest);
    expect(openTranscriptQuestion(beforeLive, tail)).toEqual(askUserRequest);
    const replay = normalizeMessages([...history, result]);
    const live = applyTranscriptEvent(beforeLive, { type: "message.end", message: result }) ?? beforeLive;
    expect(openTranscriptQuestion(replay, tail)).toBeUndefined();
    expect(openTranscriptQuestion(live, tail)).toBeUndefined();
    expect(replay.at(-1)?.entryId).toBe("later-result");
    expect(live.at(-1)?.entryId).toBe("later-result");
  });

  it("does not fragment later technical groups merely because history contains a question", () => {
    const question = { role: "toolResult", toolName: "ask_user", content: [], details: { ask: askUserRequest }, isError: false };
    const continuation = { role: "user", content: "Continue" };
    const args = { command: "true" };
    const call = (id: string) => ({ role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: args }] });
    const result = (id: string) => ({ role: "toolResult", toolName: "bash", toolCallId: id, content: [], isError: false });
    let live = normalizeMessages([question, continuation]);
    for (const id of ["first", "second"]) {
      live = applyTranscriptEvent(live, { type: "tool.start", toolName: "bash", toolCallId: id, summary: "", args }) ?? live;
      live = applyTranscriptEvent(live, { type: "tool.end", toolName: "bash", toolCallId: id, text: "", content: [], isError: false }) ?? live;
      live = applyTranscriptEvent(live, { type: "message.end", message: result(id) }) ?? live;
    }
    const replay = normalizeMessages([question, continuation, call("first"), result("first"), call("second"), result("second")]);
    expect(live).toEqual(replay);
    expect(live.flatMap((line) => line.parts).some((part) => part.type === "toolResultBoundary")).toBe(false);
    const groups = groupChatMessages(live);
    expect(groups.map((group) => group.kind)).toEqual(["group", "message", "message", "group"]);
    expect(groups.at(-1)).toMatchObject({ kind: "group", messages: [{ message: { role: "tool" } }, { message: { role: "tool" } }] });
  });

  it("supersedes assistant text when a later result updates an earlier tool card in live and saved history", () => {
    const call = { role: "assistant", entryId: "call", content: [{ type: "toolCall", id: "read", name: "read", arguments: {} }] };
    const reply = { role: "assistant", entryId: "reply", content: "Partial" };
    const result = { role: "toolResult", entryId: "result", toolCallId: "read", toolName: "read", content: "done", isError: false };
    const live = applyTranscriptEvent(normalizeMessages([call, reply]), { type: "message.end", message: result });
    expect(conversationTail(live ?? [])?.entryId).toBe("result");
    expect(conversationTail(normalizeMessages([call, reply, result]))?.entryId).toBe("result");
  });

  it("retains a later tool result's position when updating a call before a question", () => {
    const args = { command: "echo later" };
    let live = applyTranscriptEvent([], { type: "tool.start", toolName: "bash", toolCallId: "other", summary: "", args }) ?? [];
    const question = { role: "toolResult", toolName: "ask_user", toolCallId: "ask-call", content: [{ type: "text", text: "Questions posted" }], details: { ask: askUserRequest }, isError: false };
    // A tool call can be present in a stream snapshot before its finalized result.
    live = seedStreamingPartial(live, { role: "assistant", content: [{ type: "toolCall", id: "ask-call", name: "ask_user", arguments: { questions: askUserRequest.questions } }] });
    live = applyTranscriptEvent(live, { type: "message.end", message: question }) ?? live;
    const result = { role: "toolResult", toolName: "bash", toolCallId: "other", content: [{ type: "text", text: "later" }], isError: false, entryId: "later-result" };
    live = applyTranscriptEvent(live, { type: "tool.end", toolName: "bash", toolCallId: "other", text: "later", content: result.content, isError: false }) ?? live;
    live = applyTranscriptEvent(live, { type: "message.end", message: result }) ?? live;
    expect(live).toEqual(normalizeMessages([
      { role: "assistant", content: [{ type: "toolCall", id: "other", name: "bash", arguments: args }] },
      { role: "assistant", content: [{ type: "toolCall", id: "ask-call", name: "ask_user", arguments: { questions: askUserRequest.questions } }] }, question, result,
    ]));
    expect(openTranscriptQuestion(live, { historyReady: true, writable: true, messageEnd: 4, messageTotal: 4 })).toBeUndefined();
  });

  it.each([undefined, "stream-1"])("closes a question for an empty streaming partial and finalized invisible entry (identity: %s)", (streamId) => {
    const question: ChatLine = { role: "tool", parts: [{ type: "askUserQuestion", ask: askUserRequest }] };
    const emptyAssistant = { role: "assistant", content: [], entryId: "later-empty", ...(streamId === undefined ? {} : { streamId }) };
    const tail = { historyReady: true, writable: true, messageEnd: 2, messageTotal: 2 };
    const history = normalizeMessages([question, emptyAssistant]);
    expect(openTranscriptQuestion(history, tail)).toBeUndefined();
    expect(seedStreamingPartial([question], emptyAssistant)).toEqual(history);
    expect(applyTranscriptEvent([question], { type: "message.end", message: emptyAssistant })).toEqual(history);
    expect(applyTranscriptEvent([question], { type: "message.append", message: emptyAssistant })).toEqual(history);
    if (streamId !== undefined) {
      const started = applyTranscriptEvent([question], { type: "assistant.start", message: emptyAssistant }) ?? [];
      const finalized = applyTranscriptEvent(started, { type: "message.end", message: emptyAssistant }) ?? [];
      expect(finalized).toEqual(history);
      expect(openTranscriptQuestion(finalized, tail)).toBeUndefined();
    }
    expect(groupChatMessages(history).map((group) => group.kind)).toEqual(["message"]);
  });

  it("never projects failed live ask payloads or in-progress tool arguments as questions", () => {
    const details = { ask: askUserRequest };
    let live = applyTranscriptEvent([], { type: "tool.start", toolName: "ask_user", toolCallId: "ask-call", summary: "", args: { questions: askUserRequest.questions } }) ?? [];
    live = applyTranscriptEvent(live, { type: "tool.update", toolName: "ask_user", toolCallId: "ask-call", text: "partial", details }) ?? live;
    live = applyTranscriptEvent(live, { type: "tool.end", toolName: "ask_user", toolCallId: "ask-call", text: "failed", details, isError: true }) ?? live;
    expect(live.flatMap((line) => line.parts).some((part) => part.type === "askUserQuestion")).toBe(false);
    expect(live[0]?.parts[0]).toMatchObject({ type: "toolExecution", status: "error", resultText: "failed" });
  });

  it("reconciles custom entries by durable identity, not equal fallback text", () => {
    const first = { role: "custom", customType: "extension.card", content: "same", details: { card: 1 }, entryId: "card-1" };
    const second = { ...first, details: { card: 2 }, entryId: "card-2" };
    const third = { ...first, customType: "other.card", entryId: "card-3" };
    let live: ChatLine[] = [];
    for (const message of [first, second, third]) {
      live = applyTranscriptEvent(live, { type: "message.end", message }) ?? live;
    }
    const revised = { ...first, details: { card: "updated" } };
    live = applyTranscriptEvent(live, { type: "message.append", message: revised }) ?? live;
    live = applyTranscriptEvent(live, { type: "message.end", message: revised }) ?? live;
    expect(live).toEqual(normalizeMessages([revised, second, third]));
    expect(live).toHaveLength(3);
    const ordinary = { role: "system", content: "same" };
    expect(applyTranscriptEvent(live, { type: "message.end", message: ordinary })).toEqual([
      ...live, textMessage("system", "same"),
    ]);
  });

  it("keeps identityless custom messages, including details-only cards, distinct", () => {
    const card = { role: "custom", customType: "extension.card", content: "", details: { card: true } };
    let live = applyTranscriptEvent([], { type: "message.end", message: card }) ?? [];
    live = applyTranscriptEvent(live, { type: "message.end", message: card }) ?? live;
    expect(live).toEqual(normalizeMessages([card, card]));
    expect(live).toHaveLength(2);
    for (const type of ["message.end", "message.append"] as const) {
      expect(applyTranscriptEvent(live, { type, message: { ...card, display: false } }) ?? live).toEqual(live);
    }
  });

  it("reconciles delivery of one response but keeps two replies to the same question", () => {
    const response = { role: "custom", customType: ASK_USER_ANSWERS_CUSTOM_TYPE, content: "Answers sent", details: askUserOutcome, entryId: "answer-1" };
    let live = applyTranscriptEvent([], { type: "message.append", message: response }) ?? [];
    live = applyTranscriptEvent(live, { type: "message.end", message: response }) ?? live;
    const another = { ...response, entryId: "answer-2", details: { ...askUserOutcome, closedAt: "2026-07-20T10:06:00.000Z" } };
    live = applyTranscriptEvent(live, { type: "message.end", message: another }) ?? live;
    const identicalNewEntry = { ...another, entryId: "answer-3" };
    live = applyTranscriptEvent(live, { type: "message.end", message: identicalNewEntry }) ?? live;
    expect(live).toEqual(normalizeMessages([response, another, identicalNewEntry]));
    expect(live).toHaveLength(3);
  });

  it("preserves equal human responses when live messages have no durable entry IDs", () => {
    const response = { role: "custom", customType: ASK_USER_ANSWERS_CUSTOM_TYPE, content: "Answers sent", details: askUserOutcome };
    let live = applyTranscriptEvent([], { type: "message.end", message: response }) ?? [];
    live = applyTranscriptEvent(live, { type: "message.end", message: response }) ?? live;
    expect(live).toEqual(normalizeMessages([response, response]));
    expect(live).toHaveLength(2);
  });

  it("replaces the streamed assistant message with the finalized history shape", () => {
    const streamed: ChatLine[] = [
      textMessage("user", "question"),
      { role: "assistant", parts: [{ type: "thinking", text: "partial" }, { type: "text", text: "partial answer" }] },
    ];

    expect(applyTranscriptEvent(streamed, { type: "message.end", message: finalAssistant })).toEqual([
      textMessage("user", "question"),
      {
        role: "assistant",
        parts: [{ type: "thinking", text: "plan" }, { type: "text", text: "answer" }],
        meta: { timestamp: "2026-05-09T12:00:00.000Z", model: { provider: "test", id: "model" } },
      },
    ]);
  });

  it("replaces streamed skill reads when the finalized assistant tool call arrives after the tool result", () => {
    const streamed: ChatLine[] = [
      { role: "skill", parts: [{ type: "skillRead", name: "playwright", path: "/skills/playwright/SKILL.md" }] },
      { role: "tool", parts: [{ type: "toolResult", toolName: "read", text: "skill content", isError: false }] },
    ];

    expect(applyTranscriptEvent(streamed, {
      type: "message.end",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "read", arguments: { path: "/skills/playwright/SKILL.md" } }],
        timestamp: "2026-05-09T12:00:00.000Z",
      },
    })).toEqual([
      { role: "skill", parts: [{ type: "skillRead", name: "playwright", path: "/skills/playwright/SKILL.md" }], meta: { timestamp: "2026-05-09T12:00:00.000Z" } },
      { role: "tool", parts: [{ type: "toolResult", toolName: "read", text: "skill content", isError: false }] },
    ]);
  });

  it("appends finalized assistant errors that have no displayable content", () => {
    expect(applyTranscriptEvent([textMessage("user", "question")], {
      type: "message.end",
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "provider returned 500",
        timestamp: "2026-05-09T12:00:00.000Z",
        provider: "anthropic",
        model: "claude-sonnet",
      },
    })).toEqual([
      textMessage("user", "question"),
      { role: "system", parts: [{ type: "text", text: "Model response failed: provider returned 500", presentation: { kind: "modelError", detail: "provider returned 500" } }], meta: { timestamp: "2026-05-09T12:00:00.000Z", model: { provider: "anthropic", id: "claude-sonnet" } } },
    ]);
  });

  it("replaces streamed assistant text and keeps the finalized error line", () => {
    const streamed: ChatLine[] = [
      textMessage("user", "question"),
      textMessage("assistant", "partial"),
    ];

    expect(applyTranscriptEvent(streamed, {
      type: "message.end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "partial answer" }],
        stopReason: "error",
        errorMessage: "connection lost",
        timestamp: "2026-05-09T12:00:00.000Z",
      },
    })).toEqual([
      textMessage("user", "question"),
      { ...textMessage("assistant", "partial answer"), meta: { timestamp: "2026-05-09T12:00:00.000Z" } },
      { role: "system", parts: [{ type: "text", text: "Model response failed: connection lost", presentation: { kind: "modelError", detail: "connection lost" } }], meta: { timestamp: "2026-05-09T12:00:00.000Z" } },
    ]);
  });

  it("replaces streamed thinking and skill reads when the finalized assistant message includes thinking", () => {
    const streamed: ChatLine[] = [
      { role: "assistant", parts: [{ type: "thinking", text: "load skill" }] },
      { role: "skill", parts: [{ type: "skillRead", name: "playwright", path: "/skills/playwright/SKILL.md" }] },
      { role: "tool", parts: [{ type: "toolResult", toolName: "read", text: "skill content", isError: false }] },
    ];

    expect(applyTranscriptEvent(streamed, {
      type: "message.end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "load skill" },
          { type: "toolCall", name: "read", arguments: { path: "/skills/playwright/SKILL.md" } },
        ],
        timestamp: "2026-05-09T12:00:00.000Z",
      },
    })).toEqual([
      { role: "assistant", parts: [{ type: "thinking", text: "load skill" }, { type: "skillRead", name: "playwright", path: "/skills/playwright/SKILL.md" }], meta: { timestamp: "2026-05-09T12:00:00.000Z" } },
      { role: "tool", parts: [{ type: "toolResult", toolName: "read", text: "skill content", isError: false }] },
    ]);
  });

  it("replaces streamed skill reads when finalized paths differ but the skill name matches", () => {
    const streamed: ChatLine[] = [
      { role: "skill", parts: [{ type: "skillRead", name: "playwright", path: "skills/playwright/SKILL.md" }] },
      { role: "tool", parts: [{ type: "toolResult", toolName: "read", text: "skill content", isError: false }] },
    ];

    expect(applyTranscriptEvent(streamed, {
      type: "message.end",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "read", arguments: { path: "/home/user/.agents/skills/playwright/SKILL.md" } }],
        timestamp: "2026-05-09T12:00:00.000Z",
      },
    })).toEqual([
      { role: "skill", parts: [{ type: "skillRead", name: "playwright", path: "/home/user/.agents/skills/playwright/SKILL.md" }], meta: { timestamp: "2026-05-09T12:00:00.000Z" } },
      { role: "tool", parts: [{ type: "toolResult", toolName: "read", text: "skill content", isError: false }] },
    ]);
  });

  it("keeps edit tool preview and result updates on one execution card", () => {
    let messages: ChatLine[] = [];
    messages = applyTranscriptEvent(messages, { type: "tool.start", toolName: "edit", toolCallId: "edit-1", summary: "src/app.ts", args: { path: "src/app.ts", edits: [{ oldText: "old", newText: "new" }] } }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "tool.update", toolName: "edit", toolCallId: "edit-1", text: "Edit preview computed.", details: { preview: { diff: "-1 old\n+1 new", firstChangedLine: 1 } } }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "tool.end", toolName: "edit", toolCallId: "edit-1", text: "ok", isError: false, content: [{ type: "text", text: "ok" }], details: { diff: "-1 old\n+1 new", firstChangedLine: 1 } }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "message.end", message: { role: "toolResult", toolCallId: "edit-1", toolName: "edit", content: [{ type: "text", text: "ok" }], details: { diff: "-1 old\n+1 new", firstChangedLine: 1 }, isError: false } }) ?? messages;

    expect(messages).toEqual([
      {
        role: "tool",
        parts: [{
          type: "toolExecution",
          toolCallId: "edit-1",
          toolName: "edit",
          summary: "src/app.ts",
          args: { path: "src/app.ts", edits: [{ oldText: "old", newText: "new" }] },
          status: "success",
          resultText: "ok",
          content: [{ type: "text", text: "ok" }],
          details: { diff: "-1 old\n+1 new", firstChangedLine: 1 },
          preview: { diff: "-1 old\n+1 new", firstChangedLine: 1 },
        }],
      },
    ]);
  });

  it("projects live tool-result images and reconciles final content and metadata", () => {
    const provisionalImage = { type: "image" as const, mimeType: "image/png", data: "UFJFVklFVw==" };
    const finalImage = { type: "image" as const, mimeType: "image/png", data: "RklOQUw=" };
    const finalContent = [{ type: "text", text: "Read image file [image/png]" }, finalImage];
    const timestamp = "2026-07-13T22:00:00.000Z";
    let messages: ChatLine[] = [];

    messages = applyTranscriptEvent(messages, { type: "tool.start", toolName: "read", toolCallId: "read-image-1", summary: "image.png", args: { path: "image.png" } }) ?? messages;
    messages = applyTranscriptEvent(messages, {
      type: "tool.end",
      toolName: "read",
      toolCallId: "read-image-1",
      text: "Read image file [image/png]\n[image]",
      isError: false,
      content: [{ type: "text", text: "Read image file [image/png]" }, provisionalImage],
      details: { source: "tool.end" },
    }) ?? messages;

    expect(messages[0]?.parts.filter((part) => part.type === "image")).toEqual([provisionalImage]);

    messages = applyTranscriptEvent(messages, {
      type: "message.end",
      message: {
        role: "toolResult",
        toolCallId: "read-image-1",
        toolName: "read",
        content: finalContent,
        details: { source: "message.end" },
        isError: false,
        timestamp,
      },
    }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "assistant.delta", text: "done" }) ?? messages;

    const finalizedToolLine: ChatLine = {
      role: "tool",
      parts: [{
        type: "toolExecution",
        toolCallId: "read-image-1",
        toolName: "read",
        summary: "image.png",
        args: { path: "image.png" },
        status: "success",
        resultText: "Read image file [image/png]",
        content: finalContent,
        details: { source: "message.end" },
      }, finalImage],
      meta: { timestamp },
    };
    expect(messages).toEqual([finalizedToolLine, textMessage("assistant", "done")]);
    expect(groupChatMessages(messages)).toEqual([
      { kind: "group", startIndex: 0, endIndex: 0, messages: [{ index: 0, message: { ...finalizedToolLine, parts: [finalizedToolLine.parts[0]] } }] },
      { kind: "tool-image", index: 0, message: { ...finalizedToolLine, parts: [finalImage] }, toolName: "read" },
      { kind: "message", index: 1, message: textMessage("assistant", "done") },
    ]);
  });

  it("keeps image-only live tool results visible without inventing text", () => {
    const image = { type: "image" as const, mimeType: "image/webp", data: "QUJD" };
    let messages: ChatLine[] = [];

    messages = applyTranscriptEvent(messages, { type: "tool.start", toolName: "capture", toolCallId: "capture-1", summary: "screenshot" }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "tool.end", toolName: "capture", toolCallId: "capture-1", text: "[image]", isError: false, content: [image] }) ?? messages;
    messages = applyTranscriptEvent(messages, {
      type: "message.end",
      message: { role: "toolResult", toolCallId: "capture-1", toolName: "capture", content: [image], isError: false },
    }) ?? messages;

    expect(messages).toEqual([{
      role: "tool",
      parts: [{
        type: "toolExecution",
        toolCallId: "capture-1",
        toolName: "capture",
        summary: "screenshot",
        status: "success",
        resultText: "",
        content: [image],
      }, image],
    }]);
    expect(groupChatMessages(messages).map((group) => group.kind)).toEqual(["group", "tool-image"]);
  });

  it("keeps repeated final tool-result events idempotent", () => {
    const image = { type: "image" as const, mimeType: "image/png", data: "RklOQUw=" };
    const finalEvent = {
      type: "message.end" as const,
      message: {
        role: "toolResult",
        toolCallId: "read-image-repeat",
        toolName: "read",
        content: [{ type: "text", text: "Read image file [image/png]" }, image],
        isError: false,
        timestamp: "2026-07-13T22:00:00.000Z",
      },
    };
    let messages: ChatLine[] = [];

    messages = applyTranscriptEvent(messages, { type: "tool.start", toolName: "read", toolCallId: "read-image-repeat", summary: "image.png" }) ?? messages;
    messages = applyTranscriptEvent(messages, {
      type: "tool.end",
      toolName: "read",
      toolCallId: "read-image-repeat",
      text: "Read image file [image/png]\n[image]",
      isError: false,
      content: finalEvent.message.content,
    }) ?? messages;
    messages = applyTranscriptEvent(messages, finalEvent) ?? messages;
    messages = applyTranscriptEvent(messages, finalEvent) ?? messages;

    expect(messages).toHaveLength(1);
    expect(messages[0]?.parts.filter((part) => part.type === "toolExecution")).toHaveLength(1);
    expect(messages[0]?.parts.filter((part) => part.type === "image")).toEqual([image]);
    expect(messages[0]?.meta).toEqual({ timestamp: "2026-07-13T22:00:00.000Z" });
  });

  it("matches hydrated history for technical execution and visible image content", () => {
    const image = { type: "image" as const, mimeType: "image/png", data: "QUJD" };
    const timestamp = "2026-07-13T22:00:00.000Z";
    const finalResult = {
      role: "toolResult",
      toolCallId: "read-history-parity",
      toolName: "read",
      content: [{ type: "text", text: "Read image file [image/png]" }, image],
      details: { path: "image.png" },
      isError: false,
      timestamp,
    };
    const historyGroups = groupChatMessages(normalizeMessages([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "read-history-parity", name: "read", arguments: { path: "image.png" } }],
      },
      finalResult,
    ]));
    let liveMessages: ChatLine[] = [];

    liveMessages = applyTranscriptEvent(liveMessages, {
      type: "tool.start",
      toolName: "read",
      toolCallId: "read-history-parity",
      summary: "image.png",
      args: { path: "image.png" },
    }) ?? liveMessages;
    liveMessages = applyTranscriptEvent(liveMessages, {
      type: "tool.end",
      toolName: "read",
      toolCallId: "read-history-parity",
      text: "Read image file [image/png]\n[image]",
      isError: false,
      content: finalResult.content,
      details: finalResult.details,
    }) ?? liveMessages;
    liveMessages = applyTranscriptEvent(liveMessages, { type: "message.end", message: finalResult }) ?? liveMessages;

    const liveGroups = groupChatMessages(liveMessages);
    const technicalParts = (groups: ReturnType<typeof groupChatMessages>) => groups.flatMap((group) => group.kind === "group"
      ? group.messages.flatMap(({ message }) => message.parts.filter((part) => part.type === "toolExecution"))
      : []);
    const visibleImages = (groups: ReturnType<typeof groupChatMessages>) => groups.flatMap((group) => group.kind !== "group"
      ? group.message.parts.filter((part) => part.type === "image")
      : []);
    const visibleImageMeta = (groups: ReturnType<typeof groupChatMessages>) => {
      for (const group of groups) {
        if (group.kind !== "group" && group.message.parts.some((part) => part.type === "image")) return group.message.meta;
      }
      return undefined;
    };

    expect(historyGroups.map((group) => group.kind)).toEqual(["group", "tool-image"]);
    expect(liveGroups.map((group) => group.kind)).toEqual(["group", "tool-image"]);
    expect(technicalParts(liveGroups)).toEqual(technicalParts(historyGroups));
    expect(visibleImages(liveGroups)).toEqual(visibleImages(historyGroups));
    expect(visibleImageMeta(historyGroups)).toEqual({ timestamp });
    expect(visibleImageMeta(liveGroups)).toEqual({ timestamp });
  });

  it("appends one media bubble line per pi_web_send_media call during live streaming", () => {
    const media = [{ path: "cards/audio.mp3", kind: "audio", mimeType: "audio/mpeg", size: 5 }];
    let messages: ChatLine[] = [];
    messages = applyTranscriptEvent(messages, { type: "tool.start", toolName: "pi_web_send_media", toolCallId: "media-1", summary: "cards/audio.mp3", args: { paths: ["cards/audio.mp3"] } }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "tool.end", toolName: "pi_web_send_media", toolCallId: "media-1", text: "sent", isError: false, content: [{ type: "text", text: "sent" }], details: { media } }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "message.end", message: { role: "toolResult", toolCallId: "media-1", toolName: "pi_web_send_media", content: [{ type: "text", text: "sent" }], details: { media }, isError: false } }) ?? messages;

    expect(messages).toHaveLength(2);
    expect(messages[0]?.parts[0]).toMatchObject({ type: "toolExecution", toolName: "pi_web_send_media", status: "success" });
    expect(messages[1]).toMatchObject({
      role: "assistant",
      mediaToolCallIds: ["media-1"],
      parts: [{ type: "media", kind: "audio", path: "cards/audio.mp3", mimeType: "audio/mpeg", size: 5 }],
    });
  });

  it("keeps committed media in order alongside independently identified assistant streams", () => {
    const firstMedia = [{ path: "cards/front.png", kind: "image", mimeType: "image/png", size: 4 }];
    const secondMedia = [{ path: "cards/back.png", kind: "image", mimeType: "image/png", size: 5 }];
    let messages: ChatLine[] = [textMessage("user", "show both")];
    messages = applyTranscriptEvent(messages, { type: "assistant.delta", text: "Front", streamId: "front" }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "tool.start", toolName: "pi_web_send_media", toolCallId: "media-1", summary: "front", args: {} }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "tool.end", toolName: "pi_web_send_media", toolCallId: "media-1", text: "sent", isError: false, content: [], details: { media: firstMedia } }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "message.end", message: { role: "toolResult", toolName: "pi_web_send_media", toolCallId: "media-1", content: [], details: { media: firstMedia }, isError: false } }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "assistant.delta", text: "Back", streamId: "back" }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "tool.start", toolName: "pi_web_send_media", toolCallId: "media-2", summary: "back", args: {} }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "tool.end", toolName: "pi_web_send_media", toolCallId: "media-2", text: "sent", isError: false, content: [], details: { media: secondMedia } }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "message.end", message: { role: "toolResult", toolName: "pi_web_send_media", toolCallId: "media-2", content: [], details: { media: secondMedia }, isError: false } }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "assistant.delta", text: "Done", streamId: "done" }) ?? messages;

    expect(messages.filter((line) => line.role === "assistant").flatMap((line) => line.parts)).toEqual([
      { type: "text", text: "Front" },
      { type: "media", kind: "image", path: "cards/front.png", mimeType: "image/png", size: 4 },
      { type: "text", text: "Back" },
      { type: "media", kind: "image", path: "cards/back.png", mimeType: "image/png", size: 5 },
      { type: "text", text: "Done" },
    ]);
    expect(messages.filter((line) => line.role === "tool")).toHaveLength(2);
  });

  it("does not replace a committed media line with a later assistant message", () => {
    const streamed: ChatLine[] = [
      textMessage("user", "show it"),
      {
        role: "assistant",
        mediaToolCallIds: ["media-1"],
        parts: [
          { type: "media", kind: "image", path: "cards/front.png", mimeType: "image/png", size: 4 },
        ],
      },
    ];

    expect(applyTranscriptEvent(streamed, {
      type: "message.end",
      message: { role: "assistant", content: [{ type: "text", text: "Final after" }], timestamp: "2026-05-09T12:00:00.000Z" },
    })).toEqual([
      textMessage("user", "show it"),
      {
        role: "assistant",
        mediaToolCallIds: ["media-1"],
        parts: [
          { type: "media", kind: "image", path: "cards/front.png", mimeType: "image/png", size: 4 },
        ],
      },
      {
        role: "assistant", parts: [{ type: "text", text: "Final after" }],
        meta: { timestamp: "2026-05-09T12:00:00.000Z" },
      },
    ]);
  });

  it("waits for committed media, reconciles replay, and removes invalidated provisional details", () => {
    const media = [{ kind: "audio", ref: `sha256:${"a".repeat(64)}`, name: "clip.mp3", mimeType: "audio/mpeg", size: 3 }];
    const result = { role: "toolResult", toolCallId: "media-commit", toolName: "pi_web_send_media", content: [], details: { media }, isError: false, entryId: "saved-media" };
    let lines = applyTranscriptEvent([], { type: "tool.end", toolName: "pi_web_send_media", toolCallId: "media-commit", text: "sent", content: [], details: { media }, isError: false }) ?? [];
    expect(lines.flatMap((line) => line.parts).some((part) => part.type === "media")).toBe(false);
    lines = applyTranscriptEvent(lines, { type: "message.end", message: result }) ?? lines;
    expect(lines.filter((line) => line.mediaToolCallIds !== undefined)).toHaveLength(1);
    expect(applyTranscriptEvent(lines, { type: "message.end", message: result })).toEqual(lines);
    lines = applyTranscriptEvent(lines, { type: "message.end", message: { ...result, details: undefined } }) ?? lines;
    expect(lines.flatMap((line) => line.parts).some((part) => part.type === "media")).toBe(false);
  });

  it("does not append media bubbles for failed pi_web_send_media calls", () => {
    let messages: ChatLine[] = [];
    messages = applyTranscriptEvent(messages, { type: "tool.start", toolName: "pi_web_send_media", toolCallId: "media-2", summary: "x", args: {} }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "tool.end", toolName: "pi_web_send_media", toolCallId: "media-2", text: "Path does not exist", isError: true, content: [], details: undefined }) ?? messages;

    expect(messages).toHaveLength(1);
    expect(messages[0]?.parts[0]).toMatchObject({ type: "toolExecution", status: "error" });
  });

  it("does not merge consecutive streamed skill reads", () => {
    let messages: ChatLine[] = [];
    messages = applyTranscriptEvent(messages, { type: "tool.start", toolName: "read", toolCallId: "1", summary: "", args: { path: "/skills/playwright/SKILL.md" } }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "tool.start", toolName: "read", toolCallId: "2", summary: "", args: { path: "/skills/sentry-cli/SKILL.md" } }) ?? messages;

    expect(messages).toEqual([
      { role: "skill", parts: [{ type: "skillRead", name: "playwright", path: "/skills/playwright/SKILL.md", toolCallId: "1" }] },
      { role: "skill", parts: [{ type: "skillRead", name: "sentry-cli", path: "/skills/sentry-cli/SKILL.md", toolCallId: "2" }] },
    ]);
  });

  it("ignores duplicate streamed skill read starts", () => {
    let messages: ChatLine[] = [];
    messages = applyTranscriptEvent(messages, { type: "tool.start", toolName: "read", toolCallId: "1", summary: "", args: { path: "/skills/playwright/SKILL.md" } }) ?? messages;
    messages = applyTranscriptEvent(messages, { type: "tool.start", toolName: "read", toolCallId: "1", summary: "", args: { path: "/skills/playwright/SKILL.md" } }) ?? messages;

    expect(messages).toEqual([
      { role: "skill", parts: [{ type: "skillRead", name: "playwright", path: "/skills/playwright/SKILL.md", toolCallId: "1" }] },
    ]);
  });

  it("replaces multiple streamed skill reads with the finalized grouped skill message", () => {
    const firstTool: ChatLine = { role: "tool", parts: [{ type: "toolExecution", toolCallId: "read-1", toolName: "read", summary: "/skills/code-quality-architecture/SKILL.md", status: "success", resultText: "content" }] };
    const secondTool: ChatLine = { role: "tool", parts: [{ type: "toolExecution", toolCallId: "read-2", toolName: "read", summary: "/skills/relay/SKILL.md", status: "success", resultText: "content" }] };
    const thirdTool: ChatLine = { role: "tool", parts: [{ type: "toolExecution", toolCallId: "read-3", toolName: "read", summary: "/skills/skill-creator/SKILL.md", status: "success", resultText: "content" }] };
    const streamed: ChatLine[] = [
      { role: "skill", parts: [{ type: "skillRead", name: "code-quality-architecture", path: "/skills/code-quality-architecture/SKILL.md", toolCallId: "read-1" }] },
      firstTool,
      { role: "skill", parts: [{ type: "skillRead", name: "relay", path: "/skills/relay/SKILL.md", toolCallId: "read-2" }] },
      secondTool,
      { role: "skill", parts: [{ type: "skillRead", name: "skill-creator", path: "/skills/skill-creator/SKILL.md", toolCallId: "read-3" }] },
      thirdTool,
    ];

    expect(applyTranscriptEvent(streamed, {
      type: "message.end",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "read-1", name: "read", arguments: { path: "/skills/code-quality-architecture/SKILL.md" } },
          { type: "toolCall", id: "read-2", name: "read", arguments: { path: "/skills/relay/SKILL.md" } },
          { type: "toolCall", id: "read-3", name: "read", arguments: { path: "/skills/skill-creator/SKILL.md" } },
        ],
        timestamp: "2026-05-09T12:00:00.000Z",
      },
    })).toEqual([
      {
        role: "skill",
        parts: [
          { type: "skillRead", name: "code-quality-architecture", path: "/skills/code-quality-architecture/SKILL.md", toolCallId: "read-1" },
          { type: "skillRead", name: "relay", path: "/skills/relay/SKILL.md", toolCallId: "read-2" },
          { type: "skillRead", name: "skill-creator", path: "/skills/skill-creator/SKILL.md", toolCallId: "read-3" },
        ],
        meta: { timestamp: "2026-05-09T12:00:00.000Z" },
      },
      firstTool,
      secondTool,
      thirdTool,
    ]);
  });

  it("ignores streamed skill read starts that are already in a finalized grouped skill message", () => {
    const messages: ChatLine[] = [
      {
        role: "skill",
        parts: [
          { type: "skillRead", name: "code-quality-architecture", path: "/skills/code-quality-architecture/SKILL.md", toolCallId: "read-1" },
          { type: "skillRead", name: "relay", path: "/skills/relay/SKILL.md", toolCallId: "read-2" },
        ],
        meta: { timestamp: "2026-05-09T12:00:00.000Z" },
      },
      { role: "tool", parts: [{ type: "toolExecution", toolCallId: "read-1", toolName: "read", summary: "/skills/code-quality-architecture/SKILL.md", status: "success", resultText: "content" }] },
    ];

    expect(applyTranscriptEvent(messages, { type: "tool.start", toolName: "read", toolCallId: "read-2", summary: "", args: { path: "/skills/relay/SKILL.md" } })).toEqual(messages);
  });

  it("allows the same skill read after a user boundary", () => {
    const messages: ChatLine[] = [
      { role: "skill", parts: [{ type: "skillRead", name: "playwright", path: "/skills/playwright/SKILL.md" }] },
      textMessage("user", "load it again"),
    ];

    expect(applyTranscriptEvent(messages, { type: "tool.start", toolName: "read", toolCallId: "", summary: "", args: { path: "/skills/playwright/SKILL.md" } })).toEqual([
      ...messages,
      { role: "skill", parts: [{ type: "skillRead", name: "playwright", path: "/skills/playwright/SKILL.md" }] },
    ]);
  });

  it("does not merge different finalized user messages", () => {
    const messages = [textMessage("user", "first queued prompt")];

    expect(applyTranscriptEvent(messages, { type: "message.end", message: { role: "user", content: "second queued prompt" } })).toEqual([
      textMessage("user", "first queued prompt"),
      textMessage("user", "second queued prompt"),
    ]);
  });

  it("does not merge optimistic user messages after an aborted turn", () => {
    const messages = [textMessage("user", "stopped prompt")];

    expect(applyTranscriptEvent(messages, { type: "message.append", message: { role: "user", content: "new prompt" } })).toEqual([
      textMessage("user", "stopped prompt"),
      textMessage("user", "new prompt"),
    ]);
  });

  it("replaces a new optimistic user message instead of duplicating it after an aborted turn", () => {
    let messages: ChatLine[] = [textMessage("user", "stopped prompt")];
    messages = applyTranscriptEvent(messages, { type: "message.append", message: { role: "user", content: "new prompt" } }) ?? messages;

    expect(applyTranscriptEvent(messages, { type: "message.end", message: { role: "user", content: "new prompt", timestamp: "2026-05-09T12:00:00.000Z" } })).toEqual([
      textMessage("user", "stopped prompt"),
      { ...textMessage("user", "new prompt"), meta: { timestamp: "2026-05-09T12:00:00.000Z" } },
    ]);
  });

  it("seeds empty stream state as a no-op", () => {
    const messages = [textMessage("user", "question")];
    expect(seedStreamingSnapshot(messages, { partial: null, tools: [] })).toBe(messages);
    expect(seedStreamingPartial(messages, null)).toBe(messages);
    expect(seedStreamingPartial(messages, undefined)).toBe(messages);
  });

  it("seeds an in-flight assistant partial with text and thinking so live deltas append onto it", () => {
    const seeded = seedStreamingSnapshot([textMessage("user", "question")], {
      partial: {
        role: "assistant",
        content: [{ type: "thinking", thinking: "plan" }, { type: "text", text: "partial" }],
      },
      tools: [],
    });

    expect(seeded).toEqual([
      textMessage("user", "question"),
      { role: "assistant", parts: [{ type: "thinking", text: "plan" }, { type: "text", text: "partial" }] },
    ]);

    // A live delta continues the seeded assistant message rather than starting a new one.
    expect(applyTranscriptEvent(seeded, { type: "assistant.delta", text: " answer" })).toEqual([
      textMessage("user", "question"),
      { role: "assistant", parts: [{ type: "thinking", text: "plan" }, { type: "text", text: "partial answer" }] },
    ]);
  });

  it.each([undefined, "stream-1"])("merges a running-tool snapshot with its partial call while preserving stream identity (%s)", (streamId) => {
    const seeded = seedStreamingSnapshot([textMessage("user", "run it")], {
      partial: {
        role: "assistant",
        ...(streamId === undefined ? {} : { streamId }),
        content: [{ type: "toolCall", id: "tool-1", name: "bash", arguments: { command: "ls" } }],
      },
      tools: [
        { type: "tool.start", toolName: "bash", toolCallId: "tool-1", summary: "ls", args: { command: "ls" } },
        { type: "tool.update", toolName: "bash", toolCallId: "tool-1", text: "partial output" },
      ],
    });

    expect(seeded).toEqual([
      textMessage("user", "run it"),
      ...(streamId === undefined ? [] : [{ role: "assistant", parts: [], streamId }]),
      { role: "tool", ...(streamId === undefined ? {} : { streamId }), parts: [{ type: "toolExecution", toolCallId: "tool-1", toolName: "bash", summary: "ls", args: { command: "ls" }, status: "running", resultText: "partial output" }] },
    ]);
  });

  it("merges a running-tool snapshot into the pending card already committed in history", () => {
    const history: ChatLine[] = [
      textMessage("user", "run it"),
      { role: "tool", parts: [{ type: "toolExecution", toolCallId: "tool-1", toolName: "bash", summary: "ls", args: { command: "ls" }, status: "pending" }] },
    ];

    expect(seedStreamingSnapshot(history, {
      partial: null,
      tools: [
        { type: "tool.start", toolName: "bash", toolCallId: "tool-1", summary: "ls", args: { command: "ls" } },
        { type: "tool.update", toolName: "bash", toolCallId: "tool-1", text: "partial output" },
      ],
    })).toEqual([
      textMessage("user", "run it"),
      { role: "tool", parts: [{ type: "toolExecution", toolCallId: "tool-1", toolName: "bash", summary: "ls", args: { command: "ls" }, status: "running", resultText: "partial output" }] },
    ]);
  });

  it("replaces an optimistic user message when the finalized text matches", () => {
    const messages = [textMessage("user", "sent prompt")];

    expect(applyTranscriptEvent(messages, { type: "message.end", message: { role: "user", content: "sent prompt", timestamp: "2026-05-09T12:00:00.000Z" } })).toEqual([
      { ...textMessage("user", "sent prompt"), meta: { timestamp: "2026-05-09T12:00:00.000Z" } },
    ]);
  });
});
