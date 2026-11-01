// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppTab } from "../openSessionTabs";
import { OpenSessionsDialog } from "./OpenSessionsDialog";
import { deepActiveElement, dialogSection, dialogSurface, pressKey, requiredElement, settleRenderedDialog } from "./modalSurfaceTestSupport";
import { installNativeDialogFake } from "./nativeDialog.testSupport";

installNativeDialogFake();

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("OpenSessionsDialog", () => {
  it("uses shared modality, focuses the active tab, and restores the opener on Escape", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const dialog = new OpenSessionsDialog();
    dialog.tabs = [tab("one"), tab("two")];
    dialog.activeTabId = "two";
    dialog.onCancel = () => { dialog.remove(); };
    document.body.append(dialog);
    await settleRenderedDialog(dialog);

    expect(dialogSection(dialog).getAttribute("aria-modal")).toBe("true");
    expect(deepActiveElement()).toBe(dialog.shadowRoot?.querySelector(".session-row.selected .session-main"));
    expect(pressKey(dialogSurface(dialog), "Escape").defaultPrevented).toBe(true);
    expect(dialog.isConnected).toBe(false);
    expect(deepActiveElement()).toBe(opener);
  });

  it("keeps tab selection and tab closing as independent actions", async () => {
    const dialog = new OpenSessionsDialog();
    const selected = tab("one");
    dialog.tabs = [selected];
    dialog.onSelect = vi.fn();
    dialog.onCloseTab = vi.fn();
    document.body.append(dialog);
    await settleRenderedDialog(dialog);

    requiredElement(dialog.shadowRoot?.querySelector<HTMLButtonElement>(".close-tab"), "close tab button").click();
    expect(dialog.onCloseTab).toHaveBeenCalledWith(selected);
    expect(dialog.onSelect).not.toHaveBeenCalled();
    requiredElement(dialog.shadowRoot?.querySelector<HTMLButtonElement>(".session-main"), "select tab button").click();
    expect(dialog.onSelect).toHaveBeenCalledWith(selected);
  });
});

function tab(id: string): AppTab {
  return { id, machineId: "local", machineName: "local", sessionId: id, navigation: { machineId: "local", sessionId: id, view: "chat", surface: {} } };
}
