import { beforeEach, describe, expect, it, vi } from "vitest";
import { initialAppState, type AppState } from "../appState";
import type { CommandResult, SessionTreeSnapshot } from "../api";
import { SessionController } from "./sessionController";
import { InMemorySessionSelectionMemory } from "./sessionSelection";
import { defaultApi, deferred, emptyTranscriptApi, FakeSocket, MemoryStorage, oldSession, replacementSession } from "./sessionController.testSupport";

const tree: SessionTreeSnapshot = { nodes: [{ id: "assistant", parentId: null, kind: "assistant", summary: "answer" }], activeLeafId: "assistant", activePathIds: ["assistant"] };

beforeEach(() => { Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true }); });

describe("message mutation ownership", () => {
  it("gets a fresh leaf and sends it to the captured machine without opening a tree dialog", async () => {
    let state: AppState = { ...initialAppState(), selectedSession: oldSession };
    const runCommand = vi.fn<typeof defaultApi.runCommand>(() => Promise.resolve({ type: "tree", tree }));
    const editMessage = vi.fn<typeof defaultApi.editMessage>(() => Promise.resolve({ edited: true }));
    const controller = new SessionController(() => state, (patch) => { state = { ...state, ...patch }; }, () => undefined,
      new InMemorySessionSelectionMemory(), { api: { ...emptyTranscriptApi, runCommand, editMessage }, socket: new FakeSocket() });
    await controller.editMessage("assistant", 2, "replacement");
    expect(editMessage).toHaveBeenCalledExactlyOnceWith(oldSession, "assistant", 2, "replacement", "assistant", "local");
    expect(state.treeDialog).toBeUndefined();
    controller.dispose();
  });

  it("never mutates a newly selected conversation after the leaf read resolves", async () => {
    let state: AppState = { ...initialAppState(), selectedSession: oldSession };
    const read = deferred<CommandResult>();
    const editMessage = vi.fn<typeof defaultApi.editMessage>();
    const controller = new SessionController(() => state, (patch) => { state = { ...state, ...patch }; }, () => undefined,
      new InMemorySessionSelectionMemory(), { api: { ...defaultApi, runCommand: () => read.promise, editMessage }, socket: new FakeSocket() });
    const action = controller.editMessage("assistant", 0, "old conversation draft");
    const rejection = expect(action).rejects.toThrow();
    state = { ...state, selectedSession: replacementSession };
    read.resolve({ type: "tree", tree });
    await rejection;
    expect(editMessage).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("rejects a leaf read retired by navigation even before the selected state has changed", async () => {
    let state: AppState = { ...initialAppState(), selectedSession: oldSession };
    let current = true;
    const read = deferred<CommandResult>();
    const editMessage = vi.fn<typeof defaultApi.editMessage>();
    const controller = new SessionController(() => state, (patch) => { state = { ...state, ...patch }; }, () => undefined,
      new InMemorySessionSelectionMemory(), { api: { ...defaultApi, runCommand: () => read.promise, editMessage }, socket: new FakeSocket(),
        beginNavigationOperation: (scope) => ({ generation: 1, scope, isCurrent: () => current }) });
    try {
      const action = controller.editMessage("assistant", 0, "old tab draft");
      const rejected = expect(action).rejects.toThrow();
      current = false;
      read.resolve({ type: "tree", tree });
      await rejected;
      expect(editMessage).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it("propagates a failed edit so the inline editor does not discard unsaved text", async () => {
    let state: AppState = { ...initialAppState(), selectedSession: oldSession };
    const controller = new SessionController(() => state, (patch) => { state = { ...state, ...patch }; }, () => undefined,
      new InMemorySessionSelectionMemory(), { api: { ...defaultApi, runCommand: () => Promise.resolve({ type: "tree", tree }),
        editMessage: () => Promise.reject(new Error("stale leaf")) }, socket: new FakeSocket() });
    await expect(controller.editMessage("assistant", 0, "keep draft")).rejects.toThrow("stale leaf");
    controller.dispose();
  });
});
