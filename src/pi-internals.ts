import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Resolve Pi internal submodules (theme.js, keybindings.js, status-indicator.js, etc.)
 * from Pi's release directory, since `@earendil-works/pi-coding-agent`'s package exports
 * only expose `.` and `./rpc-entry`.
 */
export function getPiCodingAgentDist(): string {
	const piModules = process.env.PI_NODE_MODULES;
	if (piModules) {
		const candidate = path.join(piModules, "@earendil-works", "pi-coding-agent", "dist");
		if (existsSync(candidate)) return candidate;
	}
	const root = process.env.PI_REMOTE_ROOT || process.cwd();
	return path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist");
}

export async function importPiInternal<T = any>(relPath: string): Promise<T> {
	const full = path.join(getPiCodingAgentDist(), relPath);
	return (await import(pathToFileURL(full).href)) as T;
}
