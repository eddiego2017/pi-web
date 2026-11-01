import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "/nested/pi-web/",
  build: {
    outDir: fileURLToPath(new URL("../../../node_modules/.cache/pi-web/chat-media-browser-fixture", import.meta.url)),
    emptyOutDir: true,
  },
});
