import { expect, test as base, type Locator, type Route } from "@playwright/test";
import {
  audioHash, firstAudioName, firstImageName, imageHash, missingAudioHash,
  missingAudioName, missingImageHash, missingImageName, secondAudioName, secondImageName,
} from "./media-data";

// Run only with chat-media/playwright.config.ts; *.browser.ts stays outside the existing suite.
const origin = "http://127.0.0.1:8517";
// Deliberately independent of the production URL builder: every machine-id delimiter must stay in one segment.
const blobPrefix = "/nested/pi-web/api/machines/remote%20%2F%3F%23%25%20%E6%B8%AC%E8%A9%A6/media/blobs/";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAoAAAABgCAIAAAACdFTfAAABlElEQVR4nO3VQQ0AIBDAsFOFPuQgExfsQZMK2G+z9gEAHpu8AAA+ZMAAEDBgAAgYMAAEDBgAAgYMAAEDBoCAAQNAwIABIGDAABAwYAAIGDAABAwYAAIGDAABAwaAgAEDQMCAASBgwAAQMGAACBgwAAQMGAACBgwAAQMGgIABA0DAgAEgYMAAEDBgAAgYMAAEDBgAAgYMAAEDBoCAAQNAwIABIGDAABAwYAAIGDAABAwYAAIGDAABAwaAgAEDQMCAASBgwAAQMGAACBgwAAQMGAACBgwAAQMGgIABA0DAgAEgYMAAEDBgAAgYMAAEDBgAAgYMAAEDBoCAAQNAwIABIGDAABAwYAAIGDAABAwYAAIGDAABAwaAgAEDQMCAASBgwAAQMGAACBgwAAQMGAACBgwAAQMGgIABA0DAgAEgYMAAEDBgAAgYMAAEDBgAAgYMAAEDBoCAAQNAwIABIGDAABAwYAAIGDAABAwYAAIGDAABAwaAgAEDQMCAASBgwAAQMGAACBgwAAQMGAACBgwAAQMGgMAFffQzOUkg/MYAAAAASUVORK5CYII=", "base64");

function silentWave(): Buffer {
  const sampleRate = 8_000;
  const sampleBytes = sampleRate * 4 * 2;
  const bytes = Buffer.alloc(44 + sampleBytes);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(sampleBytes, 40);
  return bytes;
}

async function serveWave(route: Route, wave: Buffer): Promise<void> {
  const headers = { "content-type": "audio/wav", "accept-ranges": "bytes" };
  const range = route.request().headers()["range"];
  if (range === undefined) {
    await route.fulfill({ headers, body: wave });
    return;
  }
  const match = /^bytes=(\d*)-(\d*)$/u.exec(range);
  const startText = match?.[1] ?? "";
  const endText = match?.[2] ?? "";
  const start = startText === "" ? Math.max(0, wave.length - Number(endText)) : Number(startText);
  const end = startText === "" || endText === "" ? wave.length - 1 : Math.min(Number(endText), wave.length - 1);
  if (match === null || (startText === "" && endText === "") || start > end || start >= wave.length) {
    await route.fulfill({ status: 416, headers: { ...headers, "content-range": `bytes */${String(wave.length)}` }, body: "" });
    return;
  }
  await route.fulfill({ status: 206, headers: { ...headers, "content-range": `bytes ${String(start)}-${String(end)}/${String(wave.length)}` }, body: wave.subarray(start, end + 1) });
}

const test = base.extend<{ mediaRequests: string[] }>({
  mediaRequests: [async ({ context, page }, use) => {
    const requests: string[] = [];
    const unexpected: string[] = [];
    const runtimeErrors: string[] = [];
    page.on("pageerror", (error) => { runtimeErrors.push(error.message); });
    const wave = silentWave();
    // Only the built fixture's static files reach the local preview server. All CAS HTTP is fake.
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      // WebKit exposes browser-local object URLs to routing; they are not HTTP traffic.
      if (url.protocol === "blob:" && url.origin === origin) {
        await route.continue();
        return;
      }
      const hash = url.pathname.slice(blobPrefix.length);
      if (url.origin === origin && url.pathname.startsWith(blobPrefix) && url.search === "" && [imageHash, audioHash, missingImageHash, missingAudioHash].includes(hash)) {
        requests.push(request.url());
        if (hash === imageHash) await route.fulfill({ contentType: "image/png", body: png });
        else if (hash === audioHash) await serveWave(route, wave);
        else await route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"Fixture blob not found"}' });
        return;
      }
      if (url.origin === origin && (url.pathname === "/nested/pi-web/" || url.pathname === "/nested/pi-web/index.html" || url.pathname.startsWith("/nested/pi-web/assets/"))) {
        await route.continue();
        return;
      }
      unexpected.push(request.url());
      await route.abort("blockedbyclient");
    });
    try { await use(requests); }
    finally {
      expect(unexpected, "The fixture must not contact another host, app API, workspace preview or plugin backend").toEqual([]);
      expect(runtimeErrors, "Unexpected fixture or component errors").toEqual([]);
    }
  }, { auto: true }],
});

async function expectImage(image: Locator): Promise<void> {
  await image.scrollIntoViewIfNeeded();
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => ({ complete: element.complete, width: element.naturalWidth, height: element.naturalHeight })))
    .toEqual({ complete: true, width: 640, height: 96 });
}

async function expectAudio(player: Locator, name: string): Promise<void> {
  await expect(player).toBeVisible();
  await expect(player).toHaveAttribute("aria-label", name);
  expect(await player.evaluate((element: HTMLAudioElement) => element.controls)).toBe(true);
  await expect.poll(() => player.evaluate((element: HTMLAudioElement) => element.duration)).toBe(4);
  expect(await player.evaluate((element: HTMLAudioElement) => element.error)).toBeNull();
}

async function expectFits(content: Locator, entry: Locator, scroller: Locator): Promise<void> {
  await content.scrollIntoViewIfNeeded();
  const box = await content.boundingBox();
  const entryBox = await entry.boundingBox();
  const viewport = await scroller.boundingBox();
  if (box === null || entryBox === null || viewport === null) throw new Error("Missing chat media geometry");
  expect(box.width).toBeGreaterThan(0);
  expect(box.height).toBeGreaterThan(0);
  for (const area of [entryBox, viewport]) {
    expect(box.x).toBeGreaterThanOrEqual(area.x - 1);
    expect(box.x + box.width).toBeLessThanOrEqual(area.x + area.width + 1);
    expect(box.y).toBeGreaterThanOrEqual(area.y - 1);
    expect(box.y + box.height).toBeLessThanOrEqual(area.y + area.height + 1);
  }
}

async function playAndSeek(player: Locator, play: Locator): Promise<number> {
  // The fixture's trusted click invokes this exact player's real play() promise.
  await play.click();
  await expect(play).toHaveAttribute("data-play-result", "resolved");
  await expect.poll(() => player.evaluate((element: HTMLAudioElement) => !element.paused && element.currentTime > 0.1)).toBe(true);
  await player.evaluate((element: HTMLAudioElement) => { element.pause(); });
  expect(await player.evaluate((element: HTMLAudioElement) => element.paused)).toBe(true);
  await player.evaluate((element: HTMLAudioElement) => { element.currentTime = 2.5; });
  await expect.poll(() => player.evaluate((element: HTMLAudioElement) => !element.seeking && element.currentTime)).toBe(2.5);
  expect(await player.evaluate((element: HTMLAudioElement) => element.paused)).toBe(true);
  await play.click();
  await expect(play).toHaveAttribute("data-play-result", "resolved");
  await expect.poll(() => player.evaluate((element: HTMLAudioElement) => !element.paused && element.currentTime > 2.6)).toBe(true);
  return player.evaluate((element: HTMLAudioElement) => { element.pause(); return element.currentTime; });
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`CAS ChatMedia decodes, zooms and preserves individual entries at ${String(viewport.width)}px`, async ({ page, mediaRequests }) => {
    await page.setViewportSize(viewport);
    await page.goto("index.html");
    await expect(page.locator("body")).toHaveAttribute("data-ready", "true");
    const chat = page.locator("chat-view");
    const scroller = chat.locator(".chat");
    const entries = chat.locator("article:has(pi-web-chat-media)");
    await expect(entries).toHaveCount(2);
    await expect(chat.locator("pi-web-chat-media")).toHaveCount(4);
    expect(await entries.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-scroll-anchor-id"))))
      .toEqual(['m:["cas-first","assistant","message"]', 'm:["cas-second","assistant","message"]']);
    for (const [index, imageName, audioName] of [[0, firstImageName, firstAudioName], [1, secondImageName, secondAudioName]] as const) {
      const entry = entries.nth(index);
      await expect(entry.locator("pi-web-chat-media")).toHaveCount(2);
      const image = entry.getByRole("img", { name: imageName, exact: true });
      const player = entry.locator("audio");
      await expectImage(image);
      await expectAudio(player, audioName);
      await expect(image).toHaveAttribute("src", `${origin}${blobPrefix}${imageHash}`);
      await expect(player).toHaveAttribute("src", `${origin}${blobPrefix}${audioHash}`);
      await expect(entry.locator("figcaption")).toHaveText(audioName);
      await expectFits(image, entry, scroller);
      await expectFits(player, entry, scroller);
      expect(await entry.locator("figcaption").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      await entry.getByRole("button", { name: `Enlarge ${imageName}`, exact: true }).click();
      const dialog = chat.getByRole("dialog", { name: "Image preview", exact: true });
      await expect(dialog).toBeVisible();
      await expectImage(dialog.getByRole("img", { name: imageName, exact: true }));
      await expect(dialog.getByRole("img")).toHaveAttribute("src", `${origin}${blobPrefix}${imageHash}`);
      await dialog.getByRole("button", { name: "Close image", exact: true }).click();
      await expect(dialog).not.toBeVisible();
    }
    const first = await entries.nth(0).boundingBox();
    const second = await entries.nth(1).boundingBox();
    if (first === null || second === null) throw new Error("Missing individual media entries");
    expect(second.y).toBeGreaterThanOrEqual(first.y + first.height - 1);
    expect(await scroller.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(await page.locator("html").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(new Set(mediaRequests)).toEqual(new Set([`${origin}${blobPrefix}${imageHash}`, `${origin}${blobPrefix}${audioHash}`]));
  });
}

test("CAS ChatMedia playback resolves, advances and seeks without sharing player state", async ({ page }) => {
  await page.goto("index.html");
  await expect(page.locator("body")).toHaveAttribute("data-ready", "true");
  const first = page.locator(`audio[aria-label="${firstAudioName}"]`);
  const second = page.locator(`audio[aria-label="${secondAudioName}"]`);
  await expectAudio(first, firstAudioName);
  await expectAudio(second, secondAudioName);
  const pausedTime = await playAndSeek(first, page.getByRole("button", { name: "Play recording 1", exact: true }));
  expect(await second.evaluate((element: HTMLAudioElement) => ({ paused: element.paused, time: element.currentTime })))
    .toEqual({ paused: true, time: 0 });
  await second.evaluate((element: HTMLAudioElement) => { element.currentTime = 1.25; });
  await expect.poll(() => second.evaluate((element: HTMLAudioElement) => !element.seeking && element.currentTime)).toBe(1.25);
  expect(await first.evaluate((element: HTMLAudioElement) => ({ paused: element.paused, time: element.currentTime })))
    .toEqual({ paused: true, time: pausedTime });
  const playSecond = page.getByRole("button", { name: "Play recording 2", exact: true });
  await playSecond.click();
  await expect(playSecond).toHaveAttribute("data-play-result", "resolved");
  await expect.poll(() => second.evaluate((element: HTMLAudioElement) => !element.paused && element.currentTime > 1.35)).toBe(true);
  await second.evaluate((element: HTMLAudioElement) => { element.pause(); });
  expect(await first.evaluate((element: HTMLAudioElement) => ({ paused: element.paused, time: element.currentTime })))
    .toEqual({ paused: true, time: pausedTime });
});

test("missing CAS blobs fail natively without removing healthy entries or playback", async ({ page, mediaRequests }) => {
  await page.goto("index.html?missing");
  await expect(page.locator("body")).toHaveAttribute("data-ready", "true");
  const chat = page.locator("chat-view");
  const entries = chat.locator("article:has(pi-web-chat-media)");
  await expect(entries).toHaveCount(3);
  await expect(chat.locator("pi-web-chat-media")).toHaveCount(6);
  const missingImage = entries.nth(2).getByRole("img", { name: missingImageName, exact: true });
  await missingImage.scrollIntoViewIfNeeded();
  await expect(missingImage).toHaveAttribute("src", `${origin}${blobPrefix}${missingImageHash}`);
  await expect.poll(() => mediaRequests.includes(`${origin}${blobPrefix}${missingImageHash}`)).toBe(true);
  await expect.poll(() => missingImage.evaluate((element: HTMLImageElement) => ({ complete: element.complete, width: element.naturalWidth })))
    .toEqual({ complete: true, width: 0 });
  const missingAudio = entries.nth(2).locator("audio");
  await expect(missingAudio).toHaveAttribute("aria-label", missingAudioName);
  await expect(missingAudio).toHaveAttribute("src", `${origin}${blobPrefix}${missingAudioHash}`);
  await expect.poll(() => missingAudio.evaluate((element: HTMLAudioElement) => element.error?.code ?? 0)).toBeGreaterThan(0);
  const playMissing = page.getByRole("button", { name: "Play recording 3", exact: true });
  await playMissing.click();
  await expect(playMissing).toHaveAttribute("data-play-result", "rejected");
  await expect(playMissing).toHaveAttribute("data-play-error", /.+/u);
  expect(mediaRequests).toContain(`${origin}${blobPrefix}${missingAudioHash}`);
  await expect(entries.nth(2).locator("figcaption")).toHaveText(missingAudioName);
  await expectImage(entries.nth(0).getByRole("img", { name: firstImageName, exact: true }));
  const healthyAudio = entries.nth(0).locator("audio");
  await expectAudio(healthyAudio, firstAudioName);
  await playAndSeek(healthyAudio, page.getByRole("button", { name: "Play recording 1", exact: true }));
  await expect(entries).toHaveCount(3);
  await expect(entries.nth(1).getByRole("img", { name: secondImageName, exact: true })).toHaveCount(1);
  expect(await entries.nth(1).locator("audio").evaluate((element: HTMLAudioElement) => element.error)).toBeNull();
});
