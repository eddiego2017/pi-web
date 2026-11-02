import { expect, test, type Locator, type Page } from "@playwright/test";
import type { AppTabDto } from "../../src/shared/apiTypes";

const alphaLabel = "Alpha: a deliberately long session title that must not cover its close target";

function tab(id: string, label: string): AppTabDto {
  return {
    id, machineId: "local", machineName: "Fixture", projectId: "project", projectName: "Project",
    workspaceId: "workspace", workspaceLabel: "main", workspacePath: "/fixture",
    sessionId: id, sessionName: label, firstMessage: label,
    navigation: { machineId: "local", projectId: "project", workspaceId: "workspace", sessionId: id, view: "chat", tool: "fixture:files", surface: {} },
  };
}

async function ready(page: Page): Promise<void> {
  await page.goto("/app-tabs.html");
  await expect(page.locator("body")).toHaveAttribute("data-ready", "true");
}

async function mount(page: Page, tabs = [tab("alpha", alphaLabel), tab("beta", "Beta"), tab("gamma", "Gamma")]) {
  // One deterministic API boundary shared by separate pages, not fake stores or
  // a second tab-selection algorithm. Refresh is explicit: no daemon/socket.
  const epoch = "fixture-daemon";
  let revision = 1;
  let snapshot = JSON.stringify({ epoch, revision, tabs });
  const writes: unknown[] = [];
  await page.context().route("**/favicon.svg", (route) => route.fulfill({
    contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>',
  }));
  await page.context().route("**/api/tabs", async (route) => {
    const method = route.request().method();
    if (method === "GET") {
      await route.fulfill({ contentType: "application/json", body: snapshot });
      return;
    }
    if (method !== "PUT") throw new Error(`Unexpected tabs method: ${method}`);
    const body: unknown = route.request().postDataJSON();
    if (typeof body !== "object" || body === null || !("baseEpoch" in body) || !("baseRevision" in body) || !("tabs" in body) || !Array.isArray(body.tabs)) {
      throw new Error("Invalid tabs replacement");
    }
    writes.push(body);
    const accepted = body.baseEpoch === epoch && body.baseRevision === revision;
    if (accepted) snapshot = JSON.stringify({ epoch, revision: ++revision, tabs: body.tabs });
    const current: unknown = JSON.parse(snapshot);
    if (typeof current !== "object" || current === null) throw new Error("Invalid fixture snapshot");
    await route.fulfill({ json: { ...current, accepted } });
  });
  await ready(page);
  return writes;
}

function stripTab(page: Page, id: string): Locator {
  return page.locator(`session-tab-bar [data-tab-id="${id}"]`);
}

function dialogTab(dialog: Locator, label: string): Locator {
  return dialog.locator(".session-main").filter({ hasText: label });
}

async function expectInside(target: Locator, container: Locator): Promise<void> {
  await expect.poll(async () => {
    const inner = await target.boundingBox();
    const outer = await container.boundingBox();
    return inner !== null && outer !== null && inner.width > 0 && inner.height > 0
      && inner.x >= outer.x - 1 && inner.y >= outer.y - 1
      && inner.x + inner.width <= outer.x + outer.width + 1
      && inner.y + inner.height <= outer.y + outer.height + 1;
  }).toBe(true);
}

async function expectSeparate(before: Locator, after: Locator, axis: "x" | "y"): Promise<void> {
  const first = await before.boundingBox();
  const second = await after.boundingBox();
  if (!first || !second) throw new Error("Missing visible surface");
  const size = axis === "x" ? first.width : first.height;
  expect(first[axis] + size).toBeLessThanOrEqual(second[axis] + 1);
}

test("tab main/close targets stay separate with long labels and sequential keyboard focus", async ({ page }) => {
  await page.setViewportSize({ width: 1040, height: 720 });
  await mount(page);
  const alpha = stripTab(page, "alpha");
  const beta = stripTab(page, "beta");
  const gamma = stripTab(page, "gamma");
  const alphaMain = alpha.locator(".tab-main");
  await alphaMain.click();
  expect(await alpha.locator(".label").evaluate((label) => label.scrollWidth > label.clientWidth)).toBe(true);
  await expectSeparate(alphaMain, alpha.locator(".close"), "x");

  await beta.locator(".tab-main").focus();
  await expect(alphaMain).toHaveAttribute("aria-current", "page");
  await beta.locator(".tab-main").press("Enter");
  await expect(beta.locator(".tab-main")).toHaveAttribute("aria-current", "page");
  await gamma.locator(".tab-main").focus();
  await gamma.locator(".tab-main").press("Tab");
  await expect(gamma.locator(".close")).toBeFocused();
  await expect(gamma.locator(".close")).toHaveCSS("opacity", "1");
  await expect(beta.locator(".tab-main")).toHaveAttribute("aria-current", "page");
  // Closing an inactive tab must not activate it through the adjacent target.
  await alpha.locator(".close").click();
  await expect(alpha).toHaveCount(0);
  await expect(beta.locator(".tab-main")).toHaveAttribute("aria-current", "page");
  await beta.locator(".tab-main").focus();
  await beta.locator(".tab-main").press("Tab");
  await expect(beta.locator(".close")).toBeFocused();
  await beta.locator(".close").press("Enter");
  await expect(beta).toHaveCount(0);
  await expect(gamma.locator(".tab-main")).toHaveAttribute("aria-current", "page");
  await expect(page.locator('[data-surface="chat"]')).toHaveText("Gamma");
});

test("overflow controls, vertical wheel and active-tab reveal leave actions reachable", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 720 });
  await mount(page, Array.from({ length: 14 }, (_, index) => tab(`overflow-${String(index)}`, `Overflow ${String(index)}`)));
  const bar = page.locator("session-tab-bar");
  const scroller = bar.locator("#session-tabs");
  const left = bar.getByRole("button", { name: "Scroll tabs left", exact: true });
  const right = bar.getByRole("button", { name: "Scroll tabs right", exact: true });
  await expect(right).toBeEnabled();
  await expect(left).toBeDisabled();
  expect(await scroller.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  await right.click();
  await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBeGreaterThan(20);
  await expect(left).toBeEnabled();
  await left.click();
  await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBeLessThanOrEqual(1);
  await scroller.hover();
  await page.mouse.wheel(0, 180);
  await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBeGreaterThan(20);

  await bar.getByRole("button", { name: "Switch tabs", exact: true }).click();
  const dialog = page.locator("open-sessions-dialog");
  await dialogTab(dialog, "Overflow 13").click();
  await expect(dialog).toHaveCount(0);
  const last = stripTab(page, "overflow-13");
  await expect(last.locator(".tab-main")).toHaveAttribute("aria-current", "page");
  await expectInside(last, scroller);
  await expect(right).toBeDisabled();
  await expectSeparate(scroller, bar.locator(".actions"), "x");
  // A scrolled active tab must not cover the fixed switcher action.
  const switcher = bar.getByRole("button", { name: "Switch tabs", exact: true });
  await switcher.focus();
  await switcher.press("Enter");
  await expect(dialogTab(dialog, "Overflow 13")).toBeFocused();
});

test("production shell geometry survives desktop/mobile surface switching and dialog focus", async ({ page, hasTouch }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mount(page);
  const host = page.locator("app-tabs-fixture");
  const bar = host.locator("session-tab-bar");
  const tabs = host.locator("app-mobile-main-tabs");
  const workspace = host.locator("workspace-panel");
  const conversation = host.locator("conversation-layout");
  await expect(bar).toBeVisible();
  await expect(tabs).toBeHidden();
  await workspace.getByRole("button", { name: "Terminal", exact: true }).click();
  await expect(workspace.locator('[data-surface="terminal"]')).toBeVisible();
  await expect(conversation).toBeVisible();
  await expectSeparate(host.locator("main"), workspace, "x");
  await expectInside(workspace, host);

  await page.setViewportSize({ width: 390, height: 780 });
  await expect(bar).toBeHidden();
  await expect(tabs.getByRole("button", { name: "Terminal", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(conversation).toBeHidden();
  await expectInside(workspace, host);
  await expectSeparate(tabs, workspace, "y");
  await tabs.getByRole("button", { name: "Chat", exact: true }).click();
  await expect(conversation).toBeVisible();
  await expect(workspace).toBeHidden();
  const files = tabs.getByRole("button", { name: "Files", exact: true });
  if (hasTouch) await files.tap();
  else await files.click();
  await expect(workspace.locator('[data-surface="files"]')).toBeVisible();
  await expect(conversation).toBeHidden();

  // Exercise actual NavigationDialog keyboard selection inside the shell root.
  const navigationTrigger = tabs.locator("[data-navigation-trigger]");
  await navigationTrigger.focus();
  await navigationTrigger.press("Enter");
  const navigation = host.locator("navigation-dialog");
  const search = navigation.getByRole("textbox");
  await expect(search).toBeFocused();
  await search.fill("Chat");
  await search.press("Enter");
  await expect(navigation).toHaveCount(0);
  await expect(navigationTrigger).toBeFocused();
  await expect(conversation).toBeVisible();
  await expect(workspace).toBeHidden();

  const switcher = host.locator("app-context-bar").getByRole("button", { name: "Switch tabs", exact: true });
  await expectInside(switcher, host);
  await switcher.focus();
  await switcher.press("Enter");
  const dialog = host.locator("open-sessions-dialog");
  await expect(dialogTab(dialog, alphaLabel)).toBeFocused();
  await expectInside(dialog.locator("modal-surface .surface"), host);
  const row = dialog.locator(".session-row").first();
  await expectSeparate(row.locator(".session-main"), row.locator(".close-tab"), "x");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(switcher).toBeFocused();
});

test("two browser pages render shared closes on explicit refresh without sharing selection", async ({ page, context }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const writes = await mount(page);
  await stripTab(page, "beta").locator(".tab-main").click();
  const mobile = await context.newPage();
  await mobile.setViewportSize({ width: 390, height: 780 });
  await ready(mobile);
  const switcher = mobile.locator("app-context-bar").getByRole("button", { name: "Switch tabs", exact: true });
  await switcher.click();
  const dialog = mobile.locator("open-sessions-dialog");
  const alpha = dialogTab(dialog, alphaLabel);
  await expect(alpha).toHaveAttribute("aria-current", "page");
  await expect(alpha).toBeFocused();
  await expect(dialogTab(dialog, "Beta")).toHaveAttribute("aria-current", "false");

  await stripTab(page, "gamma").locator(".tab-main").click();
  await stripTab(page, "beta").locator(".close").click();
  await expect.poll(() => writes.length).toBe(1);
  await mobile.evaluate(() => window.appTabsFixture.refresh());
  await expect(dialogTab(dialog, "Beta")).toHaveCount(0);
  await expect(alpha).toHaveAttribute("aria-current", "page");
  await expect(stripTab(page, "gamma").locator(".tab-main")).toHaveAttribute("aria-current", "page");

  await dialogTab(dialog, "Gamma").click();
  await expect(dialog).toHaveCount(0);
  await expect(mobile.locator('[data-surface="chat"]')).toHaveText("Gamma");
  await stripTab(page, "alpha").locator(".tab-main").click();
  await expect(page.locator('[data-surface="chat"]')).toHaveText(alphaLabel);
  await expect(mobile.locator('[data-surface="chat"]')).toHaveText("Gamma");

  await switcher.click();
  await dialog.getByRole("button", { name: `Close ${alphaLabel} tab`, exact: true }).click();
  await expect(alpha).toHaveCount(0);
  await expect(dialogTab(dialog, "Gamma")).toHaveAttribute("aria-current", "page");
  await expect.poll(() => writes.length).toBe(2);
  await page.evaluate(() => window.appTabsFixture.refresh());
  await expect(stripTab(page, "alpha")).toHaveCount(0);
  await expect(stripTab(page, "gamma").locator(".tab-main")).toHaveAttribute("aria-current", "page");
  await mobile.close();
});
