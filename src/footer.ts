import os from "node:os";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export interface RemoteFooterState {
	host: string;
	cwd: string;
	gitBranch?: string;
	sessionId: string;
	sessionName?: string;
	model?: Model<any>;
	thinkingLevel?: ThinkingLevel;
	connectionStatus: "connecting" | "connected" | "reconnecting" | "closed";
	rttMs?: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalCost: number;
	contextTokens?: number;
	contextWindow?: number;
	statuses: Record<string, string>;
}

function formatPwdShort(cwd: string): string {
	const home = os.homedir();
	if (cwd === home) return "~";
	const rel = cwd.startsWith(home + "/") ? "~/" + cwd.slice(home.length + 1) : cwd;
	const parts = rel.split("/").filter(Boolean);
	if (parts.length <= 3) return rel;
	return `${parts[0]}/…/${parts.slice(-2).join("/")}`;
}

function formatTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	return `${Math.round(count / 1_000_000)}M`;
}

function thinkingColor(theme: Theme, level?: ThinkingLevel): (s: string) => string {
	switch (level) {
		case "minimal":
			return (s) => theme.fg("thinkingMinimal", s);
		case "low":
			return (s) => theme.fg("thinkingLow", s);
		case "medium":
			return (s) => theme.fg("thinkingMedium", s);
		case "high":
			return (s) => theme.fg("thinkingHigh", s);
		case "xhigh":
			return (s) => theme.fg("thinkingXhigh", s);
		case "max":
			return (s) => theme.fg("thinkingMax", s);
		default:
			return (s) => theme.fg("dim", s);
	}
}

function joinLeftRight(left: string, right: string, width: number, ellipsis: string): string {
	const minGap = 2;
	const leftW = visibleWidth(left);
	const rightW = visibleWidth(right);
	if (leftW + minGap + rightW <= width) {
		return left + " ".repeat(width - leftW - rightW) + right;
	}
	const maxRight = Math.max(0, width - Math.min(leftW, Math.floor(width * 0.55)) - minGap);
	const fittedRight = rightW <= maxRight ? right : truncateToWidth(right, maxRight, ellipsis);
	const fittedRightW = visibleWidth(fittedRight);
	const maxLeft = Math.max(0, width - fittedRightW - minGap);
	const fittedLeft = leftW <= maxLeft ? left : truncateToWidth(left, maxLeft, ellipsis);
	const gap = Math.max(1, width - visibleWidth(fittedLeft) - fittedRightW);
	return truncateToWidth(fittedLeft + " ".repeat(gap) + fittedRight, width, ellipsis);
}

/**
 * 1:1 visual match for `optchat-session.ts`'s two-row compact footer,
 * plus a subtle remote host + RTT badge (`abhia • 240ms`).
 */
export class RemoteFooterComponent implements Component {
	private readonly getTheme: () => Theme;
	private readonly getState: () => RemoteFooterState;

	constructor(getTheme: () => Theme, getState: () => RemoteFooterState) {
		this.getTheme = getTheme;
		this.getState = getState;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const theme = this.getTheme();
		const s = this.getState();
		const ellipsis = theme.fg("dim", "…");
		const narrow = width < 72;

		// Row 1 left: host badge • pwd (branch) • session name
		const connDot =
			s.connectionStatus === "connected"
				? theme.fg("success", "●")
				: s.connectionStatus === "reconnecting"
					? theme.fg("warning", "◐")
					: theme.fg("error", "○");
		const rttStr = s.rttMs !== undefined ? theme.fg("dim", ` ${s.rttMs}ms`) : "";
		let row1Left = `${connDot} ${theme.fg("accent", s.host)}${rttStr}${theme.fg("dim", " • ")}${theme.fg("muted", formatPwdShort(s.cwd))}`;
		if (s.gitBranch) {
			row1Left += ` ${theme.fg("syntaxKeyword", `(${s.gitBranch})`)}`;
		}
		if (s.sessionName) {
			row1Left += `${theme.fg("dim", " • ")}${theme.fg("text", s.sessionName)}`;
		}
		const runningCmds = s.statuses["running-commands"]?.trim();
		if (runningCmds) {
			row1Left += `${theme.fg("dim", " • ")}${runningCmds}`;
		}

		// Row 1 right: (provider) model • thinking
		const modelId = s.model?.id || "no-model";
		const providerPrefix = !narrow && s.model?.provider ? theme.fg("dim", `(${s.model.provider}) `) : "";
		const modelStyled = theme.fg("text", modelId);
		const thinkingStyled =
			s.model?.reasoning && s.thinkingLevel
				? `${theme.fg("dim", " • ")}${thinkingColor(theme, s.thinkingLevel)(s.thinkingLevel)}`
				: "";
		const row1Right = `${providerPrefix}${modelStyled}${thinkingStyled}`;
		const row1 = joinLeftRight(row1Left, row1Right, width, ellipsis);

		// Row 2: left = token/cost/context stats, right = remote session id + statuses
		const statsParts: string[] = [];
		if (s.inputTokens > 0 || s.outputTokens > 0) {
			statsParts.push(`↑${formatTokens(s.inputTokens)} ↓${formatTokens(s.outputTokens)}`);
		}
		if (s.cacheReadTokens > 0) {
			statsParts.push(`R${formatTokens(s.cacheReadTokens)}`);
		}
		if (s.totalCost > 0) {
			statsParts.push(`$${s.totalCost.toFixed(2)}`);
		}
		if (s.contextTokens !== undefined && s.contextWindow) {
			const pct = Math.min(100, Math.round((s.contextTokens / s.contextWindow) * 100));
			const pctColor = pct >= 90 ? "error" : pct >= 70 ? "warning" : "muted";
			statsParts.push(theme.fg(pctColor, `${pct}%/${formatTokens(s.contextWindow)}`));
		}
		const row2Left = theme.fg("dim", statsParts.join("  "));

		const otherStatuses = Object.entries(s.statuses)
			.filter(([k]) => k !== "running-commands" && k !== "optchat" && k !== "optchat.role" && k !== "optchat-compact")
			.map(([, v]) => v)
			.filter(Boolean);
		const row2Right = theme.fg("dim", [...otherStatuses, `remote:${s.sessionId}`].join(" • "));
		const row2 = joinLeftRight(row2Left, row2Right, width, ellipsis);

		return [row1, row2];
	}
}
