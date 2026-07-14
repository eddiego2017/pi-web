#!/usr/bin/env node
import { chmod, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(await readFile(resolve(repoRoot, "package.json"), "utf8"));
const binTargets = typeof packageJson.bin === "string" ? [packageJson.bin] : Object.values(packageJson.bin ?? {});

await Promise.all([...new Set(binTargets)].map((path) => chmod(resolve(repoRoot, path), 0o755)));
