#!/usr/bin/env node
import { chmod } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entrypoints = ["dist/cli.js", "dist/server/index.js", "dist/server/sessiond.js"];

await Promise.all(entrypoints.map((path) => chmod(resolve(repoRoot, path), 0o755)));
