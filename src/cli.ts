import os from "node:os";
import { runRemoteClient } from "./client.ts";
import { startDaemon } from "./daemon.ts";
import { DEFAULT_PORT, PROTOCOL_VERSION } from "./protocol.ts";
import { DaemonConnection } from "./transport.ts";

function printHelp(): void {
	console.log(`pi-remote v${PROTOCOL_VERSION} — 0ms local-echo Pi TUI over Tailscale / WebSocket

Usage:
  pi-remote daemon [options] [-- <extra pi args>]
    Run the headless Pi RPC daemon (e.g. on abhia).
    --host <ip>        Bind address (default: 0.0.0.0; tip: pass your Tailscale IP)
    --port <n>         Port (default: ${DEFAULT_PORT})
    --token <secret>   Optional shared secret (or set PI_REMOTE_TOKEN)
    --cwd <dir>        Default working directory for new sessions
    --pi-bin <path>    Path to pi executable (default: ~/.pi/agent/bin/pi)

  pi-remote connect <target> [options] [-- <extra pi args>]
    Attach the native Pi TUI client (uses clean-dark + compact-ui from ../pi-extensions).
    <target>           Host, host:port, or ws://host:port (e.g. abhia, 100.107.86.10)
    --session <id>     Attach to a specific remote session ID
    --new              Always create a new remote session
    --cwd <dir>        Remote working directory when creating a new session
    --token <secret>   Optional shared secret (or set PI_REMOTE_TOKEN)
    --tui-mode <mode>  fullscreen (default) or regular
    --extensions <dir> Path to abhi-arya1/pi-extensions (auto-detected at ../pi-extensions)

  pi-remote ls <target> [--token <secret>]
    List active remote sessions on the daemon.

  pi-remote kill <target> <sessionId> [--token <secret>]
    Terminate a remote session on the daemon.
`);
}

function normalizeWsUrl(target: string): string {
	if (target.startsWith("ws://") || target.startsWith("wss://")) return target;
	if (target.startsWith("http://")) return "ws://" + target.slice(7);
	if (target.startsWith("https://")) return "wss://" + target.slice(8);
	const hasPort = /:\d+$/.test(target);
	return `ws://${hasPort ? target : `${target}:${DEFAULT_PORT}`}`;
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

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const cmd = argv[0];

	if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
		printHelp();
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

		console.log(`pi-remote daemon listening on ws://${daemon.host}:${daemon.port} (host=${os.hostname()})`);
		console.log(`  default cwd: ${defaultCwd}`);
		console.log(`  auth token:  ${token ? "enabled" : "none (relying on Tailscale ACLs)"}`);
		console.log(`  health:      http://${daemon.host === "0.0.0.0" ? "127.0.0.1" : daemon.host}:${daemon.port}/health`);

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
		const target = positional[0] || process.env.PI_REMOTE_HOST || "abhia";
		const url = normalizeWsUrl(target);
		const token = typeof flags.token === "string" ? flags.token : process.env.PI_REMOTE_TOKEN;
		const sessionId = typeof flags.session === "string" ? flags.session : undefined;
		const cwd = typeof flags.cwd === "string" ? flags.cwd : undefined;
		const newSession = Boolean(flags.new);
		const tuiMode = flags["tui-mode"] === "regular" ? "regular" : "fullscreen";
		const extensionsDir = typeof flags.extensions === "string" ? flags.extensions : undefined;

		await runRemoteClient({
			url,
			token,
			sessionId,
			cwd,
			newSession,
			piArgs: extra,
			tuiMode,
			extensionsDir,
		});
		return;
	}

	if (cmd === "ls" || cmd === "list") {
		const target = positional[0] || process.env.PI_REMOTE_HOST || "abhia";
		const url = normalizeWsUrl(target);
		const token = typeof flags.token === "string" ? flags.token : process.env.PI_REMOTE_TOKEN;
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
		const target = positional[0];
		const sessionId = positional[1];
		if (!target || !sessionId) {
			console.error("Usage: pi-remote kill <target> <sessionId>");
			process.exit(1);
		}
		const url = normalizeWsUrl(target);
		const token = typeof flags.token === "string" ? flags.token : process.env.PI_REMOTE_TOKEN;
		const conn = new DaemonConnection(url, token);
		await conn.connect();
		await conn.killSession(sessionId);
		conn.close();
		console.log(`Killed remote session ${sessionId}`);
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
