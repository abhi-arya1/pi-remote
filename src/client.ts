import os from "node:os";
import path from "node:path";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent,
	CustomEditor,
	ExtensionEditorComponent,
	ExtensionInputComponent,
	ExtensionSelectorComponent,
	getMarkdownTheme,
	type RpcExtensionUIRequest,
	type RpcSessionState,
	type Theme,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
	CombinedAutocompleteProvider,
	Container,
	type SlashCommand,
	Spacer,
	Text,
	type TUI,
} from "@earendil-works/pi-tui";
import { loadClientUiExtensions, type ResolvedExtensions, resolveToolRenderer } from "./extensions-bridge.ts";
import { RemoteFooterComponent, type RemoteFooterState } from "./footer.ts";
import { importPiInternal } from "./pi-internals.ts";
import type { DaemonSessionSummary, SessionSnapshot } from "./protocol.ts";
import { DaemonConnection } from "./transport.ts";

export interface ClientOptions {
	url: string;
	token?: string;
	sessionId?: string;
	cwd?: string;
	newSession?: boolean;
	piArgs?: string[];
	tuiMode?: "fullscreen" | "regular";
	extensionsDir?: string;
}

function extractUserText(msg: any): string {
	if (!msg) return "";
	if (typeof msg.content === "string") return msg.content;
	if (Array.isArray(msg.content)) {
		return msg.content
			.filter((b: any) => b && b.type === "text" && typeof b.text === "string")
			.map((b: any) => b.text)
			.join("\n");
	}
	return "";
}

export async function runRemoteClient(opts: ClientOptions): Promise<void> {
	// 1. Load theme + colocated pi-extensions (clean-dark + compact-ui)
	const ext: ResolvedExtensions = await loadClientUiExtensions(opts.extensionsDir);
	const themeMod = await importPiInternal("modes/interactive/theme/theme.js");
	const keybindingsMod = await importPiInternal("core/keybindings.js");
	const tuiRendererMod = await importPiInternal("modes/interactive/tui-renderer.js");
	const chatViewportMod = await importPiInternal("modes/interactive/chat-viewport.js");
	const statusMod = await importPiInternal("modes/interactive/components/status-indicator.js");

	const getTheme = (): Theme => themeMod.theme;
	const keybindings = keybindingsMod.KeybindingsManager.create();

	// 2. Connect to daemon over WebSocket
	let tui: TUI | undefined;
	let sessionId = opts.sessionId;
	let remoteHost = new URL(opts.url).hostname;
	let remoteCwd = opts.cwd || "~";
	let gitBranch: string | undefined;
	let sessionState: RpcSessionState | null = null;
	let connectionStatus: RemoteFooterState["connectionStatus"] = "connecting";
	let rttMs: number | undefined;
	let toolsExpanded = false;
	let hideThinkingBlock = false;
	let isStreaming = false;
	let streamingComponent: AssistantMessageComponent | undefined;
	const pendingTools = new Map<string, ToolExecutionComponent>();
	const statuses: Record<string, string> = {};
	const widgets: Record<string, { lines: string[]; placement?: "aboveEditor" | "belowEditor" }> = {};
	let usageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: undefined as number | undefined };

	// Dialog queue for RPC extension_ui_request
	const dialogQueue: RpcExtensionUIRequest[] = [];
	let activeDialogOverlay: { hide: () => void } | undefined;

	// Containers
	const chatContainer = new Container();
	const pendingMessagesContainer = new Container();
	const statusContainer = new Container();
	const widgetsAboveContainer = new Container();
	const widgetsBelowContainer = new Container();
	let workingIndicator: any;

	const requestRender = () => tui?.requestRender();

	const conn = new DaemonConnection(opts.url, opts.token, {
		onRtt(ms) {
			rttMs = ms;
			requestRender();
		},
		onStatusChange(status, detail) {
			connectionStatus = status;
			if (detail) remoteHost = detail;
			requestRender();
		},
		onSessionMeta(sid, branch, summary) {
			if (sid !== sessionId) return;
			gitBranch = branch;
			if (summary.sessionName && sessionState) {
				sessionState = { ...sessionState, sessionName: summary.sessionName };
			}
			requestRender();
		},
		onSessionExit(sid, code, signal, stderrTail) {
			if (sid !== sessionId) return;
			setWorking(false);
			addSystemNotice(`Remote Pi session exited (code=${code}, signal=${signal})${stderrTail ? `\n${stderrTail.slice(-300)}` : ""}`, "error");
			requestRender();
		},
		onRpcEvent(sid, _seq, payload) {
			if (sid !== sessionId) return;
			handleRpcEvent(payload);
		},
	});

	const hello = await conn.connect();
	remoteHost = hello.host;
	remoteCwd = opts.cwd || hello.defaultCwd;

	// 3. Pick, attach, or create remote session
	if (opts.newSession || (!sessionId && hello.sessions.length === 0)) {
		const created = await conn.createSession({ cwd: opts.cwd, piArgs: opts.piArgs });
		sessionId = created.id;
	} else if (!sessionId) {
		// Attach to most recently created alive session
		const alive = hello.sessions.filter((s) => s.alive).sort((a, b) => b.createdAt - a.createdAt);
		if (alive.length > 0) {
			sessionId = alive[0].id;
		} else {
			const created = await conn.createSession({ cwd: opts.cwd, piArgs: opts.piArgs });
			sessionId = created.id;
		}
	}

	const { snapshot } = await conn.attach(sessionId);

	// 4. Mount Pi's native TUI (same renderer, viewport, editor, components, theme)
	const tuiMode = opts.tuiMode ?? "fullscreen";
	tui = tuiRendererMod.createInteractiveTui({
		tuiMode,
		showHardwareCursor: false,
		logDirectory: path.join(os.homedir(), ".pi", "agent", "logs"),
	}) as TUI;

	const editor = new CustomEditor(tui, themeMod.getEditorTheme(), keybindings, {
		embedWorkingStatus: true,
	});

	const footer = new RemoteFooterComponent(getTheme, () => ({
		host: remoteHost,
		cwd: remoteCwd,
		gitBranch,
		sessionId: sessionId || "?",
		sessionName: sessionState?.sessionName,
		model: sessionState?.model,
		thinkingLevel: sessionState?.thinkingLevel,
		connectionStatus,
		rttMs,
		inputTokens: usageTotals.input,
		outputTokens: usageTotals.output,
		cacheReadTokens: usageTotals.cacheRead,
		cacheWriteTokens: usageTotals.cacheWrite,
		totalCost: usageTotals.cost,
		contextTokens: usageTotals.contextTokens,
		contextWindow: sessionState?.model?.contextWindow,
		statuses,
	}));

	const viewport = chatViewportMod.createChatViewport({
		document: chatContainer,
		pendingMessages: pendingMessagesContainer,
		status: statusContainer,
		editor,
		footer,
		widgetsAbove: widgetsAboveContainer,
		widgetsBelow: widgetsBelowContainer,
		scrollbar: "auto",
		scrollbarTrackStyle: (text: string) => getTheme().fg("scrollbarTrack", text),
		scrollbarThumbStyle: (text: string) => getTheme().fg("scrollbarThumb", text),
	});

	tui.addChild(chatContainer);
	tui.addChild(pendingMessagesContainer);
	tui.addChild(statusContainer);
	tui.addChild(widgetsAboveContainer);
	tui.addChild(editor);
	tui.addChild(widgetsBelowContainer);
	tui.addChild(footer);

	if (tuiMode === "fullscreen" && typeof (tui as any).setLayoutRoot === "function") {
		(tui as any).setLayoutRoot(viewport.root);
	}

	tui.setFocus(editor);

	// Helper: working spinner in editor border (exact Pi look)
	function setWorking(active: boolean, message = "Working…"): void {
		if (active) {
			if (!workingIndicator) {
				workingIndicator = new statusMod.WorkingStatusIndicator(tui!, message);
				editor.setWorkingStatusIndicator(workingIndicator);
			}
		} else {
			if (workingIndicator) {
				workingIndicator.dispose();
				workingIndicator = undefined;
			}
			editor.setWorkingStatusIndicator(undefined);
		}
		requestRender();
	}

	function addSystemNotice(text: string, level: "info" | "warning" | "error" = "info"): void {
		const theme = getTheme();
		const color = level === "error" ? "error" : level === "warning" ? "warning" : "muted";
		chatContainer.addChild(new Spacer(1));
		chatContainer.addChild(new Text(theme.fg(color, text), 1, 0));
	}

	function rebuildWidgets(): void {
		widgetsAboveContainer.clear();
		widgetsBelowContainer.clear();
		for (const w of Object.values(widgets)) {
			const target = w.placement === "belowEditor" ? widgetsBelowContainer : widgetsAboveContainer;
			for (const line of w.lines) {
				target.addChild(new Text(line, 1, 0));
			}
		}
	}

	function updateUsageFromMessage(msg: any): void {
		const u = msg?.usage;
		if (!u) return;
		usageTotals.input += Number(u.input ?? 0);
		usageTotals.output += Number(u.output ?? 0);
		usageTotals.cacheRead += Number(u.cacheRead ?? 0);
		usageTotals.cacheWrite += Number(u.cacheWrite ?? 0);
		usageTotals.cost += Number(u.cost?.total ?? u.cost ?? 0);
		const ctx = Number(u.input ?? 0) + Number(u.cacheRead ?? 0) + Number(u.cacheWrite ?? 0);
		if (ctx > 0) usageTotals.contextTokens = ctx;
	}

	function createToolComponent(toolName: string, toolCallId: string, args: any): ToolExecutionComponent {
		const renderer = resolveToolRenderer(ext.toolRendererResolvers, toolName);
		const comp = new ToolExecutionComponent(toolName, toolCallId, args, undefined, renderer, tui!, remoteCwd);
		comp.setExpanded(toolsExpanded);
		return comp;
	}

	function renderHistoricalMessages(messages: AgentMessage[]): void {
		chatContainer.clear();
		pendingTools.clear();
		usageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: undefined };

		const toolById = new Map<string, ToolExecutionComponent>();
		const mdTheme = getMarkdownTheme();

		for (const msg of messages as any[]) {
			if (!msg) continue;
			updateUsageFromMessage(msg);

			if (msg.role === "user") {
				const text = extractUserText(msg);
				if (text) {
					chatContainer.addChild(new Spacer(1));
					chatContainer.addChild(new UserMessageComponent(text, mdTheme, undefined, ext.markdownTransformers));
				}
			} else if (msg.role === "assistant") {
				chatContainer.addChild(new Spacer(1));
				const comp = new AssistantMessageComponent(
					msg as AssistantMessage,
					hideThinkingBlock,
					mdTheme,
					"· thought",
					undefined,
					ext.markdownTransformers,
				);
				chatContainer.addChild(comp);
				if (Array.isArray(msg.content)) {
					for (const block of msg.content) {
						if (block?.type === "toolCall") {
							const tc = createToolComponent(block.name, block.id, block.arguments);
							tc.setArgsComplete();
							chatContainer.addChild(tc);
							toolById.set(block.id, tc);
						}
					}
				}
			} else if (msg.role === "toolResult") {
				const tc = toolById.get(msg.toolCallId);
				if (tc) {
					tc.updateResult(
						{
							content: msg.content ?? [],
							details: msg.details,
							isError: Boolean(msg.isError),
						},
						false,
					);
				}
			}
		}
	}

	function applySnapshot(snap: SessionSnapshot): void {
		remoteCwd = snap.session.cwd;
		gitBranch = snap.session.gitBranch;
		sessionState = snap.state;
		isStreaming = Boolean(snap.state?.isStreaming);

		for (const k of Object.keys(statuses)) delete statuses[k];
		Object.assign(statuses, snap.statuses);
		for (const k of Object.keys(widgets)) delete widgets[k];
		Object.assign(widgets, snap.widgets);
		rebuildWidgets();

		// Wire autocomplete with remote slash commands + local /remote commands
		const slashCommands: SlashCommand[] = [
			...snap.commands.map((c) => ({ name: c.name, description: c.description || "" })),
			{ name: "new", description: "Start a new session on remote" },
			{ name: "clear", description: "Start a new session on remote" },
			{ name: "tools", description: "Toggle expanded tool outputs" },
			{ name: "compact", description: "Compact remote session context" },
			{ name: "sessions", description: "Switch or create remote daemon session" },
			{ name: "detach", description: "Detach from remote session and exit" },
		];
		editor.setAutocompleteProvider(new CombinedAutocompleteProvider(slashCommands, process.cwd()));

		renderHistoricalMessages(snap.messages);

		if (ext.warnings.length > 0) {
			for (const w of ext.warnings) addSystemNotice(w, "warning");
		}
		if (isStreaming) setWorking(true);

		for (const dlg of snap.pendingDialogs) {
			enqueueDialog(dlg);
		}
		requestRender();
	}

	function enqueueDialog(req: RpcExtensionUIRequest): void {
		dialogQueue.push(req);
		if (!activeDialogOverlay) showNextDialog();
	}

	function showNextDialog(): void {
		if (activeDialogOverlay || dialogQueue.length === 0 || !tui || !sessionId) return;
		const req = dialogQueue.shift()!;
		const sid = sessionId;

		const finish = (response: any) => {
			activeDialogOverlay?.hide();
			activeDialogOverlay = undefined;
			tui!.setFocus(editor);
			conn.sendExtensionUiResponse(sid, { type: "extension_ui_response", id: req.id, ...response });
			requestRender();
			showNextDialog();
		};

		if (req.method === "select") {
			const comp = new ExtensionSelectorComponent(
				req.title,
				req.options,
				(value) => finish({ value }),
				() => finish({ cancelled: true }),
				{ tui, timeout: req.timeout },
			);
			activeDialogOverlay = tui.showOverlay(comp);
		} else if (req.method === "confirm") {
			const comp = new ExtensionSelectorComponent(
				`${req.title}: ${req.message}`,
				["Yes", "No"],
				(value) => finish({ confirmed: value === "Yes" }),
				() => finish({ cancelled: true }),
				{ tui, timeout: req.timeout },
			);
			activeDialogOverlay = tui.showOverlay(comp);
		} else if (req.method === "input") {
			const comp = new ExtensionInputComponent(
				req.title,
				req.placeholder,
				(value) => finish({ value }),
				() => finish({ cancelled: true }),
				{ tui, timeout: req.timeout },
			);
			activeDialogOverlay = tui.showOverlay(comp);
		} else if (req.method === "editor") {
			const comp = new ExtensionEditorComponent(
				tui,
				keybindings,
				req.title,
				req.prefill,
				(value) => finish({ value }),
				() => finish({ cancelled: true }),
			);
			activeDialogOverlay = tui.showOverlay(comp);
		}
	}

	function handleRpcEvent(ev: any): void {
		if (!ev || typeof ev !== "object") return;
		const mdTheme = getMarkdownTheme();

		switch (ev.type) {
			case "agent_start": {
				isStreaming = true;
				setWorking(true);
				break;
			}
			case "agent_end":
			case "agent_settled": {
				isStreaming = false;
				streamingComponent = undefined;
				setWorking(false);
				if (sessionId) {
					conn
						.sendRpc<RpcSessionState>(sessionId, { type: "get_state" })
						.then((st) => {
							sessionState = st;
							requestRender();
						})
						.catch(() => {});
				}
				break;
			}
			case "message_start": {
				const msg = ev.message;
				if (!msg) break;
				if (msg.role === "user") {
					const text = extractUserText(msg);
					if (text) {
						chatContainer.addChild(new Spacer(1));
						chatContainer.addChild(new UserMessageComponent(text, mdTheme, undefined, ext.markdownTransformers));
					}
				} else if (msg.role === "assistant") {
					chatContainer.addChild(new Spacer(1));
					streamingComponent = new AssistantMessageComponent(
						msg as AssistantMessage,
						hideThinkingBlock,
						mdTheme,
						"· thought",
						undefined,
						ext.markdownTransformers,
					);
					chatContainer.addChild(streamingComponent);
				}
				requestRender();
				break;
			}
			case "message_update": {
				const msg = ev.message;
				if (msg?.role === "assistant" && streamingComponent) {
					streamingComponent.updateContent(msg as AssistantMessage, true);
					// Create/update streaming tool call cards as they appear
					if (Array.isArray(msg.content)) {
						for (const block of msg.content) {
							if (block?.type === "toolCall" && block.id) {
								let tc = pendingTools.get(block.id);
								if (!tc) {
									tc = createToolComponent(block.name, block.id, block.arguments);
									pendingTools.set(block.id, tc);
									chatContainer.addChild(tc);
								} else if (block.arguments !== undefined) {
									tc.updateArgs(block.arguments);
								}
							}
						}
					}
					requestRender();
				}
				break;
			}
			case "message_end": {
				const msg = ev.message;
				updateUsageFromMessage(msg);
				if (msg?.role === "assistant" && streamingComponent) {
					streamingComponent.updateContent(msg as AssistantMessage, false);
					streamingComponent = undefined;
				}
				requestRender();
				break;
			}
			case "tool_execution_start": {
				let tc = pendingTools.get(ev.toolCallId);
				if (!tc) {
					tc = createToolComponent(ev.toolName, ev.toolCallId, ev.args);
					pendingTools.set(ev.toolCallId, tc);
					chatContainer.addChild(tc);
				} else {
					tc.updateArgs(ev.args);
				}
				tc.setArgsComplete();
				tc.markExecutionStarted();
				requestRender();
				break;
			}
			case "tool_execution_update": {
				const tc = pendingTools.get(ev.toolCallId);
				if (tc && ev.partialResult) {
					tc.updateResult({ ...ev.partialResult, isError: false }, true);
					requestRender();
				}
				break;
			}
			case "tool_execution_end": {
				const tc = pendingTools.get(ev.toolCallId);
				if (tc) {
					tc.updateResult(
						{
							content: ev.result?.content ?? [],
							details: ev.result?.details,
							isError: Boolean(ev.isError),
						},
						false,
					);
					pendingTools.delete(ev.toolCallId);
					requestRender();
				}
				break;
			}
			case "compaction_start": {
				setWorking(true, "Compacting context…");
				break;
			}
			case "compaction_end": {
				setWorking(isStreaming);
				if (ev.errorMessage) addSystemNotice(`Compaction failed: ${ev.errorMessage}`, "error");
				else addSystemNotice("Context compacted", "info");
				requestRender();
				break;
			}
			case "extension_ui_request": {
				const req = ev as RpcExtensionUIRequest;
				if (req.method === "notify") {
					addSystemNotice(req.message, req.notifyType ?? "info");
					requestRender();
				} else if (req.method === "setStatus") {
					if (req.statusText === undefined) delete statuses[req.statusKey];
					else statuses[req.statusKey] = req.statusText;
					requestRender();
				} else if (req.method === "setWidget") {
					if (!req.widgetLines) delete widgets[req.widgetKey];
					else widgets[req.widgetKey] = { lines: req.widgetLines, placement: req.widgetPlacement };
					rebuildWidgets();
					requestRender();
				} else if (req.method === "set_editor_text") {
					editor.setText(req.text);
					requestRender();
				} else if (req.method === "select" || req.method === "confirm" || req.method === "input" || req.method === "editor") {
					enqueueDialog(req);
				}
				break;
			}
		}
	}

	// 5. Wire local editor submit + keybindings (0ms local echo!)
	async function handleSubmit(rawText: string): Promise<void> {
		const text = rawText.trim();
		if (!text || !sessionId) return;
		editor.addToHistory(text);

		// Local client slash commands
		if (text === "/detach" || text === "/quit" || text === "/exit") {
			shutdown();
			return;
		}
		if (text === "/tools" || text.startsWith("/tools ")) {
			const arg = text.slice(6).trim().toLowerCase();
			toolsExpanded = arg === "on" ? true : arg === "off" ? false : !toolsExpanded;
			for (const child of chatContainer.children) {
				if (child instanceof ToolExecutionComponent) child.setExpanded(toolsExpanded);
			}
			addSystemNotice(`Tool outputs: ${toolsExpanded ? "expanded" : "collapsed"}`);
			requestRender();
			return;
		}
		if (text === "/new" || text === "/clear") {
			await conn.sendRpc(sessionId, { type: "new_session" });
			const res = await conn.attach(sessionId);
			applySnapshot(res.snapshot);
			addSystemNotice("New session started");
			requestRender();
			return;
		}
		if (text === "/compact" || text.startsWith("/compact ")) {
			const customInstructions = text.slice(8).trim() || undefined;
			setWorking(true, "Compacting…");
			conn.sendRpc(sessionId, { type: "compact", customInstructions }).catch((err) => {
				setWorking(false);
				addSystemNotice(`Compact failed: ${err.message}`, "error");
				requestRender();
			});
			return;
		}
		if (text === "/sessions") {
			const list = await conn.listSessions();
			const options = [
				...list.map((s) => `${s.id}  (${s.cwd}${s.sessionName ? ` • ${s.sessionName}` : ""}${s.isStreaming ? " • running" : ""})`),
				"+ New remote session",
			];
			const picker = new ExtensionSelectorComponent(
				`Remote sessions on ${remoteHost}`,
				options,
				async (choice) => {
					overlay.hide();
					tui!.setFocus(editor);
					if (choice.startsWith("+ ")) {
						const created = await conn.createSession({ cwd: remoteCwd });
						sessionId = created.id;
					} else {
						sessionId = choice.split(/\s+/)[0];
					}
					const res = await conn.attach(sessionId);
					applySnapshot(res.snapshot);
				},
				() => {
					overlay.hide();
					tui!.setFocus(editor);
					requestRender();
				},
				{ tui },
			);
			const overlay = tui!.showOverlay(picker);
			return;
		}

		// Local !bash command routed to remote Pi's bash RPC
		if (text.startsWith("!") && text.length > 1) {
			const excludeFromContext = text.startsWith("!!");
			const cmd = (excludeFromContext ? text.slice(2) : text.slice(1)).trim();
			if (!cmd) return;
			setWorking(true, `Running !${cmd.slice(0, 40)}…`);
			try {
				const res = await conn.sendRpc<{ output: string; exitCode: number }>(sessionId, {
					type: "bash",
					command: cmd,
					excludeFromContext,
				});
				addSystemNotice(`$ ${cmd} (exit ${res.exitCode})\n${res.output || "(no output)"}`, res.exitCode === 0 ? "info" : "error");
			} catch (err: any) {
				addSystemNotice(`Bash failed: ${err.message}`, "error");
			} finally {
				setWorking(false);
			}
			return;
		}

		// Normal prompt (or steer if already streaming)
		try {
			await conn.sendRpc(sessionId, {
				type: "prompt",
				message: text,
				streamingBehavior: isStreaming ? "steer" : undefined,
			});
		} catch (err: any) {
			addSystemNotice(`Prompt error: ${err.message}`, "error");
			requestRender();
		}
	}

	editor.onSubmit = (val: string) => {
		void handleSubmit(val);
	};

	editor.onEscape = () => {
		if (isStreaming && sessionId) {
			void conn.sendRpc(sessionId, { type: "abort" });
		}
	};

	editor.onCtrlD = () => {
		shutdown();
	};

	editor.onAction("app.tools.expand", () => {
		toolsExpanded = !toolsExpanded;
		for (const child of chatContainer.children) {
			if (child instanceof ToolExecutionComponent) child.setExpanded(toolsExpanded);
		}
		requestRender();
	});

	editor.onAction("app.thinking.toggle", () => {
		hideThinkingBlock = !hideThinkingBlock;
		for (const child of chatContainer.children) {
			if (child instanceof AssistantMessageComponent) child.setHideThinkingBlock(hideThinkingBlock);
		}
		requestRender();
	});

	editor.onAction("app.thinking.cycle", () => {
		if (!sessionId) return;
		conn
			.sendRpc<{ level: ThinkingLevel } | null>(sessionId, { type: "cycle_thinking_level" })
			.then((res) => {
				if (res && sessionState) {
					sessionState = { ...sessionState, thinkingLevel: res.level };
					requestRender();
				}
			})
			.catch(() => {});
	});

	editor.onAction("app.model.cycleForward", () => {
		if (!sessionId) return;
		conn
			.sendRpc<{ model: any; thinkingLevel: ThinkingLevel } | null>(sessionId, { type: "cycle_model" })
			.then((res) => {
				if (res && sessionState) {
					sessionState = { ...sessionState, model: res.model, thinkingLevel: res.thinkingLevel };
					requestRender();
				}
			})
			.catch(() => {});
	});

	editor.onAction("app.clear", () => {
		if (editor.getText().length > 0) {
			editor.setText("");
			requestRender();
		} else if (isStreaming && sessionId) {
			void conn.sendRpc(sessionId, { type: "abort" });
		}
	});

	// Apply initial snapshot & start TUI
	applySnapshot(snapshot);
	tui.start();

	let resolvedShutdown: (() => void) | undefined;
	const donePromise = new Promise<void>((resolve) => {
		resolvedShutdown = resolve;
	});

	function shutdown(): void {
		setWorking(false);
		conn.close();
		tui?.stop();
		resolvedShutdown?.();
	}

	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);

	await donePromise;
}
