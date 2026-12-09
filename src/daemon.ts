import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { RpcExtensionUIRequest, RpcSessionState } from "@earendil-works/pi-coding-agent";
import { WebSocket, WebSocketServer } from "ws";
import { findPiExtensionsDir } from "./extensions-bridge.ts";
import {
	type ClientToDaemonMessage,
	DEFAULT_PORT,
	type DaemonSessionSummary,
	type DaemonToClientMessage,
	PROTOCOL_VERSION,
	type SessionSnapshot,
} from "./protocol.ts";

const MAX_EVENT_BUFFER = 500;
const MAX_STDERR_CHARS = 8192;

interface BufferedEvent {
	seq: number;
	payload: any;
}

class ManagedPiSession {
	readonly id: string;
	readonly cwd: string;
	readonly createdAt = Date.now();
	readonly clients = new Set<WebSocket>();
	private proc: ChildProcessWithoutNullStreams;
	private seq = 0;
	private eventBuffer: BufferedEvent[] = [];
	private stderrTail = "";
	private alive = true;
	private state: RpcSessionState | null = null;
	private messages: AgentMessage[] = [];
	private commands: Array<{ name: string; description?: string; source?: string }> = [];
	private statuses = new Map<string, string>();
	private widgets = new Map<string, { lines: string[]; placement?: "aboveEditor" | "belowEditor" }>();
	private pendingDialogs = new Map<string, RpcExtensionUIRequest>();
	private gitBranch?: string;
	private gitTimer?: ReturnType<typeof setInterval>;
	private internalPending = new Map<string, { resolve: (val: any) => void; reject: (err: Error) => void }>();

	private readonly onExitCallback: (session: ManagedPiSession) => void;

	constructor(
		id: string,
		cwd: string,
		piBin: string,
		piArgs: string[],
		onExitCallback: (session: ManagedPiSession) => void,
	) {
		this.id = id;
		this.cwd = cwd;
		this.onExitCallback = onExitCallback;

		const args = ["--mode", "rpc", ...piArgs];
		this.proc = spawn(piBin, args, {
			cwd,
			stdio: ["pipe", "pipe", "pipe"],
			env: {
				...process.env,
				FORCE_COLOR: "1",
			},
		});

		this.attachStreams();
		this.refreshGitBranch();
		this.gitTimer = setInterval(() => this.refreshGitBranch(), 5000);
		this.gitTimer.unref();

		// Prime state + commands asynchronously
		void this.refreshStateAndCommands();
	}

	private attachStreams(): void {
		const decoder = new StringDecoder("utf8");
		let buf = "";

		this.proc.stdout.on("data", (chunk: Buffer | string) => {
			const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
			let start = 0;
			for (let idx = text.indexOf("\n"); idx !== -1; idx = text.indexOf("\n", start)) {
				let line = buf + text.slice(start, idx);
				buf = "";
				start = idx + 1;
				if (line.endsWith("\r")) line = line.slice(0, -1);
				if (line.length > 0) this.handlePiLine(line);
			}
			buf += text.slice(start);
		});

		this.proc.stderr.on("data", (chunk: Buffer | string) => {
			const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
			this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_CHARS);
		});

		this.proc.on("exit", (code, signal) => {
			this.alive = false;
			if (this.gitTimer) clearInterval(this.gitTimer);
			for (const { reject } of this.internalPending.values()) {
				reject(new Error(`Pi process exited (code=${code}, signal=${signal})`));
			}
			this.internalPending.clear();
			this.broadcast({
				type: "session_exit",
				sessionId: this.id,
				code,
				signal,
				stderrTail: this.stderrTail,
			});
			this.onExitCallback(this);
		});
	}

	private handlePiLine(line: string): void {
		let obj: any;
		try {
			obj = JSON.parse(line);
		} catch {
			return;
		}

		// Internal daemon-initiated RPC responses are intercepted and not rebroadcast.
		if (obj?.type === "response" && typeof obj.id === "string" && this.internalPending.has(obj.id)) {
			const waiter = this.internalPending.get(obj.id)!;
			this.internalPending.delete(obj.id);
			if (obj.success) waiter.resolve(obj.data);
			else waiter.reject(new Error(obj.error || "RPC error"));
			return;
		}

		this.updateCachedState(obj);

		const seq = ++this.seq;
		this.eventBuffer.push({ seq, payload: obj });
		if (this.eventBuffer.length > MAX_EVENT_BUFFER) {
			this.eventBuffer.splice(0, this.eventBuffer.length - MAX_EVENT_BUFFER);
		}

		this.broadcast({
			type: "rpc_event",
			sessionId: this.id,
			seq,
			payload: obj,
		});
	}

	private updateCachedState(obj: any): void {
		if (!obj || typeof obj !== "object") return;

		if (obj.type === "response" && obj.success) {
			if (obj.command === "get_state" && obj.data) {
				this.state = obj.data as RpcSessionState;
			} else if (obj.command === "get_messages" && obj.data?.messages) {
				this.messages = obj.data.messages;
			} else if (obj.command === "get_commands" && obj.data?.commands) {
				this.commands = obj.data.commands;
			} else if (obj.command === "set_model" && obj.data && this.state) {
				this.state = { ...this.state, model: obj.data };
			} else if (obj.command === "cycle_model" && obj.data && this.state) {
				this.state = { ...this.state, model: obj.data.model, thinkingLevel: obj.data.thinkingLevel };
			} else if (obj.command === "cycle_thinking_level" && obj.data && this.state) {
				this.state = { ...this.state, thinkingLevel: obj.data.level };
			} else if (obj.command === "set_session_name") {
				void this.refreshState();
			}
			return;
		}

		if (obj.type === "agent_start") {
			if (this.state) this.state = { ...this.state, isStreaming: true };
		} else if (obj.type === "agent_end" || obj.type === "agent_settled") {
			if (this.state) this.state = { ...this.state, isStreaming: false };
			void this.refreshState();
		} else if (obj.type === "extension_ui_request") {
			const req = obj as RpcExtensionUIRequest;
			if (req.method === "setStatus") {
				if (req.statusText === undefined) this.statuses.delete(req.statusKey);
				else this.statuses.set(req.statusKey, req.statusText);
			} else if (req.method === "setWidget") {
				if (!req.widgetLines) this.widgets.delete(req.widgetKey);
				else this.widgets.set(req.widgetKey, { lines: req.widgetLines, placement: req.widgetPlacement });
			} else if (req.method === "select" || req.method === "confirm" || req.method === "input" || req.method === "editor") {
				this.pendingDialogs.set(req.id, req);
			}
		}
	}

	private sendInternalRpc<T = any>(command: Record<string, any>): Promise<T> {
		if (!this.alive) return Promise.reject(new Error("Session is not alive"));
		const id = `__daemon_${crypto.randomUUID()}`;
		return new Promise<T>((resolve, reject) => {
			this.internalPending.set(id, { resolve, reject });
			this.writeRaw({ ...command, id });
		});
	}

	private writeRaw(obj: Record<string, any>): void {
		if (!this.alive || this.proc.stdin.destroyed) return;
		this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
	}

	sendClientRpc(command: Record<string, any>): void {
		this.writeRaw(command);
	}

	sendExtensionUiResponse(response: Record<string, any>): void {
		if (typeof response.id === "string") {
			this.pendingDialogs.delete(response.id);
		}
		this.writeRaw(response);
	}

	async refreshState(): Promise<void> {
		try {
			this.state = await this.sendInternalRpc<RpcSessionState>({ type: "get_state" });
		} catch {
			// ignore during startup/shutdown
		}
	}

	async refreshStateAndCommands(): Promise<void> {
		try {
			const [state, cmds] = await Promise.all([
				this.sendInternalRpc<RpcSessionState>({ type: "get_state" }),
				this.sendInternalRpc<{ commands: Array<{ name: string; description?: string; source?: string }> }>({
					type: "get_commands",
				}),
			]);
			this.state = state;
			this.commands = cmds?.commands ?? [];
		} catch {
			// ignore during startup/shutdown
		}
	}

	async buildSnapshot(): Promise<SessionSnapshot> {
		if (this.alive) {
			try {
				const [state, msgs, cmds] = await Promise.all([
					this.sendInternalRpc<RpcSessionState>({ type: "get_state" }),
					this.sendInternalRpc<{ messages: AgentMessage[] }>({ type: "get_messages" }),
					this.sendInternalRpc<{ commands: Array<{ name: string; description?: string; source?: string }> }>({
						type: "get_commands",
					}),
				]);
				this.state = state;
				this.messages = msgs?.messages ?? [];
				this.commands = cmds?.commands ?? [];
			} catch {
				// fall back to cached values
			}
		}

		return {
			session: this.getSummary(),
			state: this.state,
			messages: this.messages,
			commands: this.commands,
			statuses: Object.fromEntries(this.statuses.entries()),
			widgets: Object.fromEntries(this.widgets.entries()),
			pendingDialogs: Array.from(this.pendingDialogs.values()),
			seq: this.seq,
		};
	}

	getMissedEvents(lastSeq?: number): BufferedEvent[] | undefined {
		if (lastSeq === undefined || lastSeq <= 0 || lastSeq >= this.seq) return undefined;
		if (this.eventBuffer.length === 0 || this.eventBuffer[0].seq > lastSeq + 1) return undefined;
		return this.eventBuffer.filter((e) => e.seq > lastSeq);
	}

	getSummary(): DaemonSessionSummary {
		return {
			id: this.id,
			cwd: this.cwd,
			gitBranch: this.gitBranch,
			createdAt: this.createdAt,
			attachedClients: this.clients.size,
			piPid: this.proc.pid,
			alive: this.alive,
			sessionName: this.state?.sessionName,
			modelId: this.state?.model?.id,
			provider: this.state?.model?.provider,
			isStreaming: Boolean(this.state?.isStreaming),
			seq: this.seq,
		};
	}

	private refreshGitBranch(): void {
		execFile("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: this.cwd, timeout: 2000 }, (err, stdout) => {
			const next = err ? undefined : stdout.trim() || undefined;
			if (next !== this.gitBranch) {
				this.gitBranch = next;
				this.broadcast({
					type: "session_meta",
					sessionId: this.id,
					gitBranch: this.gitBranch,
					summary: this.getSummary(),
				});
			}
		});
	}

	private broadcast(msg: DaemonToClientMessage): void {
		const raw = JSON.stringify(msg);
		for (const ws of this.clients) {
			if (ws.readyState === WebSocket.OPEN) {
				ws.send(raw);
			}
		}
	}

	kill(): void {
		if (this.gitTimer) clearInterval(this.gitTimer);
		if (this.alive) {
			this.proc.kill("SIGTERM");
			setTimeout(() => {
				if (this.alive) this.proc.kill("SIGKILL");
			}, 3000).unref();
		}
	}
}

export interface DaemonOptions {
	host: string;
	port: number;
	token?: string;
	piBin: string;
	defaultCwd: string;
	defaultPiArgs: string[];
}

function sendJson(ws: WebSocket, msg: DaemonToClientMessage): void {
	if (ws.readyState === WebSocket.OPEN) {
		ws.send(JSON.stringify(msg));
	}
}

function resolvePiBin(explicit?: string): string {
	if (explicit) return explicit;
	const managed = path.join(os.homedir(), ".pi", "agent", "bin", "pi");
	if (existsSync(managed)) return managed;
	return "pi";
}

export async function startDaemon(opts: Partial<DaemonOptions> = {}): Promise<{
	server: http.Server;
	wss: WebSocketServer;
	close: () => Promise<void>;
	port: number;
	host: string;
}> {
	const host = opts.host ?? "0.0.0.0";
	const port = opts.port ?? DEFAULT_PORT;
	const token = opts.token ?? process.env.PI_REMOTE_TOKEN;
	const piBin = resolvePiBin(opts.piBin);
	const defaultCwd = opts.defaultCwd ?? process.cwd();
	const defaultPiArgs = opts.defaultPiArgs ?? [];

	const sessions = new Map<string, ManagedPiSession>();

	const rootDir = process.env.PI_REMOTE_ROOT || path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

	function buildBundleTarGz(): Buffer {
		const files = ["package.json", "README.md", "bin", "src", "install.sh"].filter((f) =>
			existsSync(path.join(rootDir, f)),
		);
		return execFileSync("tar", ["-czf", "-", "-C", rootDir, ...files], { maxBuffer: 20 * 1024 * 1024 });
	}

	function buildInstallScript(baseUrl: string): string {
		return `#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${baseUrl}"
INSTALL_DIR="\${PI_REMOTE_INSTALL_DIR:-\$HOME/.local/share/pi-remote}"
BIN_DIR="\${PI_REMOTE_BIN_DIR:-\$HOME/.local/bin}"

echo "Installing pi-remote from \$BASE_URL -> \$INSTALL_DIR"
mkdir -p "\$INSTALL_DIR" "\$BIN_DIR"

curl -fsSL "\$BASE_URL/bundle.tar.gz" | tar -xz -C "\$INSTALL_DIR"
chmod +x "\$INSTALL_DIR/bin/pi-remote.mjs"
ln -sfn "\$INSTALL_DIR/bin/pi-remote.mjs" "\$BIN_DIR/pi-remote"

# Cache clean-dark theme, compact-ui.ts, and tui-turbo-core.ts from daemon so client gets 1:1 UI + TUI turbo optimizations even without git-cloning pi-extensions
EXT_CACHE="\$INSTALL_DIR/ui-cache"
mkdir -p "\$EXT_CACHE/themes" "\$EXT_CACHE/extensions" "\$EXT_CACHE/lib"
curl -fsSL "\$BASE_URL/ui/clean-dark.json" -o "\$EXT_CACHE/themes/clean-dark.json" 2>/dev/null || true
curl -fsSL "\$BASE_URL/ui/compact-ui.ts" -o "\$EXT_CACHE/extensions/compact-ui.ts" 2>/dev/null || true
curl -fsSL "\$BASE_URL/ui/tui-turbo-core.ts" -o "\$EXT_CACHE/lib/tui-turbo-core.ts" 2>/dev/null || true

# Save default host so 'pi-remote' works with zero arguments
CFG_DIR="\${PI_REMOTE_CONFIG_DIR:-\$HOME/.config/pi-remote}"
mkdir -p "\$CFG_DIR"
if [[ ! -f "\$CFG_DIR/config.json" ]]; then
  HOST_ONLY="\${BASE_URL#http://}"
  HOST_ONLY="\${HOST_ONLY#https://}"
  printf '{\n  "defaultHost": "%s"\n}\n' "\$HOST_ONLY" > "\$CFG_DIR/config.json"
fi

echo ""
echo "Installed: \$BIN_DIR/pi-remote"
if [[ ":\$PATH:" != *":\$BIN_DIR:"* ]]; then
  echo "Add to PATH: export PATH=\\"\$BIN_DIR:\\$PATH\\""
fi
echo "Run: pi-remote"
`;
	}

	const server = http.createServer((req, res) => {
		const urlObj = new URL(req.url || "/", `http://${req.headers.host || `${host}:${port}`}`);
		const pathname = urlObj.pathname;

		if (pathname === "/health") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					ok: true,
					version: PROTOCOL_VERSION,
					host: os.hostname(),
					sessions: Array.from(sessions.values()).map((s) => s.getSummary()),
				}),
			);
			return;
		}

		if (pathname === "/install.sh") {
			const reqHost = req.headers.host || `${host === "0.0.0.0" ? os.hostname() : host}:${port}`;
			const baseUrl = `http://${reqHost}`;
			res.writeHead(200, { "content-type": "text/x-shellscript; charset=utf-8" });
			res.end(buildInstallScript(baseUrl));
			return;
		}

		if (pathname === "/bundle.tar.gz") {
			try {
				const tarBuf = buildBundleTarGz();
				res.writeHead(200, {
					"content-type": "application/gzip",
					"content-length": String(tarBuf.length),
				});
				res.end(tarBuf);
			} catch (err: any) {
				res.writeHead(500, { "content-type": "text/plain" });
				res.end(`Failed to build bundle: ${err?.message || err}\n`);
			}
			return;
		}

		if (pathname === "/ui/clean-dark.json" || pathname === "/ui/compact-ui.ts" || pathname === "/ui/tui-turbo-core.ts") {
			const extDir = findPiExtensionsDir();
			const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
			const rel =
				pathname === "/ui/clean-dark.json"
					? ["themes", "clean-dark.json"]
					: pathname === "/ui/compact-ui.ts"
						? ["extensions", "compact-ui.ts"]
						: ["lib", "tui-turbo-core.ts"];
			const candidates = [
				extDir ? path.join(extDir, ...rel) : undefined,
				path.join(agentDir, ...rel),
			].filter((p): p is string => Boolean(p));
			const found = candidates.find((p) => existsSync(p) && statSync(p).isFile());
			if (found) {
				res.writeHead(200, {
					"content-type": pathname.endsWith(".json") ? "application/json; charset=utf-8" : "text/plain; charset=utf-8",
				});
				res.end(readFileSync(found));
				return;
			}
			res.writeHead(404, { "content-type": "text/plain" });
			res.end("Not found\n");
			return;
		}

		res.writeHead(404, { "content-type": "text/plain" });
		res.end("pi-remote daemon (connect via WebSocket, or install via /install.sh)\n");
	});

	const wss = new WebSocketServer({ server });

	wss.on("connection", (ws, req) => {
		if (token) {
			const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
			const qToken = url.searchParams.get("token");
			const authHeader = req.headers.authorization;
			const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
			if (qToken !== token && bearer !== token) {
				sendJson(ws, { type: "error", message: "Unauthorized: invalid or missing PI_REMOTE_TOKEN" });
				ws.close(4001, "Unauthorized");
				return;
			}
		}

		const attachedSessions = new Set<ManagedPiSession>();

		sendJson(ws, {
			type: "hello",
			version: PROTOCOL_VERSION,
			host: os.hostname(),
			defaultCwd,
			sessions: Array.from(sessions.values()).map((s) => s.getSummary()),
		});

		ws.on("message", async (raw) => {
			let msg: ClientToDaemonMessage;
			try {
				msg = JSON.parse(raw.toString("utf8"));
			} catch {
				sendJson(ws, { type: "error", message: "Invalid JSON message" });
				return;
			}

			try {
				switch (msg.type) {
					case "ping": {
						sendJson(ws, { type: "pong", ts: msg.ts, serverTs: Date.now() });
						break;
					}
					case "list_sessions": {
						sendJson(ws, {
							type: "sessions",
							reqId: msg.reqId,
							sessions: Array.from(sessions.values()).map((s) => s.getSummary()),
						});
						break;
					}
					case "create_session": {
						const cwd = msg.cwd ? path.resolve(msg.cwd.replace(/^~(?=$|\/)/, os.homedir())) : defaultCwd;
						if (!existsSync(cwd)) {
							sendJson(ws, { type: "error", reqId: msg.reqId, message: `Directory does not exist: ${cwd}` });
							break;
						}
						const id = msg.name?.trim() || `pi-${crypto.randomBytes(3).toString("hex")}`;
						if (sessions.has(id)) {
							sendJson(ws, { type: "error", reqId: msg.reqId, message: `Session '${id}' already exists` });
							break;
						}
						const session = new ManagedPiSession(
							id,
							cwd,
							piBin,
							[...defaultPiArgs, ...(msg.piArgs ?? [])],
							(exited) => {
								setTimeout(() => {
									if (sessions.get(exited.id) === exited && !exited.getSummary().alive) {
										sessions.delete(exited.id);
									}
								}, 30_000).unref();
							},
						);
						sessions.set(id, session);
						// Wait briefly so Pi RPC initializes before returning summary
						await new Promise((r) => setTimeout(r, 150));
						sendJson(ws, { type: "session_created", reqId: msg.reqId, session: session.getSummary() });
						break;
					}
					case "attach": {
						const session = sessions.get(msg.sessionId);
						if (!session) {
							sendJson(ws, { type: "error", reqId: msg.reqId, message: `Session not found: ${msg.sessionId}` });
							break;
						}
						session.clients.add(ws);
						attachedSessions.add(session);
						const snapshot = await session.buildSnapshot();
						const missedEvents = session.getMissedEvents(msg.lastSeq);
						sendJson(ws, { type: "attached", reqId: msg.reqId, snapshot, missedEvents });
						break;
					}
					case "detach": {
						const session = sessions.get(msg.sessionId);
						if (session) {
							session.clients.delete(ws);
							attachedSessions.delete(session);
						}
						sendJson(ws, { type: "detached", reqId: msg.reqId, sessionId: msg.sessionId });
						break;
					}
					case "kill_session": {
						const session = sessions.get(msg.sessionId);
						if (!session) {
							sendJson(ws, { type: "error", reqId: msg.reqId, message: `Session not found: ${msg.sessionId}` });
							break;
						}
						session.kill();
						sessions.delete(msg.sessionId);
						sendJson(ws, { type: "session_killed", reqId: msg.reqId, sessionId: msg.sessionId });
						break;
					}
					case "rpc": {
						const session = sessions.get(msg.sessionId);
						if (!session) {
							sendJson(ws, { type: "error", message: `Session not found: ${msg.sessionId}` });
							break;
						}
						session.sendClientRpc(msg.command as Record<string, any>);
						break;
					}
					case "extension_ui_response": {
						const session = sessions.get(msg.sessionId);
						if (!session) {
							sendJson(ws, { type: "error", message: `Session not found: ${msg.sessionId}` });
							break;
						}
						session.sendExtensionUiResponse(msg.response as Record<string, any>);
						break;
					}
				}
			} catch (err: any) {
				sendJson(ws, { type: "error", reqId: (msg as any).reqId, message: err?.message || String(err) });
			}
		});

		ws.on("close", () => {
			for (const session of attachedSessions) {
				session.clients.delete(ws);
			}
			attachedSessions.clear();
		});
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			server.off("error", reject);
			resolve();
		});
	});

	const addr = server.address();
	const actualPort = typeof addr === "object" && addr ? addr.port : port;

	const close = async () => {
		for (const s of sessions.values()) s.kill();
		sessions.clear();
		await new Promise<void>((resolve) => wss.close(() => resolve()));
		await new Promise<void>((resolve) => server.close(() => resolve()));
	};

	return { server, wss, close, port: actualPort, host };
}
