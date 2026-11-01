// @vitest-environment happy-dom
import { installNativeDialogFake } from "./nativeDialog.testSupport";
installNativeDialogFake();

import { afterEach, describe, expect, it, vi } from "vitest";
import type { MessageNavigationEntry } from "../messageNavigator";
import { hasRenderedModal } from "./modalLayerRegistry";
import { deepActiveElement, dialogSection, dialogSurface, pressKey, pressNativeButtonEnter, requiredElement, settleRenderedDialog, surfaceBackdrop } from "./modalSurfaceTestSupport";
import { MessageNavigatorDialog } from "./MessageNavigatorDialog";

const entries: MessageNavigationEntry[] = Array.from({ length: 12 }, (_, index) => ({
  key: `entry:${String(index)}`,
  entryId: `entry-${String(index)}`,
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
    expect(root.querySelectorAll(".message-row")).toHaveLength(10);
    expect(root.querySelector('button[aria-current="page"]')?.textContent).toBe("1");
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

    expect(root.querySelectorAll(".message-row")).toHaveLength(2);
    expect(root.querySelector('button[aria-current="page"]')?.textContent).toBe("2");
    pressKey(list, "Enter");
    expect(onPick).toHaveBeenCalledWith(entries[10]);
  });

  it("keeps the selected identity when earlier entries shift its page and display index", async () => {
    const onPick = vi.fn<(entry: MessageNavigationEntry) => void>();
    const dialog = await mountDialog(entries[9], onPick);
    dialog.entries = [
      { key: "prepended", entryId: "prepended", index: 0, projection: 0, position: 1, role: "user", preview: "Earlier" },
      ...entries.map((entry) => ({ ...entry, index: entry.index + 10, position: entry.position + 1 })),
    ];
    await dialog.updateComplete;
    const list = requiredElement(renderRoot(dialog).querySelector<HTMLElement>(".message-list"), "message list");
    pressKey(list, "Enter");
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ key: entries[9]?.key, position: 11 }));
  });

  it("keeps a provisional selection when the stream acquires a durable entry", async () => {
    const onPick = vi.fn<(entry: MessageNavigationEntry) => void>();
    const dialog = new MessageNavigatorDialog();
    const live: MessageNavigationEntry = { key: "stream:live", streamId: "live", index: 0, projection: 0, position: 1, role: "assistant", preview: "Live" };
    const later: MessageNavigationEntry = { key: "entry:later", entryId: "later", index: 1, projection: 0, position: 2, role: "user", preview: "Later" };
    dialog.entries = [live, later];
    dialog.currentEntry = live;
    dialog.onPick = onPick;
    document.body.append(dialog);
    await settleRenderedDialog(dialog);
    const saved = { ...live, key: "entry:saved", entryId: "saved" };
    dialog.entries = [saved, later];
    await dialog.updateComplete;
    const list = requiredElement(renderRoot(dialog).querySelector<HTMLElement>(".message-list"), "message list");
    pressKey(list, "Enter");
    expect(onPick).toHaveBeenCalledWith(saved);
  });

  it("lets keyboard-focused native rows own Enter instead of picking the composite selection", async () => {
    const onPick = vi.fn<(entry: MessageNavigationEntry) => void>();
    const dialog = await mountDialog(entries[9], onPick);
    const row = requiredElement(renderRoot(dialog).querySelector<HTMLButtonElement>(".message-row"), "message row");
    row.focus();
    expect(pressNativeButtonEnter(row).defaultPrevented).toBe(false);
    expect(onPick).toHaveBeenCalledExactlyOnceWith(entries[0]);
  });

  it("moves focus to the list after loading and offers retry for an incomplete index", async () => {
    const dialog = await mountDialog(entries[0], undefined, undefined, true);
    const onRetry = vi.fn();
    dialog.onRetry = onRetry;
    dialog.loading = false;
    dialog.incomplete = true;
    await settleRenderedDialog(dialog);
    expect(deepActiveElement()).toBe(renderRoot(dialog).querySelector(".message-list"));
    requiredElement(renderRoot(dialog).querySelector<HTMLButtonElement>(".load-error button"), "retry").click();
    expect(onRetry).toHaveBeenCalledOnce();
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
