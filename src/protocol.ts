import type { RpcCommand, RpcExtensionUIRequest, RpcExtensionUIResponse, RpcResponse, RpcSessionState } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

export interface DaemonSessionSummary {
	id: string;
	cwd: string;
	gitBranch?: string;
	createdAt: number;
	attachedClients: number;
	piPid?: number;
	alive: boolean;
	sessionName?: string;
	modelId?: string;
	provider?: string;
	isStreaming: boolean;
	seq: number;
}

export interface SessionSnapshot {
	session: DaemonSessionSummary;
	state: RpcSessionState | null;
	messages: AgentMessage[];
	commands: Array<{ name: string; description?: string; source?: string }>;
	statuses: Record<string, string>;
	widgets: Record<string, { lines: string[]; placement?: "aboveEditor" | "belowEditor" }>;
	pendingDialogs: RpcExtensionUIRequest[];
	seq: number;
}

/** Messages sent from client -> daemon over WebSocket */
export type ClientToDaemonMessage =
	| { type: "list_sessions"; reqId: string }
	| {
			type: "create_session";
			reqId: string;
			cwd?: string;
			piArgs?: string[];
			name?: string;
	  }
	| { type: "attach"; reqId: string; sessionId: string; lastSeq?: number }
	| { type: "detach"; reqId: string; sessionId: string }
	| { type: "kill_session"; reqId: string; sessionId: string }
	| { type: "rpc"; sessionId: string; command: RpcCommand }
	| { type: "extension_ui_response"; sessionId: string; response: RpcExtensionUIResponse }
	| { type: "ping"; ts: number };

/** Messages sent from daemon -> client over WebSocket */
export type DaemonToClientMessage =
	| { type: "hello"; version: string; host: string; defaultCwd: string; sessions: DaemonSessionSummary[] }
	| { type: "sessions"; reqId: string; sessions: DaemonSessionSummary[] }
	| { type: "session_created"; reqId: string; session: DaemonSessionSummary }
	| { type: "attached"; reqId: string; snapshot: SessionSnapshot; missedEvents?: Array<{ seq: number; payload: any }> }
	| { type: "detached"; reqId: string; sessionId: string }
	| { type: "session_killed"; reqId: string; sessionId: string }
	| { type: "error"; reqId?: string; message: string }
	| { type: "rpc_event"; sessionId: string; seq: number; payload: RpcResponse | RpcExtensionUIRequest | Record<string, any> }
	| { type: "session_meta"; sessionId: string; gitBranch?: string; summary: DaemonSessionSummary }
	| { type: "session_exit"; sessionId: string; code: number | null; signal: string | null; stderrTail: string }
	| { type: "pong"; ts: number; serverTs: number };

export const DEFAULT_PORT = 7331;
export const PROTOCOL_VERSION = "0.1.0";
