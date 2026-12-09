import crypto from "node:crypto";
import { WebSocket } from "ws";
import type { RpcCommand, RpcExtensionUIResponse } from "@earendil-works/pi-coding-agent";
import type {
	ClientToDaemonMessage,
	DaemonSessionSummary,
	DaemonToClientMessage,
	SessionSnapshot,
} from "./protocol.ts";

export interface TransportCallbacks {
	onRpcEvent?: (sessionId: string, seq: number, payload: any) => void;
	onSessionMeta?: (sessionId: string, gitBranch: string | undefined, summary: DaemonSessionSummary) => void;
	onSessionExit?: (sessionId: string, code: number | null, signal: string | null, stderrTail: string) => void;
	onRtt?: (rttMs: number) => void;
	onStatusChange?: (status: "connecting" | "connected" | "reconnecting" | "closed", detail?: string) => void;
}

export class DaemonConnection {
	private ws?: WebSocket;
	private pending = new Map<string, { resolve: (msg: any) => void; reject: (err: Error) => void }>();
	private rpcPending = new Map<string, { resolve: (data: any) => void; reject: (err: Error) => void }>();
	private pingTimer?: ReturnType<typeof setInterval>;
	private reconnectTimer?: ReturnType<typeof setTimeout>;
	private closed = false;
	private attachedSessionId?: string;
	private lastSeq = 0;
	helloInfo?: { version: string; host: string; defaultCwd: string; sessions: DaemonSessionSummary[] };

	private readonly url: string;
	private readonly token: string | undefined;
	private readonly callbacks: TransportCallbacks;

	constructor(url: string, token: string | undefined, callbacks: TransportCallbacks = {}) {
		this.url = url;
		this.token = token;
		this.callbacks = callbacks;
	}

	async connect(): Promise<{ version: string; host: string; defaultCwd: string; sessions: DaemonSessionSummary[] }> {
		this.callbacks.onStatusChange?.("connecting");
		return this.openSocket();
	}

	private openSocket(): Promise<{ version: string; host: string; defaultCwd: string; sessions: DaemonSessionSummary[] }> {
		return new Promise((resolve, reject) => {
			const wsUrl = new URL(this.url);
			if (this.token && !wsUrl.searchParams.has("token")) {
				wsUrl.searchParams.set("token", this.token);
			}
			const ws = new WebSocket(wsUrl.toString());
			this.ws = ws;
			let settled = false;

			const onOpenError = (err: Error) => {
				if (!settled) {
					settled = true;
					reject(err);
				}
			};
			ws.once("error", onOpenError);

			ws.on("message", (raw) => {
				let msg: DaemonToClientMessage;
				try {
					msg = JSON.parse(raw.toString("utf8"));
				} catch {
					return;
				}

				if (msg.type === "hello") {
					this.helloInfo = {
						version: msg.version,
						host: msg.host,
						defaultCwd: msg.defaultCwd,
						sessions: msg.sessions,
					};
					this.callbacks.onStatusChange?.("connected", msg.host);
					this.startPingLoop();
					if (!settled) {
						settled = true;
						ws.off("error", onOpenError);
						resolve(this.helloInfo);
					}
					return;
				}

				if (msg.type === "pong") {
					this.callbacks.onRtt?.(Math.max(0, Date.now() - msg.ts));
					return;
				}

				if ("reqId" in msg && msg.reqId && this.pending.has(msg.reqId)) {
					const waiter = this.pending.get(msg.reqId)!;
					this.pending.delete(msg.reqId);
					if (msg.type === "error") waiter.reject(new Error(msg.message));
					else waiter.resolve(msg);
					return;
				}

				if (msg.type === "rpc_event") {
					this.lastSeq = Math.max(this.lastSeq, msg.seq);
					const payload = msg.payload as any;
					if (payload?.type === "response" && typeof payload.id === "string" && this.rpcPending.has(payload.id)) {
						const waiter = this.rpcPending.get(payload.id)!;
						this.rpcPending.delete(payload.id);
						if (payload.success) waiter.resolve(payload.data);
						else waiter.reject(new Error(payload.error || "RPC command failed"));
					}
					this.callbacks.onRpcEvent?.(msg.sessionId, msg.seq, payload);
					return;
				}

				if (msg.type === "session_meta") {
					this.callbacks.onSessionMeta?.(msg.sessionId, msg.gitBranch, msg.summary);
					return;
				}

				if (msg.type === "session_exit") {
					this.callbacks.onSessionExit?.(msg.sessionId, msg.code, msg.signal, msg.stderrTail);
				}
			});

			ws.on("close", () => {
				this.stopPingLoop();
				if (!settled) {
					settled = true;
					reject(new Error("WebSocket closed before handshake"));
					return;
				}
				for (const { reject: rej } of this.pending.values()) rej(new Error("Disconnected"));
				this.pending.clear();
				for (const { reject: rej } of this.rpcPending.values()) rej(new Error("Disconnected"));
				this.rpcPending.clear();

				if (!this.closed) {
					this.callbacks.onStatusChange?.("reconnecting");
					this.scheduleReconnect();
				} else {
					this.callbacks.onStatusChange?.("closed");
				}
			});
		});
	}

	private scheduleReconnect(): void {
		if (this.closed || this.reconnectTimer) return;
		this.reconnectTimer = setTimeout(async () => {
			this.reconnectTimer = undefined;
			if (this.closed) return;
			try {
				await this.openSocket();
				if (this.attachedSessionId) {
					const res = await this.attach(this.attachedSessionId, this.lastSeq);
					if (res.missedEvents) {
						for (const ev of res.missedEvents) {
							this.lastSeq = Math.max(this.lastSeq, ev.seq);
							this.callbacks.onRpcEvent?.(this.attachedSessionId, ev.seq, ev.payload);
						}
					}
				}
			} catch {
				this.scheduleReconnect();
			}
		}, 1500);
		this.reconnectTimer.unref();
	}

	private startPingLoop(): void {
		this.stopPingLoop();
		this.send({ type: "ping", ts: Date.now() });
		this.pingTimer = setInterval(() => {
			this.send({ type: "ping", ts: Date.now() });
		}, 8000);
		this.pingTimer.unref();
	}

	private stopPingLoop(): void {
		if (this.pingTimer) {
			clearInterval(this.pingTimer);
			this.pingTimer = undefined;
		}
	}

	private send(msg: ClientToDaemonMessage): void {
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			this.ws.send(JSON.stringify(msg));
		}
	}

	private request<T>(build: (reqId: string) => ClientToDaemonMessage): Promise<T> {
		const reqId = crypto.randomUUID();
		return new Promise<T>((resolve, reject) => {
			this.pending.set(reqId, { resolve, reject });
			this.send(build(reqId));
		});
	}

	async listSessions(): Promise<DaemonSessionSummary[]> {
		const res = await this.request<{ sessions: DaemonSessionSummary[] }>((reqId) => ({
			type: "list_sessions",
			reqId,
		}));
		return res.sessions;
	}

	async createSession(opts: { cwd?: string; piArgs?: string[]; name?: string } = {}): Promise<DaemonSessionSummary> {
		const res = await this.request<{ session: DaemonSessionSummary }>((reqId) => ({
			type: "create_session",
			reqId,
			...opts,
		}));
		return res.session;
	}

	async attach(
		sessionId: string,
		lastSeq?: number,
	): Promise<{ snapshot: SessionSnapshot; missedEvents?: Array<{ seq: number; payload: any }> }> {
		this.attachedSessionId = sessionId;
		const res = await this.request<{ snapshot: SessionSnapshot; missedEvents?: Array<{ seq: number; payload: any }> }>(
			(reqId) => ({
				type: "attach",
				reqId,
				sessionId,
				lastSeq,
			}),
		);
		this.lastSeq = res.snapshot.seq;
		return res;
	}

	async killSession(sessionId: string): Promise<void> {
		await this.request((reqId) => ({ type: "kill_session", reqId, sessionId }));
	}

	sendRpc<T = any>(sessionId: string, command: RpcCommand): Promise<T> {
		const id = command.id ?? crypto.randomUUID();
		return new Promise<T>((resolve, reject) => {
			this.rpcPending.set(id, { resolve, reject });
			this.send({ type: "rpc", sessionId, command: { ...command, id } });
		});
	}

	sendExtensionUiResponse(sessionId: string, response: RpcExtensionUIResponse): void {
		this.send({ type: "extension_ui_response", sessionId, response });
	}

	close(): void {
		this.closed = true;
		this.stopPingLoop();
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = undefined;
		}
		this.ws?.close();
	}
}
