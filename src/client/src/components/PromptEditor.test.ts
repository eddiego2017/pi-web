import { describe, expect, it, vi } from "vitest";
import { PromptEditor } from "./PromptEditor";

describe("PromptEditor completion updates", () => {
  it("does not schedule a Lit render for ordinary prose input", async () => {
    const editor = new PromptEditor();
    const requestUpdate = vi.spyOn(editor, "requestUpdate");
    const refreshCompletions: unknown = Reflect.get(editor, "refreshCompletions");
    if (!isAsyncMethod(refreshCompletions)) throw new Error("PromptEditor.refreshCompletions is not callable");

    await refreshCompletions.call(editor);

    expect(requestUpdate).not.toHaveBeenCalled();
  });
});

function isAsyncMethod(value: unknown): value is (this: PromptEditor) => Promise<void> {
  return typeof value === "function";
}
