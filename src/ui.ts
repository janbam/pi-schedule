/**
 * TUI renderers, footer status formatting, and interactive `/schedules` panel
 * for `pi-schedule`.
 */

import type {
	AgentToolResult,
	KeybindingHints,
	KeybindingsManager,
	MessageRenderer,
	MessageRenderOptions,
	Theme,
	ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Box, type Component, matchesKey, Text, truncateToWidth, type TUI } from "@earendil-works/pi-tui";
import type { ScheduleManager } from "./scheduler.ts";
import { isRecurringKind } from "./scheduler.ts";
import { formatCountdown, formatDuration, formatTimestamp } from "./time.ts";
import type { ScheduleRecord, ScheduleToolDetails, WakeupMessageDetails } from "./types.ts";

/** Truncate single-line text cleanly with an ellipsis for compact previews. */
function previewText(text: string, maxLen: number): string {
	const singleLine = text.replace(/\s+/g, " ").trim();
	if (singleLine.length <= maxLen) return singleLine;
	return `${singleLine.slice(0, Math.max(0, maxLen - 1))}…`;
}

/** Format a compact timing summary such as `in 5m`, `at 14:30`, `every 30s`, `cron *\/5 * * * *`. */
export function formatTimingBadge(schedule: Pick<ScheduleRecord, "kind" | "spec">): string {
	return `${schedule.kind} ${schedule.spec}`;
}

/**
 * Format when a schedule will next fire (only when `status === "active"`),
 * otherwise returning its lifecycle status (`paused`, `completed`, `cancelled`, `expired`).
 */
export function formatScheduleWhen(
	schedule: Pick<ScheduleRecord, "status" | "effectiveNextRunAt" | "timezone">,
	nowMs: number,
	options?: { withTimestamp?: boolean },
): string {
	if (schedule.status !== "active" || schedule.effectiveNextRunAt === null) {
		return schedule.status;
	}
	const countdown = formatCountdown(schedule.effectiveNextRunAt, nowMs);
	if (options?.withTimestamp) {
		return `${formatTimestamp(schedule.effectiveNextRunAt, schedule.timezone, { compact: true })} (${countdown})`;
	}
	return countdown;
}

/** Format a concise footer status string, or `undefined` when no active/paused schedules exist. */
export function formatFooterStatus(manager: ScheduleManager, nowMs: number, theme?: Theme): string | undefined {
	const counts = manager.getCounts();
	if (counts.active === 0 && counts.paused === 0) {
		return undefined;
	}

	const next = manager.getNextActive();
	let plain: string;
	if (!next || next.effectiveNextRunAt === null) {
		plain = `⏰ ${counts.paused} paused`;
	} else {
		const targetName = next.label ? `${next.id} ${next.label}` : next.id;
		const countdown = formatCountdown(next.effectiveNextRunAt, nowMs);
		if (counts.active === 1 && counts.paused === 0) {
			plain = `⏰ ${targetName} ${countdown}`;
		} else {
			const totalLive = counts.active + counts.paused;
			const pausedNote = counts.paused > 0 ? ` (${counts.paused} paused)` : "";
			plain = `⏰ ${totalLive} schedules${pausedNote} · next: ${targetName} ${countdown}`;
		}
	}

	return theme ? theme.fg("accent", plain) : plain;
}

/** Minimal subset of pi's tool render context needed by `pi-schedule` renderers. */
export interface ScheduleRenderContext extends KeybindingHints {
	lastComponent: Component | undefined;
	isError: boolean;
}

/** Render a compact header for a `schedule` tool call in the TUI. */
export function renderScheduleCall(
	args: {
		action?: unknown;
		id?: string;
		all?: boolean;
		in?: string;
		at?: string;
		every?: string;
		cron?: string;
		label?: string;
		prompt?: string;
	},
	theme: Theme,
	context: ScheduleRenderContext,
): Component {
	const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
	let line = theme.fg("toolTitle", theme.bold("schedule "));
	line += theme.fg("accent", typeof args.action === "string" ? args.action : "?");

	if (args.id) {
		line += ` ${theme.fg("muted", args.id)}`;
	} else if (args.all) {
		line += ` ${theme.fg("muted", "all")}`;
	}

	if (args.in) line += ` ${theme.fg("muted", `in ${args.in}`)}`;
	if (args.at) line += ` ${theme.fg("muted", `at ${args.at}`)}`;
	if (args.every) line += ` ${theme.fg("muted", `every ${args.every}`)}`;
	if (args.cron) line += ` ${theme.fg("muted", `cron "${args.cron}"`)}`;
	if (args.label) line += ` ${theme.fg("dim", `[${args.label}]`)}`;
	if (args.prompt) line += ` ${theme.fg("dim", `"${previewText(args.prompt, 48)}"`)}`;

	text.setText(line);
	return text;
}

/** Render the result of a `schedule` tool call with compact and expanded views. */
export function renderScheduleResult(
	result: AgentToolResult<ScheduleToolDetails | undefined>,
	options: ToolRenderResultOptions,
	theme: Theme,
	context: ScheduleRenderContext,
): Component {
	const details = result.details;
	const fallbackText = result.content[0]?.type === "text" ? result.content[0].text : "";

	if (context.isError || details?.error) {
		return new Text(theme.fg("error", details?.error ?? fallbackText), 0, 0);
	}
	if (!details) {
		return new Text(fallbackText, 0, 0);
	}

	const nowMs = details.now;

	switch (details.action) {
		case "create":
		case "update": {
			const s = details.schedule;
			if (!s) return new Text(fallbackText, 0, 0);
			const verb = details.action === "create" ? "Scheduled" : "Updated";
			const name = s.label ? `${s.id} (${s.label})` : s.id;
			const nextStr = formatScheduleWhen(s, nowMs, { withTimestamp: true });
			let out =
				theme.fg("success", `✓ ${verb} `) +
				theme.fg("accent", name) +
				theme.fg("muted", ` · ${formatTimingBadge(s)} · ${nextStr}`);

			if (options.expanded) {
				out += `\n  ${theme.fg("dim", `deliver: ${s.deliverAs} | tz: ${s.timezone}`)}`;
				if (s.maxRuns !== undefined && isRecurringKind(s.kind)) {
					out += theme.fg("dim", ` | max_runs: ${s.maxRuns}`);
				}
				if (s.untilAt !== undefined) {
					out += theme.fg("dim", ` | until: ${formatTimestamp(s.untilAt, s.timezone, { compact: true })}`);
				}
				if (s.cancelOnUserInput) out += theme.fg("dim", " | cancel_on_user_input");
				if (s.skipIfBusy) out += theme.fg("dim", " | skip_if_busy");
				out += `\n  ${theme.fg("muted", `prompt: ${s.prompt}`)}`;
			} else {
				out += ` ${theme.fg("dim", `(${context.keyHint("app.tools.expand", "to expand")})`)}`;
			}
			return new Text(out, 0, 0);
		}

		case "list": {
			const list = details.schedules ?? [];
			if (list.length === 0) {
				return new Text(
					theme.fg("dim", `No active schedules · ${formatTimestamp(nowMs, details.timezone, { compact: true })}`),
					0,
					0,
				);
			}
			const limit = options.expanded ? list.length : Math.min(list.length, 5);
			const lines: string[] = [
				theme.fg("muted", `${list.length} schedule(s) · ${formatTimestamp(nowMs, details.timezone, { compact: true })}`),
			];
			for (const s of list.slice(0, limit)) {
				const badge =
					s.status === "active"
						? theme.fg("success", "●")
						: s.status === "paused"
							? theme.fg("warning", "⏸")
							: theme.fg("dim", "○");
				const name = s.label ? `${s.id} (${s.label})` : s.id;
				const when = formatScheduleWhen(s, nowMs);
				lines.push(
					`  ${badge} ${theme.fg("accent", name)} ${theme.fg("muted", `${formatTimingBadge(s)} · ${when}`)} ${theme.fg("dim", `"${previewText(s.prompt, 44)}"`)}`,
				);
			}
			if (!options.expanded && list.length > limit) {
				lines.push(
					theme.fg("dim", `  … ${list.length - limit} more (${context.keyHint("app.tools.expand", "to expand")})`),
				);
			}
			return new Text(lines.join("\n"), 0, 0);
		}

		case "pause":
		case "resume":
		case "cancel": {
			const ids = details.affectedIds ?? [];
			const verb =
				details.action === "pause" ? "Paused" : details.action === "resume" ? "Resumed" : "Cancelled";
			if (ids.length === 0) {
				return new Text(theme.fg("dim", `No matching schedules to ${details.action}.`), 0, 0);
			}
			return new Text(
				theme.fg("success", `✓ ${verb} `) + theme.fg("accent", ids.join(", ")),
				0,
				0,
			);
		}

		default:
			return new Text(fallbackText, 0, 0);
	}
}

/** Render a `pi-schedule:wakeup` custom message cleanly inside the TUI transcript. */
export const renderWakeupMessage: MessageRenderer<WakeupMessageDetails> = (
	message,
	options: MessageRenderOptions,
	theme: Theme,
): Component => {
	const details = message.details;
	const box = new Box(options.outputPad, 1, (line) => theme.bg("customMessageBg", line));

	if (!details) {
		const raw = typeof message.content === "string" ? message.content : "";
		box.addChild(new Text(theme.fg("accent", "⏰ Scheduled wakeup\n") + raw, 0, 0));
		return box;
	}

	const name = details.label ? `${details.scheduleId} "${details.label}"` : details.scheduleId;
	const runTag = !isRecurringKind(details.kind)
		? "one-shot"
		: details.maxRuns !== undefined
			? `run ${details.runNumber}/${details.maxRuns}`
			: `run #${details.runNumber}`;

	let header =
		theme.fg("accent", theme.bold(`⏰ Scheduled wakeup · ${name}`)) +
		theme.fg("muted", ` · ${runTag} · ${formatTimestamp(details.firedAt, details.timezone, { compact: true })}`);

	if (details.manualTrigger) {
		header += theme.fg("warning", " · manual");
	} else if (details.delayMs >= 5_000) {
		header += theme.fg("warning", ` · delayed ${formatDuration(details.delayMs)}`);
	}

	const promptBody = options.expanded
		? details.prompt
		: previewText(details.prompt, 160);

	box.addChild(new Text(header, 0, 0));
	box.addChild(new Text(theme.fg("text", promptBody), 0, 0));

	if (options.expanded) {
		const meta: string[] = [`spec: ${details.kind} ${details.spec}`, `deliver: ${details.deliverAs}`];
		if (details.nextRunAt !== null) {
			meta.push(`next: ${formatTimestamp(details.nextRunAt, details.timezone, { compact: true })}`);
		} else if (details.completedAfterRun) {
			meta.push("completed");
		}
		box.addChild(new Text(theme.fg("dim", meta.join(" · ")), 0, 0));
	} else if (details.prompt.length > 160 || details.prompt.includes("\n")) {
		box.addChild(new Text(theme.fg("dim", `(${options.keyHint("app.tools.expand", "to expand")})`), 0, 0));
	}

	return box;
}

/** Actions available from the interactive `/schedules` TUI panel. */
export interface SchedulesPanelCallbacks {
	onPauseToggle: (id: string) => void;
	onCancel: (id: string) => void;
	onTrigger: (id: string) => void;
	onClose: () => void;
}

/**
 * Interactive TUI overlay/panel for inspecting and managing schedules via `/schedules`.
 *
 * Refreshes live countdowns once per second while open and cleans up its interval on close.
 */
export class SchedulesPanel implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly manager: ScheduleManager;
	private readonly callbacks: SchedulesPanelCallbacks;

	private selectedIndex = 0;
	private selectedId: string | undefined;
	private showHistory = false;
	private statusMessage = "";
	private refreshTimer: ReturnType<typeof setInterval> | undefined;

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		manager: ScheduleManager,
		callbacks: SchedulesPanelCallbacks,
	) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.manager = manager;
		this.callbacks = callbacks;

		this.refreshTimer = setInterval(() => {
			this.tui.requestRender();
		}, 1_000);
		this.refreshTimer.unref?.();
	}

	/** Release the live countdown interval (invoked both by `close()` and pi's `ctx.ui.custom` teardown). */
	dispose(): void {
		if (this.refreshTimer) {
			clearInterval(this.refreshTimer);
			this.refreshTimer = undefined;
		}
	}

	/** Stop the live refresh interval before closing the component. */
	private close(): void {
		this.dispose();
		this.callbacks.onClose();
	}

	/** Reconcile `selectedIndex` with `selectedId` so cursor sticks to a schedule even if re-sorted. */
	private resolveSelection(items: ScheduleRecord[]): number {
		if (items.length === 0) {
			this.selectedIndex = 0;
			this.selectedId = undefined;
			return -1;
		}
		if (this.selectedId) {
			const idx = items.findIndex((s) => s.id === this.selectedId);
			if (idx !== -1) {
				this.selectedIndex = idx;
				return idx;
			}
		}
		this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, items.length - 1));
		this.selectedId = items[this.selectedIndex]!.id;
		return this.selectedIndex;
	}

	/** Handle keyboard navigation and schedule actions. */
	handleInput(data: string): void {
		if (this.keybindings.matches(data, "tui.select.cancel") || matchesKey(data, "escape") || data === "q") {
			this.close();
			return;
		}

		const items = this.manager.list({ includeHistory: this.showHistory });

		if (data === "h" || data === "H") {
			this.showHistory = !this.showHistory;
			const nextItems = this.manager.list({ includeHistory: this.showHistory });
			this.resolveSelection(nextItems);
			this.statusMessage = this.showHistory ? "Showing history" : "Showing active & paused only";
			this.tui.requestRender();
			return;
		}

		if (items.length === 0) return;
		const currentIndex = this.resolveSelection(items);

		if (matchesKey(data, "up") || data === "k") {
			const nextIdx = (currentIndex - 1 + items.length) % items.length;
			this.selectedIndex = nextIdx;
			this.selectedId = items[nextIdx]!.id;
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, "down") || data === "j") {
			const nextIdx = (currentIndex + 1) % items.length;
			this.selectedIndex = nextIdx;
			this.selectedId = items[nextIdx]!.id;
			this.tui.requestRender();
			return;
		}

		const selected = items[currentIndex];
		if (!selected) return;

		try {
			if (data === "p" || data === "P") {
				this.callbacks.onPauseToggle(selected.id);
				this.selectedId = selected.id;
				const after = this.manager.resolve(selected.id);
				this.statusMessage =
					after.status === "paused"
						? `Paused ${selected.id}`
						: after.status === "expired"
							? `Expired ${selected.id}`
							: `Resumed ${selected.id}`;
				this.tui.requestRender();
			} else if (data === "d" || data === "x" || matchesKey(data, "delete")) {
				this.callbacks.onCancel(selected.id);
				if (!this.showHistory) {
					this.selectedId = undefined;
				}
				this.statusMessage = `Cancelled ${selected.id}`;
				this.tui.requestRender();
			} else if (data === "t" || data === "T") {
				this.callbacks.onTrigger(selected.id);
				this.close();
			}
		} catch (err) {
			this.statusMessage = err instanceof Error ? err.message : String(err);
			this.tui.requestRender();
		}
	}

	/** Render the schedule table and keybinding footer. */
	render(width: number): string[] {
		const th = this.theme;
		const nowMs = Date.now();
		const items = this.manager.list({ includeHistory: this.showHistory });
		const currentIndex = this.resolveSelection(items);

		const lines: string[] = [];
		const title = th.fg("accent", th.bold(" ⏰ Schedules "));
		const ruleWidth = Math.max(0, width - 17);
		lines.push(truncateToWidth(th.fg("borderMuted", "───") + title + th.fg("borderMuted", "─".repeat(ruleWidth)), width));

		const counts = this.manager.getCounts();
		lines.push(
			truncateToWidth(
				`  ${th.fg("muted", `Active: ${counts.active} · Paused: ${counts.paused} · Total: ${counts.total}`)}`,
				width,
			),
		);
		lines.push("");

		if (items.length === 0) {
			lines.push(
				truncateToWidth(
					`  ${th.fg("dim", this.showHistory ? "No schedules in this session." : "No active or paused schedules. Press h to view history.")}`,
					width,
				),
			);
		} else {
			for (let i = 0; i < items.length; i++) {
				const s = items[i]!;
				const isSelected = i === currentIndex;
				const cursor = isSelected ? th.fg("accent", "▸") : " ";
				const dot =
					s.status === "active"
						? th.fg("success", "●")
						: s.status === "paused"
							? th.fg("warning", "⏸")
							: th.fg("dim", "○");
				const name = s.label ? `${s.id} (${s.label})` : s.id;
				const when = formatScheduleWhen(s, nowMs, { withTimestamp: true });
				const runs = isRecurringKind(s.kind)
					? s.maxRuns !== undefined
						? `runs ${s.runCount}/${s.maxRuns}`
						: `runs ${s.runCount}`
					: s.runCount > 0
						? "fired"
						: "one-shot";

				const row1 = ` ${cursor} ${dot} ${th.fg(isSelected ? "accent" : "text", name)} ${th.fg("muted", `· ${formatTimingBadge(s)} · ${when} · ${runs}`)}`;
				lines.push(truncateToWidth(row1, width));

				if (isSelected) {
					const flags: string[] = [`deliver: ${s.deliverAs}`, `tz: ${s.timezone}`];
					if (s.cancelOnUserInput) flags.push("cancel_on_user_input");
					if (s.skipIfBusy) flags.push("skip_if_busy");
					if (s.untilAt !== undefined) {
						flags.push(`until: ${formatTimestamp(s.untilAt, s.timezone, { compact: true })}`);
					}
					lines.push(truncateToWidth(`     ${th.fg("dim", flags.join(" · "))}`, width));
					lines.push(truncateToWidth(`     ${th.fg("muted", previewText(s.prompt, Math.max(20, width - 8)))}`, width));
				}
			}
		}

		lines.push("");
		if (this.statusMessage) {
			lines.push(truncateToWidth(`  ${th.fg("warning", this.statusMessage)}`, width));
		}
		lines.push(
			truncateToWidth(
				`  ${th.fg("dim", "↑/↓ select · p pause/resume · t trigger now · d cancel · h history · q/Esc close")}`,
				width,
			),
		);
		lines.push("");

		return lines;
	}

	/** No-op invalidate (live state is read directly from `ScheduleManager` on each render). */
	invalidate(): void {}
}
