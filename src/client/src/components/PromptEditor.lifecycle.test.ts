// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SlashCommand } from "../api";
import { api } from "../api";
import { machineSessionKey } from "../machineKeys";
import { loadDraft, saveDraft } from "../promptDraftStorage";
import { clearStagedAttachments, loadStagedAttachments, saveStagedAttachments, type PendingAttachment } from "../promptAttachmentStaging";
import type { PromptEditor as PromptEditorElement } from "./PromptEditor";
import { PromptEditor } from "./PromptEditor";
import { installPopoverFake } from "./anchoredPopup.testSupport";
installPopoverFake();
import type { AutocompleteMenu } from "./AutocompleteMenu";


afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("PromptEditor completion reset lifecycle", () => {
  it("adopts a session-produced draft and attachments once without sharing them between tabs", async () => {
    const sessionKey = machineSessionKey("local", "session-a");
    const attachment: PendingAttachment = { id: "file", kind: "file", name: "notes.txt", mimeType: "text/plain", data: "aGk=", size: 2 };
    saveDraft(sessionKey, "Forked prompt");
    saveStagedAttachments(sessionKey, [attachment]);
    const editor = new PromptEditor();
    editor.sessionId = "session-a";
    editor.draftKey = "tab-a";
    document.body.append(editor);
    try {
      await editor.updateComplete;
      expect(editor.view?.state.doc.toString()).toBe("Forked prompt");
      expect(loadDraft(sessionKey)).toBe("");
      expect(loadStagedAttachments(sessionKey)).toEqual([]);
      expect(editor.shadowRoot?.querySelector(".attachments")?.textContent).toContain("notes.txt");
      expect(loadStagedAttachments("tab-a")).toEqual([attachment]);

      editor.draftKey = "tab-b";
      await editor.updateComplete;
      expect(editor.view?.state.doc.toString()).toBe("");
      expect(editor.shadowRoot?.querySelector(".attachments")).toBeNull();
      editor.draftKey = "tab-a";
      await editor.updateComplete;
      expect(editor.view?.state.doc.toString()).toBe("Forked prompt");
      expect(editor.shadowRoot?.querySelector(".attachments")?.textContent).toContain("notes.txt");
    } finally {
      clearStagedAttachments(sessionKey);
      clearStagedAttachments("tab-a");
      clearStagedAttachments("tab-b");
    }
  });

  it("preserves a tab draft when another session-level draft is staged", async () => {
    const sessionKey = machineSessionKey("local", "session-a");
    saveDraft(sessionKey, "Session draft");
    saveDraft("tab-a", "Independent tab draft");
    const editor = new PromptEditor();
    editor.sessionId = "session-a";
    editor.draftKey = "tab-a";
    document.body.append(editor);
    await editor.updateComplete;
    expect(editor.view?.state.doc.toString()).toBe("Independent tab draft");
    expect(loadDraft(sessionKey)).toBe("Session draft");
  });

  it.each(["session", "machine", "tab"] as const)("synchronizes an empty %s draft without a redundant host update", async (change) => {
    const editor = new PromptEditor();
    editor.sessionId = "session-a";
    if (change === "tab") editor.draftKey = "tab-a";
    editor.cwd = "/repo";
    document.body.append(editor);
    expect(await editor.updateComplete).toBe(true);
    editor.replaceText("Hello");
    expect(await editor.updateComplete).toBe(true);
    expect(editor.view?.state.doc.toString()).toBe("Hello");

    if (change === "session") editor.sessionId = "session-b";
    else if (change === "tab") editor.draftKey = "tab-b";
    else editor.machineId = "remote-b";
    const firstComplete = await editor.updateComplete;

    expect(editor.view?.state.doc.toString()).toBe("");
    expect(editor.view?.state.selection.main.head).toBe(0);
    expect(firstComplete).toBe(true);
    expect(editor.isUpdatePending).toBe(false);
    expect(completionMenu(editor).items).toEqual([]);

    // The original machine/session draft survives switching away and back.
    if (change === "session") editor.sessionId = "session-a";
    else if (change === "tab") editor.draftKey = "tab-a";
    else editor.machineId = "local";
    expect(await editor.updateComplete).toBe(true);
    expect(editor.view?.state.doc.toString()).toBe("Hello");
    expect(editor.isUpdatePending).toBe(false);
  });

  it("clears a populated menu and resets selection when the document has no trigger", async () => {
    vi.spyOn(api, "commands").mockResolvedValue([
      { name: "tree", source: "builtin" },
      { name: "trim", source: "prompt" },
    ]);
    const editor = new PromptEditor();
    editor.sessionId = "session-a";
    editor.cwd = "/repo";
    document.body.append(editor);
    expect(await editor.updateComplete).toBe(true);
    editDocument(editor, "/tr");
    await vi.waitFor(() => {
      expect(completionMenu(editor).shadowRoot?.querySelectorAll("button")).toHaveLength(2);
    });
    const view = editor.view;
    if (view === undefined) throw new Error("Expected a mounted CodeMirror editor");
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, composed: true, cancelable: true }));
    expect(await editor.updateComplete).toBe(true);
    expect(completionMenu(editor).selectedIndex).toBe(1);

    editDocument(editor, "Hello");
    expect(await editor.updateComplete).toBe(true);
    expect(editor.isUpdatePending).toBe(false);
    expect(completionMenu(editor).items).toEqual([]);
    expect(completionMenu(editor).selectedIndex).toBe(0);
    await completionMenu(editor).updateComplete;
    expect(completionMenu(editor).shadowRoot?.querySelector("button")).toBeNull();
    expect(view.state.doc.toString()).toBe("Hello");
  });

  it.each(["document", "session", "machine", "tab"] as const)("invalidates an in-flight command request when the %s changes to a no-trigger draft", async (change) => {
    let resolveCommands!: (commands: SlashCommand[]) => void;
    const pending = new Promise<SlashCommand[]>((resolve) => { resolveCommands = resolve; });
    const commands = vi.spyOn(api, "commands").mockReturnValue(pending);
    const editor = new PromptEditor();
    editor.sessionId = "session-a";
    if (change === "tab") editor.draftKey = "tab-a";
    editor.cwd = "/repo";
    document.body.append(editor);
    expect(await editor.updateComplete).toBe(true);
    editDocument(editor, "/tr");
    expect(commands.mock.calls).toEqual([[{ id: "session-a", cwd: "/repo" }, "local"]]);

    if (change === "document") editDocument(editor, "Hello");
    else if (change === "session") editor.sessionId = "session-b";
    else if (change === "tab") editor.draftKey = "tab-b";
    else editor.machineId = "remote-b";
    const firstComplete = await editor.updateComplete;
    expect(editor.view?.state.doc.toString()).toBe(change === "document" ? "Hello" : "");
    expect(firstComplete).toBe(true);
    expect(editor.isUpdatePending).toBe(false);
    expect(completionMenu(editor).items).toEqual([]);

    resolveCommands([{ name: "tree", source: "builtin" }]);
    await pending;
    // Allow the real async refresh continuation to apply or discard its response.
    await Promise.resolve();
    expect(await editor.updateComplete).toBe(true);
    await completionMenu(editor).updateComplete;
    expect(completionMenu(editor).items).toEqual([]);
    expect(completionMenu(editor).shadowRoot?.querySelector("button")).toBeNull();
    expect(editor.view?.state.doc.toString()).toBe(change === "document" ? "Hello" : "");
    expect(editor.isUpdatePending).toBe(false);
  });
});

function editDocument(editor: PromptEditorElement, text: string): void {
  const view = editor.view;
  if (view === undefined) throw new Error("Expected a mounted CodeMirror editor");
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: text.length } });
}

function completionMenu(editor: PromptEditorElement): AutocompleteMenu {
  const menu = editor.shadowRoot?.querySelector<AutocompleteMenu>("autocomplete-menu");
  if (menu === null || menu === undefined) throw new Error("Expected the rendered completion menu");
  return menu;
}
