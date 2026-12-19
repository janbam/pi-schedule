/**
 * `pi-schedule` extension entry point.
 *
 * Gives the AI agent a `schedule` tool for one-shot (`in`, `at`) and recurring
 * (`every`, `cron`) self-wakeups, persists branch-accurate state in session entries,
 * renders clean wakeup banners and footer countdowns, and exposes `/schedules` for
 * human inspection and control.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { isRecurringKind, ScheduleManager } from "./scheduler.ts";
import { formatCountdown, formatDuration, formatTimestamp, getLocalTimezone } from "./time.ts";
import {
	type DeliveryMode,
	SCHEDULE_STATE_ENTRY_TYPE,
	SCHEDULE_STATUS_KEY,
	SCHEDULE_WAKEUP_MESSAGE_TYPE,
	type ScheduleAction,
	type ScheduleRecord,
	type ScheduleSnapshot,
	type ScheduleToolDetails,
	type WakeupMessageDetails,
} from "./types.ts";
import {
	formatFooterStatus,
	formatScheduleWhen,
	formatTimingBadge,
	renderScheduleCall,
	renderScheduleResult,
	renderWakeupMessage,
	SchedulesPanel,
} from "./ui.ts";

/** TypeBox parameter schema for the `schedule` tool. */
export const ScheduleToolParams = Type.Object({
	action: StringEnum(["create", "list", "update", "pause", "resume", "cancel"] as const, {
		description:
			"Operation: create a schedule, list schedules (also reports current local time and timezone), update/reschedule an existing schedule, pause/resume, or cancel.",
	}),
	id: Type.Optional(
		Type.String({
			description: "Schedule ID (e.g. 's1') or unique label. Required for update, pause, resume, and cancel (unless all=true).",
		}),
	),
	all: Type.Optional(
		Type.Boolean({
			description: "For cancel, pause, or resume: apply to all matching schedules.",
		}),
	),
	in: Type.Optional(
		Type.String({
			description: "Relative one-shot delay with units, e.g. '30s', '5m', '1h30m', '2d 4h', '1.5h'.",
		}),
	),
	at: Type.Optional(
		Type.String({
			description:
				"Absolute one-shot time in local or specified timezone, e.g. '14:30', '2:30pm', 'tomorrow 09:00', 'mon 09:00', '2026-12-19 14:30', or ISO-8601 '2026-12-19T14:30:00+01:00'. Bare times roll to tomorrow if already passed today.",
		}),
	),
	every: Type.Optional(
		Type.String({
			description: "Recurring interval with units (min 1s), e.g. '30s', '5m', '1h30m', '1d'.",
		}),
	),
	cron: Type.Optional(
		Type.String({
			description: "5-field cron ('min hour dom month dow', e.g. '*/5 * * * *', '0 9 * * 1-5') or macro (@hourly, @daily, @weekly, @monthly, @yearly).",
		}),
	),
	timezone: Type.Optional(
		Type.String({
			description: "Optional IANA timezone for 'at', 'cron', and 'until' (e.g. 'Europe/Berlin', 'UTC'). Defaults to system local timezone.",
		}),
	),
	prompt: Type.Optional(
		Type.String({
			description: "Self-directed wakeup prompt delivered back to you when the schedule fires (required for create).",
		}),
	),
	label: Type.Optional(
		Type.String({
			description: "Optional short label (e.g. 'ci-poll', 'deploy-check') displayed in wakeups and the status bar.",
		}),
	),
	max_runs: Type.Optional(
		Type.Integer({
			minimum: 1,
			description: "Maximum number of firings for a recurring schedule before it auto-completes.",
		}),
	),
	until: Type.Optional(
		Type.String({
			description: "Expiration cutoff for recurring schedules: either a relative duration ('2h') or an absolute time ('18:00', 'tomorrow 09:00', ISO-8601).",
		}),
	),
	jitter: Type.Optional(
		Type.String({
			description: "Optional random delay spread added per run (e.g. '10s', '2m'). Default is exact timing with no jitter.",
		}),
	),
	deliver_as: Type.Optional(
		StringEnum(["followUp", "steer", "nextTurn"] as const, {
			description:
				"Delivery mode: 'followUp' (default: wake immediately if idle, or queue after current run if busy), 'steer' (wake if idle, or steer after current turn's tools if busy), 'nextTurn' (attach silently to next user prompt without waking on its own).",
		}),
	),
	cancel_on_user_input: Type.Optional(
		Type.Boolean({
			description: "If true, automatically cancel this schedule when the user sends a new message before it fires.",
		}),
	),
	skip_if_busy: Type.Optional(
		Type.Boolean({
			description: "If true, skip a firing if the agent is already running when the timer triggers.",
		}),
	),
	include_history: Type.Optional(
		Type.Boolean({
			description: "For list: include completed, cancelled, and expired schedules (default false).",
		}),
	),
});

/** Static TypeScript input type for the `schedule` tool. */
export type ScheduleToolInput = Static<typeof ScheduleToolParams>;

/** Format one `ScheduleRecord` as a crisp multi-detail line for LLM tool output. */
function formatScheduleSummaryLine(s: ScheduleRecord, nowMs: number): string {
	const name = s.label ? `${s.id} "${s.label}"` : s.id;
	const parts: string[] = [
		`- ${name} [${s.status}]`,
		formatTimingBadge(s),
	];

	if (s.status === "active" && s.effectiveNextRunAt !== null) {
		parts.push(
			`next: ${formatTimestamp(s.effectiveNextRunAt, s.timezone, { compact: true })} (${formatCountdown(s.effectiveNextRunAt, nowMs)})`,
		);
	} else if (s.status === "paused" && s.nextRunAt !== null) {
		parts.push(`was: ${formatTimestamp(s.nextRunAt, s.timezone, { compact: true })}`);
	}

	if (isRecurringKind(s.kind)) {
		parts.push(s.maxRuns !== undefined ? `runs: ${s.runCount}/${s.maxRuns}` : `runs: ${s.runCount}`);
	} else if (s.runCount > 0) {
		parts.push("fired");
	}

	if (s.skippedCount > 0) parts.push(`skipped: ${s.skippedCount}`);
	if (s.untilAt !== undefined) parts.push(`until: ${formatTimestamp(s.untilAt, s.timezone, { compact: true })}`);
	if (s.jitterMs !== undefined) parts.push(`jitter: ${formatDuration(s.jitterMs)}`);
	if (s.deliverAs !== "followUp") parts.push(`deliver: ${s.deliverAs}`);
	if (s.cancelOnUserInput) parts.push("cancel_on_user_input");
	if (s.skipIfBusy) parts.push("skip_if_busy");
	if (s.statusReason) parts.push(`note: ${s.statusReason}`);

	return `${parts.join(" | ")}\n  prompt: ${s.prompt}`;
}

/** Reconstruct the latest `ScheduleSnapshot` from the active session branch. */
function readLatestSnapshot(ctx: ExtensionContext): ScheduleSnapshot | null {
	let latest: ScheduleSnapshot | null = null;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === SCHEDULE_STATE_ENTRY_TYPE) {
			const data = entry.data as ScheduleSnapshot | undefined;
			if (data && data.version === 1 && Array.isArray(data.schedules)) {
				latest = data;
			}
		}
	}
	return latest;
}

/**
 * Register the `pi-schedule` extension on a pi runtime instance.
 *
 * Defers all timer arming until `session_start` and clears all timers cleanly on
 * `session_shutdown` per pi's extension lifecycle contract.
 */
export default function piScheduleExtension(pi: ExtensionAPI): void {
	let activeCtx: ExtensionContext | undefined;
	let statusTickTimer: ReturnType<typeof setTimeout> | undefined;

	/** Stop the adaptive footer countdown refresh timer. */
	const stopStatusTicker = (): void => {
		if (statusTickTimer !== undefined) {
			clearTimeout(statusTickTimer);
			statusTickTimer = undefined;
		}
	};

	/** Update the footer status bar and schedule the next adaptive countdown refresh. */
	const refreshStatusUI = (): void => {
		stopStatusTicker();
		const ctx = activeCtx;
		if (!ctx || !ctx.hasUI) return;

		const nowMs = Date.now();
		const statusText = formatFooterStatus(manager, nowMs, ctx.ui.theme);
		ctx.ui.setStatus(SCHEDULE_STATUS_KEY, statusText);

		// Only keep a UI refresh tick running when an active schedule is counting down.
		const next = manager.getNextActive();
		if (!next || next.effectiveNextRunAt === null) return;

		const remaining = next.effectiveNextRunAt - nowMs;
		const tickMs = remaining <= 120_000 ? 1_000 : remaining <= 3_600_000 ? 15_000 : 60_000;
		statusTickTimer = setTimeout(() => {
			statusTickTimer = undefined;
			refreshStatusUI();
		}, tickMs);
		statusTickTimer.unref?.();
	};

	const manager = new ScheduleManager({
		isAgentIdle: () => activeCtx?.isIdle() ?? true,
		onPersist: (snapshot) => {
			if (!activeCtx) return;
			pi.appendEntry(SCHEDULE_STATE_ENTRY_TYPE, snapshot);
		},
		onFire: (dispatch) => {
			if (!activeCtx) return;
			pi.sendMessage<WakeupMessageDetails>(
				{
					customType: SCHEDULE_WAKEUP_MESSAGE_TYPE,
					content: dispatch.content,
					display: true,
					details: dispatch.details,
				},
				{
					triggerTurn: dispatch.triggerTurn,
					deliverAs: dispatch.deliverAs,
				},
			);
		},
		onStateChange: () => {
			refreshStatusUI();
		},
	});

	// Reconstruct branch-scoped schedule state on session startup, reload, resume, new, and fork.
	pi.on("session_start", async (event, ctx) => {
		activeCtx = ctx;
		const snapshot = readLatestSnapshot(ctx);
		const readOnly = ctx.mode === "print" || ctx.mode === "json";
		const summary = manager.restoreFromSnapshot(snapshot, event.reason, ctx.sessionManager.getSessionId(), {
			readOnly,
		});
		refreshStatusUI();

		if (ctx.hasUI && summary.pausedOnFork > 0) {
			ctx.ui.notify(
				`Paused ${summary.pausedOnFork} inherited schedule(s) on fork. Use /schedules to resume if needed.`,
				"info",
			);
		}
	});

	// Reconcile timers when the user switches branches via `/tree`.
	pi.on("session_tree", async (_event, ctx) => {
		activeCtx = ctx;
		const snapshot = readLatestSnapshot(ctx);
		const readOnly = ctx.mode === "print" || ctx.mode === "json";
		manager.restoreFromSnapshot(snapshot, "tree", ctx.sessionManager.getSessionId(), { readOnly });
		refreshStatusUI();
	});

	// Cancel `cancel_on_user_input` schedules when the human sends a new prompt.
	pi.on("input", async (event, ctx) => {
		activeCtx = ctx;
		if (event.source === "interactive" || event.source === "rpc") {
			const cancelled = manager.handleUserInput();
			if (cancelled.length > 0 && ctx.hasUI) {
				const ids = cancelled.map((s) => s.id).join(", ");
				ctx.ui.notify(`Auto-cancelled schedule(s) on user input: ${ids}`, "info");
			}
		}
		return { action: "continue" as const };
	});

	// Clear per-busy-run recurring coalescing markers once the agent settles idle.
	pi.on("agent_settled", async (_event, ctx) => {
		activeCtx = ctx;
		manager.handleAgentSettled();
	});

	// Idempotent teardown: clear all timers and drop live context references.
	pi.on("session_shutdown", async () => {
		stopStatusTicker();
		manager.dispose();
		activeCtx = undefined;
	});

	// Register custom TUI renderer for injected wakeup messages.
	pi.registerMessageRenderer<WakeupMessageDetails>(SCHEDULE_WAKEUP_MESSAGE_TYPE, renderWakeupMessage);

	// Register the LLM-facing `schedule` tool.
	pi.registerTool<typeof ScheduleToolParams, ScheduleToolDetails>({
		name: "schedule",
		label: "Schedule",
		description:
			"Schedule future self-wakeups (one-shot via `in` or `at`, or recurring via `every` or `cron`), list active schedules with current local time/timezone, update/reschedule, pause/resume, or cancel. After scheduling, end your turn normally to wait; pi will wake you up with your prompt when the timer fires. Never use `sleep` in bash as a timer.",
		promptSnippet: "Schedule one-shot or recurring self-wakeups (`in`, `at`, `every`, `cron`) and manage active timers",
		promptGuidelines: [
			"Use `schedule` instead of shell `sleep` whenever you need to wait, poll periodically, or wake yourself up at a future time.",
			"Call `schedule({ action: \"list\" })` to check current local time, timezone, and active schedules before computing absolute wall-clock times.",
		],
		executionMode: "sequential",
		parameters: ScheduleToolParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			activeCtx = ctx;
			const nowMs = Date.now();
			const localTz = getLocalTimezone();
			const isSingleShotMode = ctx.mode === "print" || ctx.mode === "json";

			const action = params.action as ScheduleAction;
			const deliverAs = params.deliver_as as DeliveryMode | undefined;

			switch (action) {
				case "create": {
					const { schedule, rolledToTomorrow } = manager.create({
						in: params.in,
						at: params.at,
						every: params.every,
						cron: params.cron,
						timezone: params.timezone,
						prompt: params.prompt,
						label: params.label,
						maxRuns: params.max_runs,
						until: params.until,
						jitter: params.jitter,
						deliverAs,
						cancelOnUserInput: params.cancel_on_user_input,
						skipIfBusy: params.skip_if_busy,
					});

					const createdNow = schedule.updatedAt;
					const lines: string[] = [
						`Scheduled ${schedule.id}${schedule.label ? ` "${schedule.label}"` : ""} (${formatTimingBadge(schedule)}).`,
						`Current time: ${formatTimestamp(createdNow, schedule.timezone)}`,
						`Next wakeup: ${formatTimestamp(schedule.effectiveNextRunAt!, schedule.timezone)} (${formatCountdown(schedule.effectiveNextRunAt!, createdNow)})`,
					];
					if (rolledToTomorrow) {
						lines.push("Note: that clock time already passed today, so it was scheduled for tomorrow.");
					}
					if (schedule.maxRuns !== undefined && isRecurringKind(schedule.kind)) {
						lines.push(`Max runs: ${schedule.maxRuns}`);
					}
					if (schedule.untilAt !== undefined) {
						lines.push(`Expires at: ${formatTimestamp(schedule.untilAt, schedule.timezone)}`);
					}
					if (schedule.jitterMs !== undefined) {
						lines.push(`Jitter: up to ${formatDuration(schedule.jitterMs)} per run`);
					}
					if (schedule.deliverAs !== "followUp") {
						lines.push(`Delivery mode: ${schedule.deliverAs}`);
					}
					if (schedule.cancelOnUserInput) {
						lines.push("Condition: auto-cancels if the user sends a new message first.");
					}
					if (schedule.skipIfBusy) {
						lines.push("Condition: skips firing if you are already busy.");
					}
					if (isSingleShotMode) {
						lines.push(
							`Warning: pi is running in ${ctx.mode} (single-shot) mode — idle wakeups cannot fire after the process exits. Use interactive or RPC mode for idle wakeups.`,
						);
					}

					const details: ScheduleToolDetails = {
						action: "create",
						now: createdNow,
						timezone: schedule.timezone,
						schedule,
						rolledToTomorrow: rolledToTomorrow || undefined,
						singleShotModeWarning: isSingleShotMode || undefined,
					};
					return { content: [{ type: "text", text: lines.join("\n") }], details };
				}

				case "list": {
					const items = params.id
						? [manager.resolve(params.id)]
						: manager.list({ includeHistory: params.include_history });
					const lines: string[] = [`Current time: ${formatTimestamp(nowMs, localTz)}`];
					if (items.length === 0) {
						lines.push(
							params.include_history
								? "No schedules recorded on this branch."
								: "No active or paused schedules.",
						);
					} else {
						lines.push(params.id ? "Schedule:" : `Schedules (${items.length}):`);
						for (const s of items) {
							lines.push(formatScheduleSummaryLine(s, nowMs));
						}
					}

					const details: ScheduleToolDetails = {
						action: "list",
						now: nowMs,
						timezone: localTz,
						schedules: items,
					};
					return { content: [{ type: "text", text: lines.join("\n") }], details };
				}

				case "update": {
					if (!params.id) {
						throw new Error("`id` is required for `update`.");
					}
					const { schedule, rolledToTomorrow } = manager.update({
						id: params.id,
						in: params.in,
						at: params.at,
						every: params.every,
						cron: params.cron,
						timezone: params.timezone,
						prompt: params.prompt,
						label: params.label,
						maxRuns: params.max_runs,
						until: params.until,
						jitter: params.jitter,
						deliverAs,
						cancelOnUserInput: params.cancel_on_user_input,
						skipIfBusy: params.skip_if_busy,
					});

					const updatedNow = schedule.updatedAt;
					const lines: string[] = [
						`Updated ${schedule.id}${schedule.label ? ` "${schedule.label}"` : ""} [${schedule.status}] (${formatTimingBadge(schedule)}).`,
						`Current time: ${formatTimestamp(updatedNow, schedule.timezone)}`,
					];
					if (schedule.status === "active" && schedule.effectiveNextRunAt !== null) {
						lines.push(
							`Next wakeup: ${formatTimestamp(schedule.effectiveNextRunAt, schedule.timezone)} (${formatCountdown(schedule.effectiveNextRunAt, updatedNow)})`,
						);
					} else if (schedule.status === "paused") {
						lines.push("Status: paused (call resume to arm).");
					}
					if (rolledToTomorrow) {
						lines.push("Note: that clock time already passed today, so it was scheduled for tomorrow.");
					}

					const details: ScheduleToolDetails = {
						action: "update",
						now: updatedNow,
						timezone: schedule.timezone,
						schedule,
						rolledToTomorrow: rolledToTomorrow || undefined,
					};
					return { content: [{ type: "text", text: lines.join("\n") }], details };
				}

				case "pause": {
					const affected = manager.pause({ id: params.id, all: params.all });
					const ids = affected.map((s) => s.id);
					const text =
						ids.length === 0
							? "No active schedules to pause."
							: `Paused ${ids.length} schedule(s): ${ids.join(", ")}.`;
					return {
						content: [{ type: "text", text }],
						details: { action: "pause", now: nowMs, timezone: localTz, affectedIds: ids, schedules: affected },
					};
				}

				case "resume": {
					const affected = manager.resume({ id: params.id, all: params.all });
					const ids = affected.map((s) => s.id);
					const resumedCount = affected.filter((s) => s.status === "active").length;
					const expiredCount = affected.filter((s) => s.status === "expired").length;
					const header =
						expiredCount > 0 && resumedCount === 0
							? `Expired ${expiredCount} schedule(s) while paused:`
							: expiredCount > 0
								? `Resumed ${resumedCount} schedule(s), expired ${expiredCount}:`
								: `Resumed ${resumedCount} schedule(s):`;
					const lines =
						ids.length === 0
							? ["No paused schedules to resume."]
							: [header, ...affected.map((s) => formatScheduleSummaryLine(s, nowMs))];
					return {
						content: [{ type: "text", text: lines.join("\n") }],
						details: { action: "resume", now: nowMs, timezone: localTz, affectedIds: ids, schedules: affected },
					};
				}

				case "cancel": {
					const affected = manager.cancel({ id: params.id, all: params.all });
					const ids = affected.map((s) => s.id);
					const text =
						ids.length === 0
							? "No active or paused schedules to cancel."
							: `Cancelled ${ids.length} schedule(s): ${ids.join(", ")}.`;
					return {
						content: [{ type: "text", text }],
						details: { action: "cancel", now: nowMs, timezone: localTz, affectedIds: ids, schedules: affected },
					};
				}

				default:
					throw new Error(`Unknown schedule action "${String(params.action)}".`);
			}
		},

		renderCall: renderScheduleCall,
		renderResult: renderScheduleResult,
	});

	// Register the human-facing `/schedules` slash command with subcommands and interactive TUI panel.
	pi.registerCommand("schedules", {
		description: "Inspect and manage scheduled wakeups (list, cancel, pause, resume, trigger)",
		getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
			const trimmed = prefix.trimStart();
			const parts = trimmed.split(/\s+/);
			const subcommands = ["list", "cancel", "pause", "resume", "trigger"];

			if (parts.length <= 1) {
				const matches = subcommands
					.filter((cmd) => cmd.startsWith(trimmed))
					.map((cmd) => ({ value: cmd, label: cmd }));
				return matches.length > 0 ? matches : null;
			}

			const sub = parts[0]!;
			const argPrefix = parts.slice(1).join(" ");
			const candidates: AutocompleteItem[] = [];
			if (sub === "list" || sub === "ls") {
				candidates.push({ value: `${sub} all`, label: "all", description: "Include completed/cancelled history" });
			} else {
				if (sub === "cancel" || sub === "pause" || sub === "resume") {
					candidates.push({ value: `${sub} all`, label: "all", description: `Apply ${sub} to all schedules` });
				}
				for (const s of manager.list()) {
					const desc = s.label ? `${s.label} · ${formatTimingBadge(s)}` : formatTimingBadge(s);
					candidates.push({ value: `${sub} ${s.id}`, label: s.id, description: desc });
				}
			}

			const filtered = candidates.filter((c) => c.label.startsWith(argPrefix));
			return filtered.length > 0 ? filtered : null;
		},

		async handler(args, ctx) {
			activeCtx = ctx;
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const sub = tokens[0]?.toLowerCase();
			const targetArg = tokens.slice(1).join(" ") || undefined;

			try {
				if (!sub) {
					if (ctx.mode === "tui") {
						await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
							return new SchedulesPanel(tui, theme, keybindings, manager, {
								onPauseToggle: (id) => {
									const item = manager.resolve(id);
									if (item.status === "active") manager.pause({ id });
									else if (item.status === "paused") manager.resume({ id });
									else throw new Error(`Cannot pause/resume ${item.id} (status: ${item.status}).`);
								},
								onCancel: (id) => {
									manager.cancel({ id }, "Cancelled by user via /schedules.");
								},
								onTrigger: (id) => {
									manager.triggerNow(id);
								},
								onClose: () => done(),
							});
						});
						return;
					}

					// Non-TUI fallback: emit concise summary notification.
					const items = manager.list();
					const nowMs = Date.now();
					const msg =
						items.length === 0
							? "No active or paused schedules."
							: items
									.map((s) => `${s.id}${s.label ? ` (${s.label})` : ""}: ${formatTimingBadge(s)} · ${formatScheduleWhen(s, nowMs)}`)
									.join("\n");
					ctx.ui.notify(msg, "info");
					return;
				}

				if (sub === "list" || sub === "ls") {
					const items = manager.list({ includeHistory: targetArg === "--all" || targetArg === "all" });
					const nowMs = Date.now();
					const msg =
						items.length === 0
							? "No schedules."
							: items.map((s) => formatScheduleSummaryLine(s, nowMs)).join("\n");
					ctx.ui.notify(msg, "info");
					return;
				}

				if (sub === "cancel" || sub === "rm" || sub === "delete") {
					if (!targetArg) {
						ctx.ui.notify("Usage: /schedules cancel <id|all>", "warning");
						return;
					}
					const affected = manager.cancel(
						targetArg === "all" ? { all: true } : { id: targetArg },
						"Cancelled by user via /schedules.",
					);
					ctx.ui.notify(
						affected.length === 0
							? "No active or paused schedules to cancel."
							: `Cancelled: ${affected.map((s) => s.id).join(", ")}`,
						"info",
					);
					return;
				}

				if (sub === "pause") {
					if (!targetArg) {
						ctx.ui.notify("Usage: /schedules pause <id|all>", "warning");
						return;
					}
					const affected = manager.pause(
						targetArg === "all" ? { all: true } : { id: targetArg },
						"Paused by user via /schedules.",
					);
					ctx.ui.notify(
						affected.length === 0
							? "No active schedules to pause."
							: `Paused: ${affected.map((s) => s.id).join(", ")}`,
						"info",
					);
					return;
				}

				if (sub === "resume") {
					if (!targetArg) {
						ctx.ui.notify("Usage: /schedules resume <id|all>", "warning");
						return;
					}
					const affected = manager.resume(targetArg === "all" ? { all: true } : { id: targetArg });
					const resumed = affected.filter((s) => s.status === "active").map((s) => s.id);
					const expired = affected.filter((s) => s.status === "expired").map((s) => s.id);
					const parts: string[] = [];
					if (resumed.length > 0) parts.push(`Resumed: ${resumed.join(", ")}`);
					if (expired.length > 0) parts.push(`Expired: ${expired.join(", ")}`);
					ctx.ui.notify(parts.length === 0 ? "No paused schedules to resume." : parts.join(" · "), "info");
					return;
				}

				if (sub === "trigger" || sub === "fire" || sub === "now") {
					if (!targetArg) {
						ctx.ui.notify("Usage: /schedules trigger <id>", "warning");
						return;
					}
					const fired = manager.triggerNow(targetArg);
					ctx.ui.notify(`Triggered schedule ${fired.id}.`, "info");
					return;
				}

				ctx.ui.notify(
					`Unknown /schedules subcommand "${sub}". Usage: /schedules [list|cancel|pause|resume|trigger]`,
					"warning",
				);
			} catch (err) {
				ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
			}
		},
	});
}
