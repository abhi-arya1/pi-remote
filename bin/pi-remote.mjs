#!/usr/bin/env node
/**
 * Bootstrapper that resolves Pi's managed release node_modules so pi-remote
 * can directly import `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`,
 * and `ws` without duplicating Pi's dependency tree.
 *
 * Works on both Linux (abhia) and macOS (abhi mbp) as long as Pi is installed.
 */
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function findPiNodeModules() {
	if (process.env.PI_NODE_MODULES && existsSync(process.env.PI_NODE_MODULES)) {
		return process.env.PI_NODE_MODULES;
	}
	const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
	const currentVersionPath = path.join(agentDir, "install", "current-version");
	if (existsSync(currentVersionPath)) {
		const version = readFileSync(currentVersionPath, "utf8").trim();
		const candidate = path.join(agentDir, "install", "releases", version, "node_modules");
		if (existsSync(candidate)) return candidate;
	}
	const localModules = path.join(rootDir, "node_modules");
	if (existsSync(path.join(localModules, "@earendil-works", "pi-coding-agent"))) {
		return localModules;
	}
	return undefined;
}

const piNodeModules = findPiNodeModules();
if (!piNodeModules) {
	console.error(
		"pi-remote: Could not locate Pi's node_modules (checked ~/.pi/agent/install/current-version and ./node_modules).\n" +
			"Install Pi (https://pi.dev) or set PI_NODE_MODULES=/path/to/node_modules.",
	);
	process.exit(1);
}

// Re-exec node with NODE_PATH + --experimental-strip-types (native in Node 22.19+/24+/26+)
// so we can import TypeScript modules from pi-remote AND sibling ../pi-extensions directly.
const entry = path.join(rootDir, "src", "cli.ts");
const existingNodePath = process.env.NODE_PATH ? `${piNodeModules}${path.delimiter}${process.env.NODE_PATH}` : piNodeModules;

// Create/refresh a local node_modules symlink to Pi's node_modules if missing,
// because ESM resolution ignores NODE_PATH and walks parent node_modules directories.
const localNodeModules = path.join(rootDir, "node_modules");
if (!existsSync(localNodeModules)) {
	try {
		const { symlinkSync } = await import("node:fs");
		symlinkSync(piNodeModules, localNodeModules, "dir");
	} catch (err) {
		console.error(`pi-remote: failed to symlink ${localNodeModules} -> ${piNodeModules}:`, err?.message || err);
		process.exit(1);
	}
}

const child = spawn(
	process.execPath,
	["--no-warnings", entry, ...process.argv.slice(2)],
	{
		stdio: "inherit",
		env: {
			...process.env,
			NODE_PATH: existingNodePath,
			PI_REMOTE_ROOT: rootDir,
			PI_NODE_MODULES: piNodeModules,
		},
	},
);

child.on("exit", (code, signal) => {
	if (signal) process.kill(process.pid, signal);
	process.exit(code ?? 0);
});
