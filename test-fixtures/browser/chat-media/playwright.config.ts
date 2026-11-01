import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import browserConfig from "../../../playwright.config";

export default defineConfig({
  ...browserConfig,
  testDir: ".",
  testMatch: "**/*.browser.ts",
  outputDir: fileURLToPath(new URL("../../../test-results/chat-media", import.meta.url)),
  use: { ...browserConfig.use, baseURL: "http://127.0.0.1:8517/nested/pi-web/", serviceWorkers: "block" },
  webServer: {
    command: "npm exec -- vite build --config test-fixtures/browser/chat-media/vite.config.ts && npm exec -- vite preview --config test-fixtures/browser/chat-media/vite.config.ts --host 127.0.0.1 --port 8517 --strictPort",
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    url: "http://127.0.0.1:8517/nested/pi-web/",
    reuseExistingServer: false,
  },
});
