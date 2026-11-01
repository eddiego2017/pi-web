// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionStatus } from "../api";
import { loadDraft } from "../promptDraftStorage";
import { machineSessionKey } from "../machineKeys";
import { PromptEditor } from "./PromptEditor";
import { installPopoverFake } from "./anchoredPopup.testSupport";

installPopoverFake();

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("PromptEditor render isolation", () => {
  it("keeps ordinary prose edits inside CodeMirror without scheduling a host update", async () => {
    const editor = await mountEditor();
    const view = editor.view;
    if (view === undefined) throw new Error("Expected a mounted CodeMirror editor");
    const render = vi.spyOn(editor, "render");

    for (const text of ["Hello", "Hello world", "Hello world again"]) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: text.length } });
      expect(editor.isUpdatePending).toBe(false);
      await editor.updateComplete;
      expect(view.state.doc.toString()).toBe(text);
      expect(loadDraft(machineSessionKey("local", "session-1"))).toBe(text);
    }

    expect(render).not.toHaveBeenCalled();
    expect(editor.view).toBe(view);
  });

  it("skips token-only status renders but still updates visible model and thinking controls", async () => {
    const initialStatus: SessionStatus = {
      sessionId: "session-1", isStreaming: true, isCompacting: false, isBashRunning: false,
      pendingMessageCount: 0, queuedMessages: [],
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0,
      model: { id: "model-1", provider: "provider-1" }, thinkingLevel: "low",
    };
    const editor = await mountEditor(initialStatus);
    const view = editor.view;
    const render = vi.spyOn(editor, "render");

    editor.status = { ...initialStatus, tokens: { ...initialStatus.tokens, output: 1, total: 1 } };
    await editor.updateComplete;
    expect(render).not.toHaveBeenCalled();

    editor.status = { ...initialStatus, model: { id: "model-2", provider: "provider-2" }, thinkingLevel: "high" };
    await editor.updateComplete;
    expect(render).toHaveBeenCalledOnce();
    expect(editor.renderRoot.querySelector('[data-composer-action="model"]')?.textContent).toContain("provider-2/model-2");
    expect(editor.renderRoot.querySelector('[data-composer-action="thinking"]')?.getAttribute("title")).toContain("high");
    expect(editor.view).toBe(view);
  });
});

async function mountEditor(status?: SessionStatus): Promise<PromptEditor> {
  const editor = new PromptEditor();
  editor.sessionId = "session-1";
  editor.cwd = "/repo";
  if (status !== undefined) editor.status = status;
  document.body.append(editor);
  await editor.updateComplete;
  return editor;
}
