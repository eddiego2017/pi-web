import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/overlays.html");
  await expect(page.locator("body")).toHaveAttribute("data-ready", "true");
});

test("message index preserves native modality, page keyboard navigation and durable jump targeting", async ({ page }) => {
  await page.getByRole("button", { name: "Toggle activity", exact: true }).focus();
  await page.evaluate(() => window.overlayFixture.openMessageNavigator());
  const dialog = page.locator("message-navigator-dialog");
  await expect(dialog.getByRole("dialog")).toBeVisible();
  const list = dialog.locator(".message-list");
  await expect(list).toBeFocused();
  // Native modality must reject attempts to focus the background conversation.
  await page.getByRole("button", { name: "Toggle activity", exact: true }).evaluate((button) => { button.focus(); });
  await expect(list).toBeFocused();
  await list.press("ArrowDown");
  const selected = dialog.locator(".message-row.selected");
  await expect(selected).toBeVisible();
  await expect(selected).toContainText("Navigator message 10");
  await list.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("chat-view .navigation-highlight")).toContainText("Navigator message 10");
  await expect(page.getByRole("button", { name: "Toggle activity", exact: true })).toBeFocused();
});

test("message index rows remain hit-testable and horizontally contained on narrow screens", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.evaluate(() => window.overlayFixture.openMessageNavigator());
  const dialog = page.locator("message-navigator-dialog");
  const list = dialog.locator(".message-list");
  await expect(list).toBeFocused();
  const overflow = await dialog.locator("header").evaluate((element) => element.getBoundingClientRect().right > innerWidth);
  expect(overflow).toBe(false);
  const row = dialog.locator(".message-row").first();
  await row.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("chat-view .navigation-highlight")).toContainText("Navigator message 0");
});
