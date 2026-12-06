import { expect, test, type Route } from "@playwright/test";

const date = "2026-01-01T00:00:00Z";
const project = { id: "fixture", name: "Fixture project", path: "/fixture", createdAt: date };
const workspace = { id: "main", projectId: project.id, path: project.path, label: "Main", isMain: true, effectiveConfig: {} };
const session = { id: "first", path: "/fixture/first.jsonl", cwd: project.path, created: date, modified: date, messageCount: 1, firstMessage: "Fixture conversation" };

function holdResponse() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function message(text: string) {
  return { role: "user", content: [{ type: "text", text }] };
}

test("shows in-place progress for delayed lists and cold chat, and offers retry on failure", async ({ page, isMobile }) => {
  const projects = holdResponse();
  const workspaces = holdResponse();
  const sessions = holdResponse();
  const transcript = holdResponse();
  let sessionRequests = 0;
  let historyAvailable = false;
  const latest = Array.from({ length: 25 }, (_, i) => message(`Recent message ${String(i + 1)}`));
  await page.route("**/api/machines/local/projects", async (route) => {
    await projects.promise;
    await route.fulfill({ json: [project] });
  });
  await page.route("**/api/machines/local/projects/fixture/workspaces", async (route) => {
    await workspaces.promise;
    await route.fulfill({ json: { projectId: project.id, status: "provider", ownerPluginId: "fixture", diagnostics: [], workspaces: [workspace] } });
  });
  await page.route("**/api/machines/local/sessions?*", async (route) => {
    const request = ++sessionRequests;
    await sessions.promise;
    if (request === 1) await route.fulfill({ status: 503, json: { error: "Session list temporarily unavailable" } });
    else await route.fulfill({ json: [session] });
  });
  const reply = async (route: Route) => {
    await transcript.promise;
    if (!historyAvailable) {
      await route.fulfill({ status: 400, json: { error: "History temporarily unavailable" } });
      return;
    }
    await route.fulfill({ json: {
      page: { start: 1, total: latest.length + 1, messages: latest },
      status: { sessionId: session.id, isStreaming: false, isCompacting: false, isBashRunning: false, pendingMessageCount: 0, queuedMessages: [], tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 },
      seq: 0, partial: null,
    } });
  };
  await page.route("**/api/machines/local/sessions/first/transcript-snapshot?*", reply);
  await page.route("**/api/machines/local/sessions/first/messages?*", (route) =>
    route.fulfill({ json: { start: 0, total: latest.length + 1, messages: [message("An earlier message")] } }));
  await page.routeWebSocket(/\/api\/machines\/local\/sessions\/first\/events\?/, () => undefined);

  try {
    await page.goto("/loading-feedback.html");
    await expect(page.locator("project-list").getByRole("status").filter({ hasText: "Loading projects…" })).toBeVisible();
    projects.release();
    const projectRow = page.locator('[data-project-id="fixture"]');
    await projectRow.click();
    await expect(page.locator("workspace-list").getByRole("status").filter({ hasText: "Loading workspaces…" })).toBeVisible();
    workspaces.release();
    await expect(page.locator("session-list").getByRole("status").filter({ hasText: "Loading sessions…" })).toBeVisible();
    sessions.release();
    const failure = page.locator(".route-load-error");
    await expect(failure.getByRole("alert")).toContainText("Session list temporarily unavailable");
    await expect(page.locator("session-list").getByText("Loading sessions…")).toHaveCount(0);
    await failure.getByRole("button", { name: "Retry", exact: true }).click();
    if (isMobile) await page.locator('[data-session-id="first"]').click();
    await expect(page.getByRole("status").filter({ hasText: "Loading conversation…" })).toBeVisible();
    await expect(page.locator("prompt-editor")).toBeVisible();
    transcript.release();
    const failedHistory = page.getByRole("alert", { name: "Session loading failed" });
    await expect(failedHistory).toContainText("History temporarily unavailable");
    await expect(page.getByText("Loading conversation…")).toHaveCount(0);
    historyAvailable = true;
    await failedHistory.getByRole("button", { name: "Retry", exact: true }).click();
    const chat = page.locator("chat-view");
    await expect(chat.getByText("Recent message 25", { exact: true })).toBeVisible();
    await expect(page.getByText("Loading conversation…")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Jump to message|Previous message|Next message/ })).toHaveCount(0);
    await page.getByRole("button", { name: "Jump to top", exact: true }).click();
    // Depending on the history preference, arriving at the top either pages
    // automatically or leaves the manual paging button available.
    const earlier = chat.getByText("An earlier message", { exact: true });
    const loadEarlier = chat.getByRole("button", { name: "Load earlier messages" });
    await expect(earlier.or(loadEarlier).first()).toBeVisible();
    if (await loadEarlier.isVisible()) await loadEarlier.click();
    await expect(earlier).toBeVisible();
    await page.getByRole("button", { name: "Jump to end", exact: true }).click();
    await expect(chat.getByText("Recent message 25", { exact: true })).toBeInViewport();
  } finally {
    projects.release();
    workspaces.release();
    sessions.release();
    transcript.release();
  }
});
