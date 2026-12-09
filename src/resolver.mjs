import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

let registered = false;

export function findPiNodeModules(rootDir = process.env.PI_REMOTE_ROOT || process.cwd()) {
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

export function registerPiModuleResolver(rootDir = process.env.PI_REMOTE_ROOT || process.cwd()) {
	const piNodeModules = findPiNodeModules(rootDir);
	if (!piNodeModules) {
		throw new Error(
			"Could not locate Pi's node_modules (checked ~/.pi/agent/install/current-version and ./node_modules). " +
				"Install Pi (https://pi.dev) or set PI_NODE_MODULES=/path/to/node_modules.",
		);
	}

	process.env.PI_REMOTE_ROOT = rootDir;
	process.env.PI_NODE_MODULES = piNodeModules;

	if (!registered) {
		registered = true;
		const piParentUrl = pathToFileURL(path.join(piNodeModules, "_pi_remote_resolver.js")).href;
		registerHooks({
			resolve(specifier, context, nextResolve) {
				try {
					return nextResolve(specifier, context);
				} catch (err) {
					if (
						!specifier.startsWith(".") &&
						!specifier.startsWith("/") &&
						!specifier.startsWith("node:") &&
						!specifier.startsWith("file:")
					) {
						return nextResolve(specifier, { ...context, parentURL: piParentUrl });
					}
					throw err;
				}
			},
		});
	}

	return piNodeModules;
}
