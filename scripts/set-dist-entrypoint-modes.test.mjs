import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const scriptPath = resolve(fileURLToPath(new URL("./set-dist-entrypoint-modes.mjs", import.meta.url)));
const tempDirs = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("set-dist-entrypoint-modes", () => {
  it("makes every package.json bin target executable without changing its contents", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-web-entrypoint-modes-"));
    tempDirs.push(root);
    await mkdir(join(root, "scripts"));
    await mkdir(join(root, "dist", "server"), { recursive: true });
    const fixtureScript = join(root, "scripts", "set-dist-entrypoint-modes.mjs");
    await writeFile(fixtureScript, await readFile(scriptPath));

    const bin = {
      "fixture-cli": "dist/cli.js",
      "fixture-server": "dist/server/index.js",
      "fixture-sessiond": "dist/server/sessiond.js",
    };
    await writeFile(join(root, "package.json"), JSON.stringify({ bin }), "utf8");
    const entrypoints = Object.values(bin).map((path) => join(root, path));
    await Promise.all(entrypoints.map(async (path) => {
      await writeFile(path, "#!/usr/bin/env node\n", { mode: 0o644 });
      await chmod(path, 0o644);
    }));

    await import(`${pathToFileURL(fixtureScript).href}?test=${Date.now().toString()}`);

    await expect(Promise.all(entrypoints.map(async (path) => (await stat(path)).mode & 0o777))).resolves.toEqual([0o755, 0o755, 0o755]);
    await expect(Promise.all(entrypoints.map((path) => readFile(path, "utf8")))).resolves.toEqual(entrypoints.map(() => "#!/usr/bin/env node\n"));
  });
});
