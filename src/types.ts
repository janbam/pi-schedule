/**
 * Shared data structures and constants for `pi-schedule`.
 *
 * Kept dependency-free so every module (parsers, scheduler engine, UI renderers,
 * and extension wiring) shares one strict set of contracts.
 */

/** Custom session entry type used to persist branch-scoped schedule snapshots. */
export const SCHEDULE_STATE_ENTRY_TYPE = "pi-schedule:state";

/** Custom message type used when injecting scheduled wakeup prompts into the session. */
export const SCHEDULE_WAKEUP_MESSAGE_TYPE = "pi-schedule:wakeup";

/** Footer status key registered with `ctx.ui.setStatus`. */
export const SCHEDULE_STATUS_KEY = "pi-schedule";

/** How a schedule calculates its next run time. */
export type ScheduleKind = "in" | "at" | "every" | "cron";

/** Lifecycle state of a schedule entry. */
export type ScheduleStatus = "active" | "paused" | "completed" | "cancelled" | "expired";

/** Delivery strategy matching pi's native `sendMessage` options. */
export type DeliveryMode = "followUp" | "steer" | "nextTurn";

/** All supported actions of the `schedule` tool. */
export type ScheduleAction = "create" | "list" | "update" | "pause" | "resume" | "cancel";

/**
 * Durable record representing one scheduled wakeup.
 *
 * All timestamps are UTC epoch milliseconds. `timezone` records the IANA zone
 * used for wall-clock interpretation (`at`, `cron`, `until`) and human display.
 */
export interface ScheduleRecord {
	/** Short session-unique identifier such as `s1`, `s2`. */
	id: string;
	/** Optional user/agent-supplied label shown in wakeups and the status bar. */
	label?: string;
	/** Scheduling mode that produced this entry. */
	kind: ScheduleKind;
	/** Original timing expression passed by the caller (e.g. `"5m"`, `"14:30"`, `"0 9 * * 1-5"`). */
	spec: string;
	/** Prompt text delivered back to the agent when the schedule fires. */
	prompt: string;
	/** IANA timezone used for wall-clock parsing, cron evaluation, and display. */
	timezone: string;
	/** Interval length in milliseconds when `kind === "every"`. */
	intervalMs?: number;
	/** Optional random jitter upper bound in milliseconds applied per firing. */
	jitterMs?: number;
	/** Current lifecycle state. */
	status: ScheduleStatus;
	/** Delivery mode passed to `pi.sendMessage` when this schedule fires. */
	deliverAs: DeliveryMode;
	/** Auto-cancel when the user sends an interactive or RPC prompt before firing. */
	cancelOnUserInput: boolean;
	/** Skip a firing instead of queuing when the agent is already busy. */
	skipIfBusy: boolean;
	/** Maximum number of firings allowed (`1` for one-shot schedules, optional for recurring). */
	maxRuns?: number;
	/** Optional expiration cutoff (UTC epoch ms); firings after this mark the schedule expired. */
	untilAt?: number;
	/** Number of times this schedule has actually delivered a wakeup. */
	runCount: number;
	/** Number of firings skipped (due to `skipIfBusy`, busy coalescing, or offline downtime). */
	skippedCount: number;
	/** UTC epoch ms when this schedule was created. */
	createdAt: number;
	/** UTC epoch ms when this schedule was last modified. */
	updatedAt: number;
	/** Nominal UTC epoch ms of the next scheduled firing (`null` in terminal states; preserved while paused). */
	nextRunAt: number | null;
	/** Effective UTC epoch ms including any per-run jitter (`null` in terminal states; preserved while paused). */
	effectiveNextRunAt: number | null;
	/** UTC epoch ms of the most recent delivered firing. */
	lastRunAt?: number;
	/** Optional human-readable reason for cancellation, pause, or completion. */
	statusReason?: string;
}

/**
 * Branch-scoped state snapshot persisted via `pi.appendEntry`.
 *
 * Stored as full snapshots so replaying `ctx.sessionManager.getBranch()` only
 * needs the latest entry to restore exact branch state.
 */
export interface ScheduleSnapshot {
	/** Schema version for forward-safe deserialization. */
	version: 1;
	/** Session ID that authored this snapshot (used to detect forked/cloned sessions even across CLI `--fork`). */
	sessionId?: string;
	/** Next sequential numeric ID to allocate (`s<nextId>`). */
	nextId: number;
	/** All schedules on this branch (active, paused, and bounded recent history). */
	schedules: ScheduleRecord[];
}

/**
 * Structured metadata attached to every `pi-schedule:wakeup` custom message.
 */
export interface WakeupMessageDetails {
	scheduleId: string;
	label?: string;
	kind: ScheduleKind;
	spec: string;
	prompt: string;
	timezone: string;
	deliverAs: DeliveryMode;
	runNumber: number;
	maxRuns?: number;
	scheduledFor: number;
	firedAt: number;
	delayMs: number;
	nextRunAt: number | null;
	completedAfterRun: boolean;
	manualTrigger?: boolean;
}

/**
 * Structured details returned by the `schedule` tool for TUI rendering and programmatic inspection.
 */
export interface ScheduleToolDetails {
	action: ScheduleAction;
	now: number;
	timezone: string;
	schedule?: ScheduleRecord;
	schedules?: ScheduleRecord[];
	affectedIds?: string[];
	rolledToTomorrow?: boolean;
	singleShotModeWarning?: boolean;
	error?: string;
}
