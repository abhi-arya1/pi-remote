#!/usr/bin/env node
/**
 * Zero-install bootstrapper for pi-remote.
 * Resolves `@earendil-works/*`, `ws`, and `jiti` directly from Pi's managed
 * release `node_modules` via `module.registerHooks` — no `npm install` or
 * `node_modules` symlink required.
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerPiModuleResolver } from "../src/resolver.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

try {
	registerPiModuleResolver(rootDir);
} catch (err) {
	console.error(`pi-remote: ${err?.message || err}`);
	process.exit(1);
}

await import(pathToFileURL(path.join(rootDir, "src", "cli.ts")).href);
