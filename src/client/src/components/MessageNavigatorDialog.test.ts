// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import type { MessageNavigationEntry } from "../messageNavigator";
import { hasRenderedModal } from "./modalLayerRegistry";
import { deepActiveElement, dialogSection, dialogSurface, pressKey, requiredElement, settleRenderedDialog, surfaceBackdrop } from "./modalSurfaceTestSupport";
import { MessageNavigatorDialog } from "./MessageNavigatorDialog";

const entries: MessageNavigationEntry[] = Array.from({ length: 12 }, (_, index) => ({
  index: index + 40,
  projection: 0,
  position: index + 1,
  role: index % 2 === 0 ? "user" : "assistant",
  preview: `Message preview ${String(index + 1)}`,
}));

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe("MessageNavigatorDialog", () => {
  it("renders through the shared modal layer and focuses the current page list", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const onPick = vi.fn<(entry: MessageNavigationEntry) => void>();
    const dialog = await mountDialog(entries[9], onPick);
    const root = renderRoot(dialog);

    expect(hasRenderedModal(document)).toBe(true);
    expect(dialogSection(dialog).getAttribute("aria-modal")).toBe("true");
    expect(dialogSection(dialog).getAttribute("aria-label")).toBe("Jump to message");
    expect(root.textContent).toContain("Page 1 of 2");
    expect(root.textContent).toContain("Showing 1–10 of 12");
    expect(root.querySelector(".message-row.current")?.textContent).toContain("Message preview 10");

    const list = requiredElement(root.querySelector<HTMLElement>(".message-list"), "message list");
    expect(deepActiveElement()).toBe(list);
    pressKey(list, "Enter");
    expect(onPick).toHaveBeenCalledWith(entries[9]);

    dialog.remove();
    expect(hasRenderedModal(document)).toBe(false);
    expect(deepActiveElement()).toBe(opener);
  });

  it("moves across pages with arrow keys and selects the highlighted message", async () => {
    const onPick = vi.fn<(entry: MessageNavigationEntry) => void>();
    const dialog = await mountDialog(entries[9], onPick);
    const root = renderRoot(dialog);
    const list = requiredElement(root.querySelector<HTMLElement>(".message-list"), "message list");

    pressKey(list, "ArrowDown");
    await dialog.updateComplete;

    expect(root.textContent).toContain("Page 2 of 2");
    expect(root.textContent).toContain("Showing 11–12 of 12");
    pressKey(list, "Enter");
    expect(onPick).toHaveBeenCalledWith(entries[10]);
  });

  it("delegates Escape, backdrop dismissal, and Tab focus containment to ModalSurface", async () => {
    const onClose = vi.fn();
    const dialog = await mountDialog(entries[0], undefined, onClose);
    const root = renderRoot(dialog);
    const last = requiredElement(root.querySelector<HTMLButtonElement>("button[aria-label='Next page']"), "next page button");

    last.focus();
    const tab = pressKey(last, "Tab");
    expect(tab.defaultPrevented).toBe(true);
    expect(deepActiveElement()).toBe(requiredElement(root.querySelector<HTMLButtonElement>("button[aria-label='Close message navigator']"), "close button"));

    pressKey(dialogSurface(dialog), "Escape");
    expect(onClose).toHaveBeenCalledTimes(1);

    surfaceBackdrop(dialog).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("keeps loading state inside the same registered modal surface", async () => {
    const onClose = vi.fn();
    const dialog = await mountDialog(entries[0], undefined, onClose, true);

    expect(hasRenderedModal(document)).toBe(true);
    expect(dialogSection(dialog).getAttribute("aria-label")).toBe("Loading message navigator");
    expect(renderRoot(dialog).textContent).toContain("Loading message index…");
    expect(deepActiveElement()).toBe(requiredElement(renderRoot(dialog).querySelector("button"), "loading close button"));

    pressKey(dialogSurface(dialog), "Escape");
    expect(onClose).toHaveBeenCalledOnce();
  });
});

async function mountDialog(
  currentEntry: MessageNavigationEntry | undefined,
  onPick?: (entry: MessageNavigationEntry) => void,
  onClose?: () => void,
  loading = false,
): Promise<MessageNavigatorDialog> {
  const dialog = new MessageNavigatorDialog();
  dialog.entries = entries;
  dialog.loading = loading;
  if (currentEntry !== undefined) dialog.currentEntry = currentEntry;
  if (onPick !== undefined) dialog.onPick = onPick;
  if (onClose !== undefined) dialog.onClose = onClose;
  document.body.append(dialog);
  await settleRenderedDialog(dialog);
  return dialog;
}

function renderRoot(dialog: MessageNavigatorDialog): ShadowRoot {
  const root = dialog.shadowRoot;
  if (root === null) throw new Error("Expected shadow root to exist");
  return root;
}
