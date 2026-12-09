import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

let registered = false;

function hasPiPackage(nodeModulesDir) {
	return (
		Boolean(nodeModulesDir) &&
		existsSync(path.join(nodeModulesDir, "@earendil-works", "pi-coding-agent"))
	);
}

/**
 * Walk upward from a resolved `pi` binary path looking for a `node_modules`
 * directory that contains `@earendil-works/pi-coding-agent`.
 * Works for npm global, pnpm, yarn, Homebrew, nvm, volta, fnm, mise, etc.
 */
function findNodeModulesFromPiBin(piBinPath) {
	let resolved = piBinPath;
	try {
		resolved = realpathSync(piBinPath);
	} catch {
		// keep original
	}

	// If `pi` is the managed shell launcher (<agentDir>/bin/pi), check its sibling install/current-version
	const launcherAgentDir = path.dirname(path.dirname(resolved));
	const launcherCurrentVersion = path.join(launcherAgentDir, "install", "current-version");
	if (existsSync(launcherCurrentVersion)) {
		const version = readFileSync(launcherCurrentVersion, "utf8").trim();
		const candidate = path.join(launcherAgentDir, "install", "releases", version, "node_modules");
		if (hasPiPackage(candidate)) return candidate;
	}

	// Walk upward checking both `<dir>` (if named node_modules) and `<dir>/node_modules`
	// and `<dir>/lib/node_modules` (e.g. Homebrew /usr/local/bin/pi -> /usr/local/lib/node_modules)
	let cur = path.dirname(resolved);
	for (let i = 0; i < 8; i++) {
		if (path.basename(cur) === "node_modules" && hasPiPackage(cur)) {
			return cur;
		}
		const direct = path.join(cur, "node_modules");
		if (hasPiPackage(direct)) return direct;
		const libNm = path.join(cur, "lib", "node_modules");
		if (hasPiPackage(libNm)) return libNm;

		// Also check if this is a libexec/node_modules (Homebrew formula layout)
		const libexecNm = path.join(cur, "libexec", "lib", "node_modules");
		if (hasPiPackage(libexecNm)) return libexecNm;

		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return undefined;
}

function locateOnPath(cmd) {
	const pathEnv = process.env.PATH || "";
	for (const dir of pathEnv.split(path.delimiter)) {
		if (!dir) continue;
		const full = path.join(dir, cmd);
		if (existsSync(full)) return full;
	}
	return undefined;
}

function tryCommandOutput(cmd, args) {
	try {
		return execFileSync(cmd, args, {
			encoding: "utf8",
			timeout: 3000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return "";
	}
}

export function findPiNodeModules(rootDir = process.env.PI_REMOTE_ROOT || process.cwd()) {
	// 1. Explicit env override
	if (process.env.PI_NODE_MODULES && existsSync(process.env.PI_NODE_MODULES)) {
		return process.env.PI_NODE_MODULES;
	}

	// 2. Managed Pi install (~/.pi/agent/install/current-version)
	const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
	const currentVersionPath = path.join(agentDir, "install", "current-version");
	if (existsSync(currentVersionPath)) {
		const version = readFileSync(currentVersionPath, "utf8").trim();
		const candidate = path.join(agentDir, "install", "releases", version, "node_modules");
		if (hasPiPackage(candidate)) return candidate;
	}

	// 2b. Managed Pi releases dir without current-version (pick newest)
	const releasesDir = path.join(agentDir, "install", "releases");
	if (existsSync(releasesDir)) {
		try {
			const entries = readdirSync(releasesDir).sort().reverse();
			for (const ver of entries) {
				const candidate = path.join(releasesDir, ver, "node_modules");
				if (hasPiPackage(candidate)) return candidate;
			}
		} catch {
			// ignore
		}
	}

	// 3. Follow `pi` binary on PATH (npm -g, pnpm -g, brew, volta, fnm, nvm, bun, etc.)
	const piOnPath = locateOnPath("pi");
	if (piOnPath) {
		const found = findNodeModulesFromPiBin(piOnPath);
		if (found) return found;
	}

	// 4. Common global package manager roots
	const home = os.homedir();
	const commonCandidates = [
		// npm global prefix
		tryCommandOutput("npm", ["root", "-g"]),
		// pnpm global root
		tryCommandOutput("pnpm", ["root", "-g"]),
		// bun global
		path.join(home, ".bun", "install", "global", "node_modules"),
		// Homebrew Apple Silicon & Intel
		"/opt/homebrew/lib/node_modules",
		"/usr/local/lib/node_modules",
		// Local checkout node_modules
		path.join(rootDir, "node_modules"),
	];

	for (const candidate of commonCandidates) {
		if (hasPiPackage(candidate)) return candidate;
	}

	return undefined;
}

export function registerPiModuleResolver(rootDir = process.env.PI_REMOTE_ROOT || process.cwd()) {
	const piNodeModules = findPiNodeModules(rootDir);
	if (!piNodeModules) {
		const piBin = locateOnPath("pi") || "(not found on PATH)";
		throw new Error(
			`Could not locate Pi's node_modules (pi on PATH: ${piBin}). ` +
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
