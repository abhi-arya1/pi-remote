import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, MarkdownTransformer, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { importPiInternal } from "./pi-internals.ts";

export interface ResolvedExtensions {
	extensionsDir?: string;
	themePath?: string;
	themeName: string;
	theme: Theme;
	tuiTurboTargets: string[];
	markdownTransformers: MarkdownTransformer[];
	toolRendererResolvers: Array<(toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined>;
	loadedExtensions: string[];
	warnings: string[];
}

/**
 * Locate the colocated `pi-extensions` repo (../pi-extensions by default,
 * or $PI_EXTENSIONS_DIR, or ~/Code/pi-extensions, or ~/.pi/agent).
 */
export function findPiExtensionsDir(): string | undefined {
	const root = process.env.PI_REMOTE_ROOT;
	const candidates = [
		process.env.PI_EXTENSIONS_DIR,
		root ? path.resolve(root, "..", "pi-extensions") : undefined,
		path.join(os.homedir(), "Code", "pi-extensions"),
		path.join(os.homedir(), "code", "pi-extensions"),
		root ? path.join(root, "ui-cache") : undefined,
		path.join(os.homedir(), ".local", "share", "pi-remote", "ui-cache"),
		path.join(os.homedir(), ".pi", "agent"),
	].filter((p): p is string => Boolean(p));

	for (const dir of candidates) {
		if (existsSync(path.join(dir, "extensions", "compact-ui.ts")) || existsSync(path.join(dir, "themes", "clean-dark.json"))) {
			return dir;
		}
	}
	return undefined;
}

/**
 * Load clean-dark theme from colocated pi-extensions (falling back to ~/.pi/agent/themes or built-in dark).
 */
export async function loadColocatedTheme(
	extensionsDir?: string,
	themeName = "clean-dark",
): Promise<{ themePath?: string; themeName: string; theme: Theme }> {
	const themeMod = await importPiInternal("modes/interactive/theme/theme.js");
	const candidates = [
		extensionsDir ? path.join(extensionsDir, "themes", `${themeName}.json`) : undefined,
		path.join(os.homedir(), ".pi", "agent", "themes", `${themeName}.json`),
	].filter((p): p is string => Boolean(p));

	for (const p of candidates) {
		if (existsSync(p)) {
			try {
				const loaded = themeMod.loadThemeFromPath(p);
				themeMod.setThemeInstance(loaded);
				return { themePath: p, themeName, theme: loaded };
			} catch {
				// try next candidate
			}
		}
	}

	themeMod.initTheme(themeName, false);
	return { themeName, theme: themeMod.theme };
}

/**
 * Load pure-UI hooks from `abhi-arya1/pi-extensions` (`tui-turbo-core.ts`,
 * `compact-ui.ts`, and `themes/clean-dark.json`) on the client.
 *
 * - `tui-turbo-core.ts` patches `@earendil-works/pi-tui` in-place (Container
 *   prefix reuse + O(log N) mouse hit-testing, TuiMainScreen diff fast-paths,
 *   TuiAltScreen + ScrollView virtual resize, AltScreenSearchIndex incremental
 *   indexing).
 * - `compact-ui.ts` registers the exact same tool cards and thinking/user
 *   markdown transforms as local Pi.
 */
export async function loadClientUiExtensions(extensionsDir?: string): Promise<ResolvedExtensions> {
	const dir = extensionsDir ?? findPiExtensionsDir();
	const { themePath, themeName, theme } = await loadColocatedTheme(dir);
	const markdownTransformers: MarkdownTransformer[] = [];
	const toolRendererResolvers: Array<(toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined> = [];
	const loadedExtensions: string[] = [];
	const warnings: string[] = [];
	let tuiTurboTargets: string[] = [];

	// 1. Install tui-turbo patches directly on the live @earendil-works/pi-tui prototypes
	//    (Node native TS + registerPiModuleResolver ensures the exact same ESM module instance).
	const turboCandidates = [
		dir ? path.join(dir, "lib", "tui-turbo-core.ts") : undefined,
		path.join(os.homedir(), ".pi", "agent", "lib", "tui-turbo-core.ts"),
	].filter((p): p is string => Boolean(p));

	const turboPath = turboCandidates.find((p) => existsSync(p));
	if (turboPath) {
		try {
			const turboMod: any = await import(pathToFileURL(turboPath).href);
			if (typeof turboMod?.installTuiTurbo === "function") {
				let AltScreenSearchIndexClass: { prototype: Record<string, any> } | undefined;
				try {
					const piModules =
						process.env.PI_NODE_MODULES ||
						path.join(process.env.PI_REMOTE_ROOT || process.cwd(), "node_modules");
					const searchModPath = path.join(piModules, "@earendil-works", "pi-tui", "dist", "alt-screen-search.js");
					if (existsSync(searchModPath)) {
						const searchMod = await import(pathToFileURL(searchModPath).href);
						AltScreenSearchIndexClass = searchMod?.AltScreenSearchIndex;
					}
				} catch {
					// optional
				}
				const stats = turboMod.installTuiTurbo(
					AltScreenSearchIndexClass ? { AltScreenSearchIndexClass } : {},
				);
				tuiTurboTargets = Array.isArray(stats?.patchedTargets) ? [...stats.patchedTargets] : [];
				loadedExtensions.push(turboPath);
			}
		} catch (err: any) {
			warnings.push(`Failed to load tui-turbo-core.ts (${turboPath}): ${err?.message || err}`);
		}
	}

	// 2. Load compact-ui.ts via jiti with aliases to Pi's node_modules
	const compactUiCandidates = [
		dir ? path.join(dir, "extensions", "compact-ui.ts") : undefined,
		path.join(os.homedir(), ".pi", "agent", "extensions", "compact-ui.ts"),
	].filter((p): p is string => Boolean(p));

	const compactUiPath = compactUiCandidates.find((p) => existsSync(p));
	if (compactUiPath) {
		try {
			const { createJiti } = await import("jiti");
			const piModules =
				process.env.PI_NODE_MODULES ||
				path.join(process.env.PI_REMOTE_ROOT || process.cwd(), "node_modules");
			const jiti = createJiti(import.meta.url, {
				interopDefault: true,
				alias: {
					"@earendil-works/pi-coding-agent": path.join(piModules, "@earendil-works", "pi-coding-agent", "dist", "index.js"),
					"@earendil-works/pi-tui": path.join(piModules, "@earendil-works", "pi-tui", "dist", "index.js"),
					"@earendil-works/pi-ai": path.join(piModules, "@earendil-works", "pi-ai", "dist", "index.js"),
					"@earendil-works/pi-agent-core": path.join(piModules, "@earendil-works", "pi-agent-core", "dist", "index.js"),
				},
			});
			const mod: any = await jiti.import(compactUiPath);
			const factory = typeof mod === "function" ? mod : mod?.default;
			if (typeof factory === "function") {
				const shimApi: Partial<ExtensionAPI> = {
					on: () => {},
					registerCommand: () => {},
					registerShortcut: () => {},
					registerFlag: () => {},
					registerTool: () => {},
					registerMarkdownTransformer: (fn: MarkdownTransformer) => {
						markdownTransformers.push(fn);
					},
					registerToolRenderer: (resolver: any) => {
						toolRendererResolvers.push(resolver);
					},
				};
				factory(shimApi as ExtensionAPI);
				loadedExtensions.push(compactUiPath);
			}
		} catch (err: any) {
			warnings.push(`Failed to load compact-ui.ts (${compactUiPath}): ${err?.message || err}`);
		}
	} else {
		warnings.push(
			"Could not find compact-ui.ts (clone github.com/abhi-arya1/pi-extensions next to pi-remote or set PI_EXTENSIONS_DIR).",
		);
	}

	return {
		extensionsDir: dir,
		themePath,
		themeName,
		theme,
		tuiTurboTargets,
		markdownTransformers,
		toolRendererResolvers,
		loadedExtensions,
		warnings,
	};
}

export function resolveToolRenderer(
	resolvers: ResolvedExtensions["toolRendererResolvers"],
	toolName: string,
): ToolRenderers | undefined {
	if (resolvers.length === 0) return undefined;
	let current: () => ToolRenderers | undefined = () => undefined;
	for (const resolver of resolvers) {
		const prev = current;
		current = () => resolver(toolName, prev);
	}
	try {
		return current();
	} catch {
		return undefined;
	}
}
