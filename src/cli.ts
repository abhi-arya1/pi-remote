import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runRemoteClient } from "./client.ts";
import { getConfigPath, loadConfig, saveConfig } from "./config.ts";
import { startDaemon } from "./daemon.ts";
import { DEFAULT_PORT, PROTOCOL_VERSION } from "./protocol.ts";
import { DaemonConnection } from "./transport.ts";

const PUBLIC_INSTALL_URL = "https://abhi-arya1.github.io/pi-remote/install.sh";

function requireTarget(positional: string | undefined, cfgHost: string | undefined): string {
	const target = positional || process.env.PI_REMOTE_HOST || cfgHost;
	if (!target) {
		console.error("No target host specified.");
		console.error("Pass a host (e.g. `pi-remote connect my-box`) or save a default:");
		console.error("  pi-remote config set defaultHost my-box:7331");
		process.exit(1);
	}
	return target;
}

function printHelp(): void {
	const cfg = loadConfig();
	const defaultHost = process.env.PI_REMOTE_HOST || cfg.defaultHost;
	const hostHint = defaultHost ? ` (default: ${defaultHost})` : "";
	console.log(`pi-remote v${PROTOCOL_VERSION} — 0ms local-echo Pi TUI over Tailscale / WebSocket

Usage:
  pi-remote <host>                       Connect to a remote daemon${hostHint}
  pi-remote connect <host> [options]     Connect with explicit options
  pi-remote daemon [options]             Run the headless Pi RPC daemon
  pi-remote ls [host]                    List active remote sessions
  pi-remote kill [host] <sessionId>      Terminate a remote session
  pi-remote config [set <k> <v>]         View or update ~/.config/pi-remote/config.json
  pi-remote update [host]                Update pi-remote from GitHub (or from a daemon host)
  pi-remote service install|status|...   Manage systemd user service on Linux host

Daemon options:
  --host <ip>          Bind address (default: 0.0.0.0; tip: pass your Tailscale IP)
  --port <n>           Port (default: ${DEFAULT_PORT})
  --token <secret>     Optional shared secret (or set PI_REMOTE_TOKEN)
  --cwd <dir>          Default working directory for new sessions
  --pi-bin <path>      Path to pi executable (default: ~/.pi/agent/bin/pi)

Connect options:
  --session <id>       Attach to a specific remote session ID
  --new                Always create a new remote session
  --cwd <dir>          Remote working directory when creating a new session
  --token <secret>     Optional shared secret (or set PI_REMOTE_TOKEN)
  --tui-mode <mode>    fullscreen (default) or regular
  --extensions <dir>   Path to pi-extensions (auto-detected: ../pi-extensions, ui-cache, ~/.pi/agent)
`);
}

function normalizeWsUrl(target: string, defaultPort = DEFAULT_PORT): string {
	if (target.startsWith("ws://") || target.startsWith("wss://")) return target;
	if (target.startsWith("http://")) return "ws://" + target.slice(7);
	if (target.startsWith("https://")) return "wss://" + target.slice(8);
	const hasPort = /:\d+$/.test(target);
	return `ws://${hasPort ? target : `${target}:${defaultPort}`}`;
}

function normalizeHttpUrl(target: string, defaultPort = DEFAULT_PORT): string {
	const ws = normalizeWsUrl(target, defaultPort);
	if (ws.startsWith("wss://")) return "https://" + ws.slice(6);
	if (ws.startsWith("ws://")) return "http://" + ws.slice(5);
	return ws;
}

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string | boolean>; extra: string[] } {
	const ddIndex = argv.indexOf("--");
	const mainArgs = ddIndex === -1 ? argv : argv.slice(0, ddIndex);
	const extra = ddIndex === -1 ? [] : argv.slice(ddIndex + 1);
	const positional: string[] = [];
	const flags: Record<string, string | boolean> = {};

	for (let i = 0; i < mainArgs.length; i++) {
		const a = mainArgs[i];
		if (!a.startsWith("--")) {
			positional.push(a);
			continue;
		}
		const eq = a.indexOf("=");
		if (eq !== -1) {
			flags[a.slice(2, eq)] = a.slice(eq + 1);
		} else {
			const key = a.slice(2);
			const next = mainArgs[i + 1];
			if (key === "new" || key === "help") {
				flags[key] = true;
			} else if (next && !next.startsWith("--")) {
				flags[key] = next;
				i++;
			} else {
				flags[key] = true;
			}
		}
	}

	return { positional, flags, extra };
}

function detectTailscaleIp(): string | undefined {
	try {
		const out = execFileSync("tailscale", ["ip", "-4"], { encoding: "utf8", timeout: 2000 }).trim();
		const first = out.split(/\r?\n/)[0]?.trim();
		return first || undefined;
	} catch {
		return undefined;
	}
}

async function handleServiceCommand(args: string[], flags: Record<string, string | boolean>): Promise<void> {
	const sub = args[0] || "status";
	if (process.platform !== "linux") {
		console.error("`pi-remote service` currently manages systemd user services on Linux.");
		process.exit(1);
	}
	const unitDir = path.join(os.homedir(), ".config", "systemd", "user");
	const unitPath = path.join(unitDir, "pi-remote.service");

	if (sub === "install") {
		const rootDir = process.env.PI_REMOTE_ROOT || path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
		const binPath = path.join(rootDir, "bin", "pi-remote.mjs");
		const host = typeof flags.host === "string" ? flags.host : detectTailscaleIp() || "0.0.0.0";
		const port = typeof flags.port === "string" ? Number(flags.port) : DEFAULT_PORT;
		const cwd = typeof flags.cwd === "string" ? flags.cwd : os.homedir();
		const token = typeof flags.token === "string" ? flags.token : process.env.PI_REMOTE_TOKEN;

		// Also ensure ~/.local/bin/pi-remote symlink exists
		const localBin = path.join(os.homedir(), ".local", "bin");
		mkdirSync(localBin, { recursive: true });
		symlinkSync(binPath, path.join(localBin, "pi-remote"));

		mkdirSync(unitDir, { recursive: true });
		const envLines = [
			`Environment=PATH=${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`,
			token ? `Environment=PI_REMOTE_TOKEN=${token}` : "",
		].filter(Boolean);

		const unit = `[Unit]
Description=pi-remote headless Pi RPC daemon
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${cwd}
${envLines.join("\n")}
ExecStart=${process.execPath} ${binPath} daemon --host ${host} --port ${port} --cwd ${cwd}
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`;
		writeFileSync(unitPath, unit, "utf8");
		execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
		execFileSync("systemctl", ["--user", "enable", "--now", "pi-remote.service"], { stdio: "inherit" });
		console.log(`\nInstalled & started systemd user service: ${unitPath}`);
		console.log(`  Listening on:  ws://${host}:${port}`);
		console.log(`  Mac install:   curl -fsSL http://${host}:${port}/install.sh | bash`);
		return;
	}

	if (sub === "uninstall") {
		spawnSync("systemctl", ["--user", "disable", "--now", "pi-remote.service"], { stdio: "inherit" });
		if (existsSync(unitPath)) {
			const { unlinkSync } = await import("node:fs");
			unlinkSync(unitPath);
		}
		spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
		console.log("Removed pi-remote.service");
		return;
	}

	if (sub === "logs") {
		spawnSync("journalctl", ["--user", "-u", "pi-remote.service", "-n", "100", "--no-pager"], { stdio: "inherit" });
		return;
	}

	if (["status", "restart", "start", "stop"].includes(sub)) {
		const res = spawnSync("systemctl", ["--user", sub, "pi-remote.service", "--no-pager"], { stdio: "inherit" });
		process.exit(res.status ?? 0);
	}

	console.error(`Unknown service subcommand: ${sub} (expected: install, uninstall, status, start, stop, restart, logs)`);
	process.exit(1);
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const cfg = loadConfig();
	const cmd = argv[0];

	if (cmd === "-h" || cmd === "--help" || cmd === "help") {
		printHelp();
		return;
	}

	const knownCommands = new Set(["daemon", "connect", "ls", "list", "kill", "config", "update", "service"]);
	const isImplicitConnect = !cmd || (!knownCommands.has(cmd) && !cmd.startsWith("-")) || cmd.startsWith("--");

	if (isImplicitConnect) {
		const { positional, flags, extra } = parseFlags(argv);
		const target = requireTarget(positional[0], cfg.defaultHost);
		const url = normalizeWsUrl(target, cfg.defaultPort ?? DEFAULT_PORT);
		const token = typeof flags.token === "string" ? flags.token : process.env.PI_REMOTE_TOKEN || cfg.token;
		await runRemoteClient({
			url,
			token,
			sessionId: typeof flags.session === "string" ? flags.session : undefined,
			cwd: typeof flags.cwd === "string" ? flags.cwd : undefined,
			newSession: Boolean(flags.new),
			piArgs: extra,
			tuiMode: flags["tui-mode"] === "regular" ? "regular" : cfg.tuiMode ?? "fullscreen",
			extensionsDir: typeof flags.extensions === "string" ? flags.extensions : cfg.extensionsDir,
		});
		return;
	}

	const { positional, flags, extra } = parseFlags(argv.slice(1));

	if (cmd === "daemon") {
		const host = typeof flags.host === "string" ? flags.host : "0.0.0.0";
		const port = typeof flags.port === "string" ? Number(flags.port) : DEFAULT_PORT;
		const token = typeof flags.token === "string" ? flags.token : process.env.PI_REMOTE_TOKEN;
		const defaultCwd = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
		const piBin = typeof flags["pi-bin"] === "string" ? flags["pi-bin"] : undefined;

		const daemon = await startDaemon({
			host,
			port,
			token,
			defaultCwd,
			piBin,
			defaultPiArgs: extra,
		});

		const displayHost = daemon.host === "0.0.0.0" ? detectTailscaleIp() || "127.0.0.1" : daemon.host;
		console.log(`pi-remote daemon listening on ws://${daemon.host}:${daemon.port} (host=${os.hostname()})`);
		console.log(`  default cwd:   ${defaultCwd}`);
		console.log(`  auth token:    ${token ? "enabled" : "none (relying on Tailscale ACLs)"}`);
		console.log(`  health:        http://${displayHost}:${daemon.port}/health`);
		console.log(`  one-line Mac:  curl -fsSL http://${displayHost}:${daemon.port}/install.sh | bash`);

		const onSignal = async () => {
			console.log("\npi-remote daemon shutting down...");
			await daemon.close();
			process.exit(0);
		};
		process.on("SIGINT", () => void onSignal());
		process.on("SIGTERM", () => void onSignal());
		return;
	}

	if (cmd === "connect") {
		const target = requireTarget(positional[0], cfg.defaultHost);
		const url = normalizeWsUrl(target, cfg.defaultPort ?? DEFAULT_PORT);
		const token = typeof flags.token === "string" ? flags.token : process.env.PI_REMOTE_TOKEN || cfg.token;
		await runRemoteClient({
			url,
			token,
			sessionId: typeof flags.session === "string" ? flags.session : undefined,
			cwd: typeof flags.cwd === "string" ? flags.cwd : undefined,
			newSession: Boolean(flags.new),
			piArgs: extra,
			tuiMode: flags["tui-mode"] === "regular" ? "regular" : cfg.tuiMode ?? "fullscreen",
			extensionsDir: typeof flags.extensions === "string" ? flags.extensions : cfg.extensionsDir,
		});
		return;
	}

	if (cmd === "ls" || cmd === "list") {
		const target = requireTarget(positional[0], cfg.defaultHost);
		const url = normalizeWsUrl(target, cfg.defaultPort ?? DEFAULT_PORT);
		const token = typeof flags.token === "string" ? flags.token : process.env.PI_REMOTE_TOKEN || cfg.token;
		const conn = new DaemonConnection(url, token);
		const hello = await conn.connect();
		const sessions = await conn.listSessions();
		conn.close();
		console.log(`Host: ${hello.host} (${url})`);
		if (sessions.length === 0) {
			console.log("  (no active sessions)");
			return;
		}
		for (const s of sessions) {
			const status = !s.alive ? "exited" : s.isStreaming ? "running" : "idle";
			const name = s.sessionName ? ` • ${s.sessionName}` : "";
			const branch = s.gitBranch ? ` (${s.gitBranch})` : "";
			console.log(`  ${s.id}  [${status}]  ${s.cwd}${branch}${name}  clients=${s.attachedClients}`);
		}
		return;
	}

	if (cmd === "kill") {
		const target = positional.length >= 2 ? positional[0] : requireTarget(undefined, cfg.defaultHost);
		const sessionId = positional.length >= 2 ? positional[1] : positional[0];
		if (!sessionId) {
			console.error("Usage: pi-remote kill [target] <sessionId>");
			process.exit(1);
		}
		const url = normalizeWsUrl(target, cfg.defaultPort ?? DEFAULT_PORT);
		const token = typeof flags.token === "string" ? flags.token : process.env.PI_REMOTE_TOKEN || cfg.token;
		const conn = new DaemonConnection(url, token);
		await conn.connect();
		await conn.killSession(sessionId);
		conn.close();
		console.log(`Killed remote session ${sessionId}`);
		return;
	}

	if (cmd === "config") {
		if (positional[0] === "set" && positional[1] && positional[2] !== undefined) {
			const key = positional[1];
			const val = positional[2];
			const patch: Record<string, any> = {};
			if (key === "defaultPort") patch[key] = Number(val);
			else patch[key] = val;
			const updated = saveConfig(patch);
			console.log(`Updated ${getConfigPath()}:\n${JSON.stringify(updated, null, 2)}`);
			return;
		}
		console.log(`Config path: ${getConfigPath()}`);
		console.log(JSON.stringify(cfg, null, 2));
		return;
	}

	if (cmd === "update") {
		const target = positional[0];
		const installUrl = target ? `${normalizeHttpUrl(target, cfg.defaultPort ?? DEFAULT_PORT)}/install.sh` : PUBLIC_INSTALL_URL;
		console.log(`Updating pi-remote from ${installUrl} ...`);
		const res = spawnSync("bash", ["-c", `curl -fsSL "${installUrl}" | bash`], { stdio: "inherit" });
		process.exit(res.status ?? 0);
	}

	if (cmd === "service") {
		await handleServiceCommand(positional, flags);
		return;
	}

	console.error(`Unknown command: ${cmd}`);
	printHelp();
	process.exit(1);
}

main().catch((err) => {
	console.error("pi-remote error:", err?.message || err);
	process.exit(1);
});
