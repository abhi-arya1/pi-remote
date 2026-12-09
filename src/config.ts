import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface PiRemoteConfig {
	defaultHost?: string;
	defaultPort?: number;
	token?: string;
	extensionsDir?: string;
	tuiMode?: "fullscreen" | "regular";
}

export function getConfigDir(): string {
	return process.env.PI_REMOTE_CONFIG_DIR || path.join(os.homedir(), ".config", "pi-remote");
}

export function getConfigPath(): string {
	return path.join(getConfigDir(), "config.json");
}

export function loadConfig(): PiRemoteConfig {
	const p = getConfigPath();
	if (!existsSync(p)) return {};
	try {
		return JSON.parse(readFileSync(p, "utf8")) as PiRemoteConfig;
	} catch {
		return {};
	}
}

export function saveConfig(patch: Partial<PiRemoteConfig>): PiRemoteConfig {
	const dir = getConfigDir();
	mkdirSync(dir, { recursive: true });
	const next: PiRemoteConfig = { ...loadConfig(), ...patch };
	writeFileSync(getConfigPath(), JSON.stringify(next, null, 2) + "\n", "utf8");
	return next;
}
