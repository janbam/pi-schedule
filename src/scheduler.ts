/**
 * Core schedule state machine and timer engine for `pi-schedule`.
 *
 * Pure and runtime-agnostic: clock, timers, idle detection, persistence, and wakeup
 * delivery are injected so every lifecycle transition can be tested deterministically
 * without waiting on real wall-clock timers.
 */

import { nextCronTimestamp, parseCron } from "./cron.ts";
import {
	formatCountdown,
	formatDuration,
	formatTimestamp,
	parseAbsoluteTime,
	parseDuration,
	parseUntilTime,
	resolveTimezone,
} from "./time.ts";
import type {
	DeliveryMode,
	ScheduleKind,
	ScheduleRecord,
	ScheduleSnapshot,
	WakeupMessageDetails,
} from "./types.ts";

/** Minimum allowed one-shot relative delay (100ms). */
export const MIN_ONESHOT_MS = 100;

/** Minimum allowed recurring interval (1s) to prevent runaway tight loops. */
export const MIN_INTERVAL_MS = 1_000;

/**
 * Maximum single `setTimeout` sleep step (60s).
 *
 * Chunking timers avoids Node/Bun's 32-bit signed int overflow (~24.8 days) and lets
 * schedules recover promptly after system suspend/sleep or NTP clock adjustments.
 */
export const MAX_TIMER_STEP_MS = 60_000;

/** Reload grace window: a recurring tick missed during a brief `/reload` still fires once. */
const RELOAD_GRACE_MS = 5_000;

/** Maximum number of terminal (completed/cancelled/expired) schedules retained in persisted snapshots. */
export const MAX_HISTORY_RECORDS = 50;

/** Opaque timer handle returned by `setTimer` and accepted by `clearTimer`. */
export type TimerHandle = ReturnType<typeof setTimeout>;

/** Restore lifecycle reason matching pi's `session_start` / `session_tree` events. */
export type RestoreReason = "startup" | "reload" | "new" | "resume" | "fork" | "tree";

/** Payload emitted to the host extension when a schedule fires. */
export interface WakeupDispatch {
	schedule: ScheduleRecord;
	content: string;
	details: WakeupMessageDetails;
	deliverAs: DeliveryMode;
	triggerTurn: boolean;
}

/** Input parameters for creating a new schedule. */
export interface CreateScheduleInput {
	in?: string;
	at?: string;
	every?: string;
	cron?: string;
	timezone?: string;
	prompt?: string;
	label?: string;
	maxRuns?: number;
	until?: string;
	jitter?: string;
	deliverAs?: DeliveryMode;
	cancelOnUserInput?: boolean;
	skipIfBusy?: boolean;
}

/** Input parameters for updating an existing schedule. */
export interface UpdateScheduleInput {
	id: string;
	in?: string;
	at?: string;
	every?: string;
	cron?: string;
	timezone?: string;
	prompt?: string;
	label?: string;
	maxRuns?: number;
	until?: string;
	jitter?: string;
	deliverAs?: DeliveryMode;
	cancelOnUserInput?: boolean;
	skipIfBusy?: boolean;
}

/** Injectable runtime hooks for `ScheduleManager`. */
export interface ScheduleManagerOptions {
	now?: () => number;
	random?: () => number;
	setTimer?: (fn: () => void, ms: number) => TimerHandle;
	clearTimer?: (handle: TimerHandle) => void;
	isAgentIdle?: () => boolean;
	onPersist?: (snapshot: ScheduleSnapshot) => void;
	onFire?: (dispatch: WakeupDispatch) => void;
	onStateChange?: () => void;
}

/** Default `setTimer` wrapper that unrefs handles so lingering timers cannot wedge process exit. */
function defaultSetTimer(fn: () => void, ms: number): TimerHandle {
	const handle = setTimeout(fn, ms);
	handle.unref?.();
	return handle;
}

/** Deep-clone a `ScheduleRecord` so callers cannot accidentally mutate internal state. */
function cloneRecord(record: ScheduleRecord): ScheduleRecord {
	return { ...record };
}

/** Return true when a schedule kind repeats after firing. */
export function isRecurringKind(kind: ScheduleKind): boolean {
	return kind === "every" || kind === "cron";
}

/** Format the self-wakeup message delivered to the LLM when a schedule triggers. */
export function formatWakeupContent(details: WakeupMessageDetails): string {
	const namePart = details.label ? `${details.scheduleId} "${details.label}"` : details.scheduleId;

	let runPart: string;
	if (!isRecurringKind(details.kind)) {
		runPart = "one-shot";
	} else if (details.maxRuns !== undefined) {
		runPart = `run ${details.runNumber}/${details.maxRuns}`;
	} else {
		runPart = `run #${details.runNumber}`;
	}

	const headerSegments: string[] = [
		`Scheduled wakeup: ${namePart}`,
		runPart,
		formatTimestamp(details.firedAt, details.timezone),
	];

	if (details.manualTrigger) {
		headerSegments.push("triggered manually");
	} else if (details.delayMs >= 5_000) {
		headerSegments.push(`delayed by ${formatDuration(details.delayMs)}`);
	}

	if (details.completedAfterRun) {
		headerSegments.push("completed (no further runs)");
	} else if (details.nextRunAt !== null) {
		headerSegments.push(
			`next: ${formatTimestamp(details.nextRunAt, details.timezone, { compact: true })} (${formatCountdown(details.nextRunAt, details.firedAt)})`,
		);
	}

	return `[${headerSegments.join(" | ")}]\n\n${details.prompt}`;
}

/**
 * Manages all schedules for one active pi session lifecycle.
 *
 * Maintains in-memory records and chunked timers, emits full branch-scoped snapshots
 * on every durable mutation, and handles busy-agent coalescing, user-input cancellation,
 * and clean shutdown.
 */
export class ScheduleManager {
	private readonly now: () => number;
	private readonly random: () => number;
	private readonly setTimer: (fn: () => void, ms: number) => TimerHandle;
	private readonly clearTimer: (handle: TimerHandle) => void;
	private readonly isAgentIdle: () => boolean;
	private readonly onPersist: (snapshot: ScheduleSnapshot) => void;
	private readonly onFire: (dispatch: WakeupDispatch) => void;
	private readonly onStateChange: () => void;

	private nextId = 1;
	private sessionId: string | undefined;
	private schedules = new Map<string, ScheduleRecord>();
	private timers = new Map<string, TimerHandle>();
	/** Recurring schedule IDs that already queued a wakeup during the current busy run. */
	private queuedDuringBusyRun = new Set<string>();
	private disposed = false;

	constructor(options: ScheduleManagerOptions = {}) {
		this.now = options.now ?? (() => Date.now());
		this.random = options.random ?? (() => Math.random());
		this.setTimer = options.setTimer ?? defaultSetTimer;
		this.clearTimer = options.clearTimer ?? ((h) => clearTimeout(h));
		this.isAgentIdle = options.isAgentIdle ?? (() => true);
		this.onPersist = options.onPersist ?? (() => {});
		this.onFire = options.onFire ?? (() => {});
		this.onStateChange = options.onStateChange ?? (() => {});
	}

	/** Return a serializable branch snapshot (history pruning runs before persistence in `persistAndNotify`). */
	getSnapshot(): ScheduleSnapshot {
		return {
			version: 1,
			sessionId: this.sessionId,
			nextId: this.nextId,
			schedules: Array.from(this.schedules.values(), cloneRecord),
		};
	}

	/** Return schedules sorted with active first (soonest first), then paused, then historical. */
	list(options?: { includeHistory?: boolean }): ScheduleRecord[] {
		const includeHistory = options?.includeHistory ?? false;
		const items = Array.from(this.schedules.values()).filter(
			(s) => includeHistory || s.status === "active" || s.status === "paused",
		);

		const statusOrder: Record<ScheduleRecord["status"], number> = {
			active: 0,
			paused: 1,
			completed: 2,
			expired: 3,
			cancelled: 4,
		};

		items.sort((a, b) => {
			const orderDiff = statusOrder[a.status] - statusOrder[b.status];
			if (orderDiff !== 0) return orderDiff;
			if (a.effectiveNextRunAt !== null && b.effectiveNextRunAt !== null) {
				return a.effectiveNextRunAt - b.effectiveNextRunAt;
			}
			return b.updatedAt - a.updatedAt;
		});

		return items.map(cloneRecord);
	}

	/** Return the soonest active schedule, or `undefined` when none are armed. */
	getNextActive(): ScheduleRecord | undefined {
		let soonest: ScheduleRecord | undefined;
		for (const s of this.schedules.values()) {
			if (s.status !== "active" || s.effectiveNextRunAt === null) continue;
			if (!soonest || s.effectiveNextRunAt < soonest.effectiveNextRunAt!) {
				soonest = s;
			}
		}
		return soonest ? cloneRecord(soonest) : undefined;
	}

	/** Count active and paused schedules for compact status bar rendering. */
	getCounts(): { active: number; paused: number; total: number } {
		let active = 0;
		let paused = 0;
		for (const s of this.schedules.values()) {
			if (s.status === "active") active++;
			else if (s.status === "paused") paused++;
		}
		return { active, paused, total: this.schedules.size };
	}

	/**
	 * Resolve a schedule by exact ID (case-insensitive) or unique label, returning a safe clone.
	 *
	 * Prefers active/paused schedules when matching by label so reused labels target
	 * the live schedule rather than an old completed one.
	 */
	resolve(idOrLabel: string): ScheduleRecord {
		return cloneRecord(this.resolveRecord(idOrLabel));
	}

	/** Internal lookup returning the live mutable `ScheduleRecord` reference. */
	private resolveRecord(idOrLabel: string): ScheduleRecord {
		const query = idOrLabel.trim();
		if (!query) {
			throw new Error("Schedule ID or label cannot be empty.");
		}

		// 1. Exact or case-insensitive ID match.
		const direct = this.schedules.get(query) ?? this.schedules.get(query.toLowerCase());
		if (direct) return direct;

		// 2. Match by label among live (active/paused) schedules first.
		const liveLabelMatches = Array.from(this.schedules.values()).filter(
			(s) => (s.status === "active" || s.status === "paused") && s.label === query,
		);
		if (liveLabelMatches.length === 1) return liveLabelMatches[0]!;
		if (liveLabelMatches.length > 1) {
			const ids = liveLabelMatches.map((s) => s.id).join(", ");
			throw new Error(`Label "${query}" matches multiple active/paused schedules (${ids}). Specify the schedule ID instead.`);
		}

		// 3. Fallback to historical schedules by label.
		const anyLabelMatches = Array.from(this.schedules.values()).filter((s) => s.label === query);
		if (anyLabelMatches.length === 1) return anyLabelMatches[0]!;
		if (anyLabelMatches.length > 1) {
			const ids = anyLabelMatches.map((s) => s.id).join(", ");
			throw new Error(`Label "${query}" matches multiple schedules (${ids}). Specify the schedule ID instead.`);
		}

		throw new Error(`Schedule "${query}" not found. Call schedule({ action: "list" }) to see active schedules.`);
	}

	/** Create and arm a new one-shot or recurring schedule. */
	create(input: CreateScheduleInput): { schedule: ScheduleRecord; rolledToTomorrow: boolean } {
		const nowMs = this.now();
		const prompt = input.prompt?.trim();
		if (!prompt) {
			throw new Error("`prompt` is required when creating a schedule.");
		}

		// Parse and validate timing specification (exactly one of in/at/every/cron).
		const timezone = resolveTimezone(input.timezone);
		const timing = this.parseTimingSpec(input, nowMs, timezone);

		// Validate recurring-only and optional constraints before mutating state.
		if (!isRecurringKind(timing.kind) && input.maxRuns !== undefined && input.maxRuns !== 1) {
			throw new Error("`max_runs` only applies to recurring schedules (`every` or `cron`).");
		}
		if (input.maxRuns !== undefined && (!Number.isInteger(input.maxRuns) || input.maxRuns < 1)) {
			throw new Error("`max_runs` must be a positive integer.");
		}

		const jitterMs = input.jitter !== undefined ? parseDuration(input.jitter) : undefined;
		const untilAt = input.until !== undefined ? parseUntilTime(input.until, nowMs, timezone) : undefined;
		if (untilAt !== undefined && untilAt < timing.nextRunAt) {
			throw new Error(
				`\`until\` (${formatTimestamp(untilAt, timezone, { compact: true })}) is before the first scheduled run (${formatTimestamp(timing.nextRunAt, timezone, { compact: true })}).`,
			);
		}

		const effectiveNextRunAt = this.applyJitter(timing.nextRunAt, jitterMs);
		const id = `s${this.nextId++}`;
		const label = input.label?.trim() || undefined;

		const record: ScheduleRecord = {
			id,
			label,
			kind: timing.kind,
			spec: timing.spec,
			prompt,
			timezone,
			intervalMs: timing.intervalMs,
			jitterMs,
			status: "active",
			deliverAs: input.deliverAs ?? "followUp",
			cancelOnUserInput: input.cancelOnUserInput ?? false,
			skipIfBusy: input.skipIfBusy ?? false,
			maxRuns: isRecurringKind(timing.kind) ? input.maxRuns : 1,
			untilAt,
			runCount: 0,
			skippedCount: 0,
			createdAt: nowMs,
			updatedAt: nowMs,
			nextRunAt: timing.nextRunAt,
			effectiveNextRunAt,
		};

		this.schedules.set(id, record);
		this.armSchedule(record);
		this.persistAndNotify();

		return { schedule: cloneRecord(record), rolledToTomorrow: timing.rolledToTomorrow };
	}

	/** Update or reschedule an existing active or paused schedule in place. */
	update(input: UpdateScheduleInput): { schedule: ScheduleRecord; rolledToTomorrow: boolean } {
		const nowMs = this.now();
		const existing = this.resolveRecord(input.id);

		if (existing.status !== "active" && existing.status !== "paused") {
			throw new Error(
				`Cannot update schedule ${existing.id} because its status is "${existing.status}". Create a new schedule instead.`,
			);
		}

		const hasTimingUpdate =
			input.in !== undefined || input.at !== undefined || input.every !== undefined || input.cron !== undefined;
		const timezone = input.timezone !== undefined ? resolveTimezone(input.timezone) : existing.timezone;

		let kind = existing.kind;
		let spec = existing.spec;
		let intervalMs = existing.intervalMs;
		let nextRunAt = existing.nextRunAt;
		let rolledToTomorrow = false;

		// Recompute schedule timing when the caller supplies a new timing expression or changes timezone for wall-clock specs.
		if (hasTimingUpdate) {
			const timing = this.parseTimingSpec(input, nowMs, timezone);
			kind = timing.kind;
			spec = timing.spec;
			intervalMs = timing.intervalMs;
			nextRunAt = timing.nextRunAt;
			rolledToTomorrow = timing.rolledToTomorrow;
		} else if (input.timezone !== undefined && (kind === "cron" || kind === "at")) {
			if (kind === "cron") {
				nextRunAt = nextCronTimestamp(parseCron(spec), nowMs, timezone);
			} else {
				const parsed = parseAbsoluteTime(spec, nowMs, timezone);
				nextRunAt = parsed.epochMs;
				rolledToTomorrow = parsed.rolledToTomorrow;
			}
		}

		const prompt = input.prompt !== undefined ? input.prompt.trim() : existing.prompt;
		if (!prompt) {
			throw new Error("`prompt` cannot be empty.");
		}

		const jitterMs = input.jitter !== undefined ? parseDuration(input.jitter) : existing.jitterMs;
		const untilAt = input.until !== undefined ? parseUntilTime(input.until, nowMs, timezone) : existing.untilAt;

		// Transition `maxRuns` cleanly across one-shot <-> recurring conversions:
		// converting a one-shot (`maxRuns = 1`) into a recurring schedule clears the inherited `1`
		// unless the caller explicitly sets `maxRuns`.
		let maxRuns = existing.maxRuns;
		if (input.maxRuns !== undefined) {
			if (!isRecurringKind(kind) && input.maxRuns !== 1) {
				throw new Error("`max_runs` only applies to recurring schedules (`every` or `cron`).");
			}
			if (!Number.isInteger(input.maxRuns) || input.maxRuns < 1) {
				throw new Error("`max_runs` must be a positive integer.");
			}
			if (isRecurringKind(kind) && input.maxRuns <= existing.runCount) {
				throw new Error(
					`\`max_runs\` (${input.maxRuns}) must be greater than runs already completed (${existing.runCount}).`,
				);
			}
			maxRuns = input.maxRuns;
		} else if (!isRecurringKind(kind)) {
			maxRuns = 1;
		} else if (!isRecurringKind(existing.kind)) {
			maxRuns = undefined;
		}

		if (untilAt !== undefined && nextRunAt !== null && untilAt < nextRunAt) {
			throw new Error(
				`\`until\` (${formatTimestamp(untilAt, timezone, { compact: true })}) is before the next scheduled run (${formatTimestamp(nextRunAt, timezone, { compact: true })}).`,
			);
		}

		const effectiveNextRunAt = nextRunAt !== null ? this.applyJitter(nextRunAt, jitterMs) : null;

		// Commit validated updates atomically onto the record.
		existing.kind = kind;
		existing.spec = spec;
		existing.intervalMs = intervalMs;
		existing.timezone = timezone;
		existing.prompt = prompt;
		if (input.label !== undefined) {
			existing.label = input.label.trim() || undefined;
		}
		existing.jitterMs = jitterMs;
		existing.untilAt = untilAt;
		existing.maxRuns = maxRuns;
		if (input.deliverAs !== undefined) existing.deliverAs = input.deliverAs;
		if (input.cancelOnUserInput !== undefined) existing.cancelOnUserInput = input.cancelOnUserInput;
		if (input.skipIfBusy !== undefined) existing.skipIfBusy = input.skipIfBusy;
		existing.nextRunAt = nextRunAt;
		existing.effectiveNextRunAt = effectiveNextRunAt;
		existing.updatedAt = nowMs;

		if (existing.status === "active") {
			this.armSchedule(existing);
		}
		this.persistAndNotify();

		return { schedule: cloneRecord(existing), rolledToTomorrow };
	}

	/** Pause one active schedule or all active schedules without deleting them. */
	pause(target: { id?: string; all?: boolean }, reason?: string): ScheduleRecord[] {
		const nowMs = this.now();
		const targets = this.selectTargets(target, (s) => s.status === "active", "active");

		for (const s of targets) {
			this.disarmSchedule(s.id);
			s.status = "paused";
			s.statusReason = reason;
			s.updatedAt = nowMs;
		}

		if (targets.length > 0) {
			this.persistAndNotify();
		}
		return targets.map(cloneRecord);
	}

	/** Resume one paused schedule or all paused schedules. */
	resume(target: { id?: string; all?: boolean }): ScheduleRecord[] {
		const nowMs = this.now();
		const targets = this.selectTargets(target, (s) => s.status === "paused", "paused");

		for (const s of targets) {
			s.statusReason = undefined;
			s.updatedAt = nowMs;

			// If `untilAt` already elapsed while paused, expire cleanly instead of firing.
			if (s.untilAt !== undefined && nowMs >= s.untilAt) {
				s.status = "expired";
				s.nextRunAt = null;
				s.effectiveNextRunAt = null;
				s.statusReason = "Expired while paused.";
				continue;
			}

			if (isRecurringKind(s.kind)) {
				// Advance recurring schedules past downtime rather than burst-firing missed ticks.
				if (s.nextRunAt === null || s.nextRunAt <= nowMs) {
					const next = this.computeNextRecurringRun(s, nowMs);
					if (s.untilAt !== undefined && next > s.untilAt) {
						s.status = "expired";
						s.nextRunAt = null;
						s.effectiveNextRunAt = null;
						s.statusReason = "Next occurrence exceeds `until` cutoff.";
						continue;
					}
					s.nextRunAt = next;
				}
				s.effectiveNextRunAt = this.applyJitter(s.nextRunAt, s.jitterMs);
			} else {
				// One-shot schedule: preserve nominal target time; past-due timers fire immediately because
				// `armSchedule()` clamps step delay to >= 0 while preserving honest `delayMs`.
				if (s.nextRunAt === null) {
					s.nextRunAt = nowMs;
				}
				s.effectiveNextRunAt = this.applyJitter(s.nextRunAt, s.jitterMs);
			}

			s.status = "active";
			this.armSchedule(s);
		}

		if (targets.length > 0) {
			this.persistAndNotify();
		}
		return targets.map(cloneRecord);
	}

	/** Cancel one active/paused schedule or all active/paused schedules. */
	cancel(target: { id?: string; all?: boolean }, reason?: string): ScheduleRecord[] {
		const nowMs = this.now();
		const targets = this.selectTargets(
			target,
			(s) => s.status === "active" || s.status === "paused",
			"active or paused",
		);

		for (const s of targets) {
			this.disarmSchedule(s.id);
			this.queuedDuringBusyRun.delete(s.id);
			s.status = "cancelled";
			s.nextRunAt = null;
			s.effectiveNextRunAt = null;
			s.statusReason = reason;
			s.updatedAt = nowMs;
		}

		if (targets.length > 0) {
			this.persistAndNotify();
		}
		return targets.map(cloneRecord);
	}

	/** Immediately fire an active or paused schedule (used by human `/schedules trigger`). */
	triggerNow(idOrLabel: string): ScheduleRecord {
		const schedule = this.resolveRecord(idOrLabel);
		if (schedule.status !== "active" && schedule.status !== "paused") {
			throw new Error(`Cannot trigger schedule ${schedule.id} because its status is "${schedule.status}".`);
		}
		this.executeFire(schedule, { manual: true });
		return cloneRecord(schedule);
	}

	/**
	 * Auto-cancel any active schedules configured with `cancelOnUserInput: true`.
	 *
	 * Called when the human submits an interactive or RPC prompt.
	 */
	handleUserInput(): ScheduleRecord[] {
		const nowMs = this.now();
		const cancelled: ScheduleRecord[] = [];

		for (const s of this.schedules.values()) {
			if (s.status === "active" && s.cancelOnUserInput) {
				this.disarmSchedule(s.id);
				this.queuedDuringBusyRun.delete(s.id);
				s.status = "cancelled";
				s.nextRunAt = null;
				s.effectiveNextRunAt = null;
				s.statusReason = "Cancelled automatically on user input.";
				s.updatedAt = nowMs;
				cancelled.push(cloneRecord(s));
			}
		}

		if (cancelled.length > 0) {
			this.persistAndNotify();
		}
		return cancelled;
	}

	/** Clear per-busy-run coalescing markers once the agent settles back to idle. */
	handleAgentSettled(): void {
		this.queuedDuringBusyRun.clear();
	}

	/**
	 * Restore branch state from a persisted snapshot on `session_start` or `session_tree`.
	 *
	 * Handles every lifecycle transition safely:
	 * - `new`: resets to empty.
	 * - `fork`: pauses inherited active schedules so forked sessions do not duplicate parent timers.
	 * - `reload` / `resume` / `startup` / `tree`: re-arms future schedules, fires missed one-shots once,
	 *   and advances missed recurring schedules without burst-firing.
	 */
	restoreFromSnapshot(
		snapshot: ScheduleSnapshot | null,
		reason: RestoreReason,
		currentSessionId?: string,
		options?: { readOnly?: boolean },
	): { pausedOnFork: number; missedOneShots: number; skippedRecurring: number } {
		this.disarmAll();
		this.queuedDuringBusyRun.clear();
		this.schedules.clear();
		this.nextId = 1;
		this.sessionId = currentSessionId;
		this.disposed = false;

		if (!snapshot || reason === "new") {
			this.onStateChange();
			return { pausedOnFork: 0, missedOneShots: 0, skippedRecurring: 0 };
		}

		this.nextId = Math.max(1, snapshot.nextId || 1);
		for (const raw of snapshot.schedules ?? []) {
			this.schedules.set(raw.id, cloneRecord(raw));
		}

		// In single-shot (`print`/`json`) modes, load state for inspection without arming timers
		// or firing missed wakeups that could hijack stdout mid-run.
		if (options?.readOnly) {
			this.onStateChange();
			return { pausedOnFork: 0, missedOneShots: 0, skippedRecurring: 0 };
		}

		const nowMs = this.now();
		// Detect forked/cloned sessions both from explicit runtime `fork` reason and from CLI `--fork`
		// where a new session ID inherits an older session's persisted snapshot.
		const isDerivedSession =
			reason === "fork" ||
			(snapshot.sessionId !== undefined &&
				currentSessionId !== undefined &&
				snapshot.sessionId !== currentSessionId);

		let mutated = false;
		let pausedOnFork = 0;
		let missedOneShots = 0;
		let skippedRecurring = 0;

		for (const s of this.schedules.values()) {
			if (s.status !== "active") continue;

			// Forks pause inherited active schedules so an experimental branch doesn't silently run parent timers.
			if (isDerivedSession) {
				s.status = "paused";
				s.statusReason = "Paused automatically on session fork.";
				s.updatedAt = nowMs;
				pausedOnFork++;
				mutated = true;
				continue;
			}

			// Expire schedules whose cutoff already elapsed while offline.
			if (s.untilAt !== undefined && nowMs >= s.untilAt) {
				s.status = "expired";
				s.nextRunAt = null;
				s.effectiveNextRunAt = null;
				s.statusReason = "Expired while session was inactive.";
				s.updatedAt = nowMs;
				mutated = true;
				continue;
			}

			const dueAt = s.effectiveNextRunAt ?? s.nextRunAt;
			if (dueAt !== null && dueAt > nowMs) {
				this.armSchedule(s);
				continue;
			}

			// Past-due active schedule encountered on restore.
			if (!isRecurringKind(s.kind)) {
				// One-shot missed while offline/reloading: fire once on next tick with honest delay metadata.
				missedOneShots++;
				this.armImmediate(s);
			} else if (reason === "reload" && dueAt !== null && nowMs - dueAt <= RELOAD_GRACE_MS) {
				// Recurring tick due during the brief `/reload` window: fire it seamlessly.
				this.armImmediate(s);
			} else {
				// Recurring tick missed during longer downtime: advance cleanly without catch-up bursts.
				const next = this.computeNextRecurringRun(s, nowMs);
				if (s.untilAt !== undefined && next > s.untilAt) {
					s.status = "expired";
					s.nextRunAt = null;
					s.effectiveNextRunAt = null;
					s.statusReason = "Expired while session was inactive.";
				} else {
					s.skippedCount++;
					s.nextRunAt = next;
					s.effectiveNextRunAt = this.applyJitter(next, s.jitterMs);
					this.armSchedule(s);
				}
				s.updatedAt = nowMs;
				skippedRecurring++;
				mutated = true;
			}
		}

		if (mutated) {
			this.onPersist(this.getSnapshot());
		}
		this.onStateChange();
		return { pausedOnFork, missedOneShots, skippedRecurring };
	}

	/** Tear down all active timers on `session_shutdown`. */
	dispose(): void {
		this.disposed = true;
		this.disarmAll();
		this.queuedDuringBusyRun.clear();
	}

	/** Parse mutually exclusive timing inputs (`in`, `at`, `every`, `cron`) into concrete schedule parameters. */
	private parseTimingSpec(
		input: Pick<CreateScheduleInput, "in" | "at" | "every" | "cron">,
		nowMs: number,
		timezone: string,
	): { kind: ScheduleKind; spec: string; nextRunAt: number; intervalMs?: number; rolledToTomorrow: boolean } {
		const provided: Array<{ kind: ScheduleKind; raw: string }> = [];
		if (input.in !== undefined) provided.push({ kind: "in", raw: input.in });
		if (input.at !== undefined) provided.push({ kind: "at", raw: input.at });
		if (input.every !== undefined) provided.push({ kind: "every", raw: input.every });
		if (input.cron !== undefined) provided.push({ kind: "cron", raw: input.cron });

		if (provided.length === 0) {
			throw new Error("Specify exactly one timing option: `in`, `at`, `every`, or `cron`.");
		}
		if (provided.length > 1) {
			const names = provided.map((p) => `\`${p.kind}\``).join(" and ");
			throw new Error(`Specify only one timing option, not both ${names}.`);
		}

		const chosen = provided[0]!;
		const spec = chosen.raw.trim();

		switch (chosen.kind) {
			case "in": {
				const delayMs = parseDuration(spec);
				if (delayMs < MIN_ONESHOT_MS) {
					throw new Error(`Relative delay must be at least ${MIN_ONESHOT_MS}ms (got "${spec}").`);
				}
				return { kind: "in", spec, nextRunAt: nowMs + delayMs, rolledToTomorrow: false };
			}

			case "at": {
				const parsed = parseAbsoluteTime(spec, nowMs, timezone);
				return { kind: "at", spec, nextRunAt: parsed.epochMs, rolledToTomorrow: parsed.rolledToTomorrow };
			}

			case "every": {
				const intervalMs = parseDuration(spec);
				if (intervalMs < MIN_INTERVAL_MS) {
					throw new Error(
						`Recurring interval must be at least ${formatDuration(MIN_INTERVAL_MS)} (got "${spec}").`,
					);
				}
				return {
					kind: "every",
					spec,
					intervalMs,
					nextRunAt: nowMs + intervalMs,
					rolledToTomorrow: false,
				};
			}

			case "cron": {
				const parsed = parseCron(spec);
				const nextRunAt = nextCronTimestamp(parsed, nowMs, timezone);
				return { kind: "cron", spec: parsed.raw, nextRunAt, rolledToTomorrow: false };
			}
		}
	}

	/** Select one schedule by ID/label or all matching schedules when `all: true`. */
	private selectTargets(
		target: { id?: string; all?: boolean },
		predicate: (s: ScheduleRecord) => boolean,
		stateLabel: string,
	): ScheduleRecord[] {
		if (target.all) {
			return Array.from(this.schedules.values()).filter(predicate);
		}
		if (!target.id) {
			throw new Error(`Specify \`id\` (or \`all: true\`) to target ${stateLabel} schedule(s).`);
		}
		const resolved = this.resolveRecord(target.id);
		if (!predicate(resolved)) {
			throw new Error(`Schedule ${resolved.id} is "${resolved.status}", not ${stateLabel}.`);
		}
		return [resolved];
	}

	/** Add optional `[0, jitterMs]` random spread to a nominal fire timestamp. */
	private applyJitter(nominalMs: number, jitterMs?: number): number {
		if (!jitterMs || jitterMs <= 0) return nominalMs;
		return nominalMs + Math.floor(this.random() * jitterMs);
	}

	/** Compute the next nominal firing timestamp strictly after `afterMs` for a recurring schedule. */
	private computeNextRecurringRun(schedule: ScheduleRecord, afterMs: number): number {
		if (schedule.kind === "every") {
			const interval = schedule.intervalMs ?? parseDuration(schedule.spec);
			// Step from previous nominal run to avoid drift, snapping past `afterMs` to prevent burst catch-up.
			const anchor = schedule.nextRunAt ?? afterMs;
			let next = anchor + interval;
			if (next <= afterMs) {
				const missedSteps = Math.floor((afterMs - next) / interval) + 1;
				next += missedSteps * interval;
			}
			return next;
		}

		const parsed = parseCron(schedule.spec);
		return nextCronTimestamp(parsed, afterMs, schedule.timezone);
	}

	/** Arm (or re-arm) a chunked timer for an active schedule. */
	private armSchedule(schedule: ScheduleRecord): void {
		this.disarmSchedule(schedule.id);
		if (this.disposed || schedule.status !== "active" || schedule.effectiveNextRunAt === null) {
			return;
		}

		const remaining = schedule.effectiveNextRunAt - this.now();
		const stepMs = Math.max(0, Math.min(remaining, MAX_TIMER_STEP_MS));

		const handle = this.setTimer(() => {
			this.timers.delete(schedule.id);
			if (this.disposed) return;

			const current = this.schedules.get(schedule.id);
			if (!current || current.status !== "active" || current.effectiveNextRunAt === null) {
				return;
			}

			// If we only woke up for an intermediate sleep chunk (or early clock drift), re-arm until due.
			if (this.now() < current.effectiveNextRunAt) {
				this.armSchedule(current);
				return;
			}

			this.executeFire(current, { manual: false });
		}, stepMs);

		this.timers.set(schedule.id, handle);
	}

	/** Schedule an immediate next-tick firing (used on restore for missed one-shot or reload-grace ticks). */
	private armImmediate(schedule: ScheduleRecord): void {
		this.disarmSchedule(schedule.id);
		if (this.disposed || schedule.status !== "active") return;

		const handle = this.setTimer(() => {
			this.timers.delete(schedule.id);
			if (this.disposed) return;

			const current = this.schedules.get(schedule.id);
			if (!current || current.status !== "active") return;
			this.executeFire(current, { manual: false });
		}, 0);

		this.timers.set(schedule.id, handle);
	}

	/** Cancel any pending timer handle for `id`. */
	private disarmSchedule(id: string): void {
		const handle = this.timers.get(id);
		if (handle !== undefined) {
			this.clearTimer(handle);
			this.timers.delete(id);
		}
	}

	/** Cancel every active timer handle. */
	private disarmAll(): void {
		for (const handle of this.timers.values()) {
			this.clearTimer(handle);
		}
		this.timers.clear();
	}

	/**
	 * Process a scheduled or manual firing: enforce `until`, `skipIfBusy`, and busy-run
	 * coalescing, update schedule state, persist, re-arm next occurrence, and dispatch wakeup.
	 */
	private executeFire(schedule: ScheduleRecord, options: { manual: boolean }): void {
		const nowMs = this.now();
		const recurring = isRecurringKind(schedule.kind);

		// Automatic firings honor expiration cutoffs based on the nominal scheduled time,
		// avoiding false expiration when the JS event loop wakes up a few milliseconds late.
		if (
			!options.manual &&
			schedule.untilAt !== undefined &&
			schedule.nextRunAt !== null &&
			schedule.nextRunAt > schedule.untilAt
		) {
			this.disarmSchedule(schedule.id);
			schedule.status = "expired";
			schedule.nextRunAt = null;
			schedule.effectiveNextRunAt = null;
			schedule.statusReason = "Reached `until` expiration time.";
			schedule.updatedAt = nowMs;
			this.persistAndNotify();
			return;
		}

		// When the agent is busy, honor `skipIfBusy` and prevent duplicate ticks of the same
		// recurring schedule from piling up inside one long busy turn.
		const busy = !this.isAgentIdle();
		if (!options.manual && busy && schedule.deliverAs !== "nextTurn") {
			const shouldSkip = schedule.skipIfBusy || (recurring && this.queuedDuringBusyRun.has(schedule.id));
			if (shouldSkip) {
				schedule.skippedCount++;
				schedule.updatedAt = nowMs;
				if (recurring) {
					this.advanceOrFinishRecurring(schedule, nowMs);
				} else {
					schedule.status = "completed";
					schedule.nextRunAt = null;
					schedule.effectiveNextRunAt = null;
					schedule.statusReason = "Skipped because agent was busy (`skip_if_busy`).";
				}
				this.persistAndNotify();
				return;
			}
			if (recurring) {
				this.queuedDuringBusyRun.add(schedule.id);
			}
		}

		// Measure delay against `effectiveNextRunAt` so intentional jitter is not reported as late delivery.
		const scheduledFor = schedule.nextRunAt ?? nowMs;
		const expectedAt = schedule.effectiveNextRunAt ?? scheduledFor;
		const delayMs = options.manual ? 0 : Math.max(0, nowMs - expectedAt);

		schedule.runCount++;
		schedule.lastRunAt = nowMs;
		schedule.updatedAt = nowMs;

		// Advance or complete state BEFORE invoking `onFire`, so if the woken-up agent immediately
		// inspects `schedule({ action: "list" })`, it sees accurate run counts and next fire times.
		let completedAfterRun = false;
		if (!recurring) {
			this.disarmSchedule(schedule.id);
			schedule.status = "completed";
			schedule.nextRunAt = null;
			schedule.effectiveNextRunAt = null;
			completedAfterRun = true;
		} else if (schedule.maxRuns !== undefined && schedule.runCount >= schedule.maxRuns) {
			this.disarmSchedule(schedule.id);
			schedule.status = "completed";
			schedule.nextRunAt = null;
			schedule.effectiveNextRunAt = null;
			schedule.statusReason = `Completed ${schedule.maxRuns} scheduled run(s).`;
			completedAfterRun = true;
		} else if (schedule.status === "active") {
			// Manual trigger of an active recurring schedule preserves its upcoming slot if still in the future.
			if (!options.manual || schedule.nextRunAt === null || schedule.nextRunAt <= nowMs) {
				completedAfterRun = this.advanceOrFinishRecurring(schedule, nowMs);
			}
		}

		const details: WakeupMessageDetails = {
			scheduleId: schedule.id,
			label: schedule.label,
			kind: schedule.kind,
			spec: schedule.spec,
			prompt: schedule.prompt,
			timezone: schedule.timezone,
			deliverAs: schedule.deliverAs,
			runNumber: schedule.runCount,
			maxRuns: schedule.maxRuns,
			scheduledFor,
			firedAt: nowMs,
			delayMs,
			nextRunAt: schedule.status === "active" ? schedule.nextRunAt : null,
			completedAfterRun,
			manualTrigger: options.manual || undefined,
		};

		const content = formatWakeupContent(details);
		this.persistAndNotify();

		this.onFire({
			schedule: cloneRecord(schedule),
			content,
			details,
			deliverAs: schedule.deliverAs,
			triggerTurn: schedule.deliverAs !== "nextTurn",
		});
	}

	/**
	 * Advance a recurring schedule to its next future occurrence or expire it if past `untilAt`.
	 * Returns `true` when the schedule transitioned to a terminal state.
	 */
	private advanceOrFinishRecurring(schedule: ScheduleRecord, nowMs: number): boolean {
		const nextNominal = this.computeNextRecurringRun(schedule, nowMs);
		if (schedule.untilAt !== undefined && nextNominal > schedule.untilAt) {
			this.disarmSchedule(schedule.id);
			schedule.status = "expired";
			schedule.nextRunAt = null;
			schedule.effectiveNextRunAt = null;
			schedule.statusReason = "Reached `until` expiration time.";
			return true;
		}

		schedule.nextRunAt = nextNominal;
		schedule.effectiveNextRunAt = this.applyJitter(nextNominal, schedule.jitterMs);
		this.armSchedule(schedule);
		return false;
	}

	/** Prune oldest terminal records beyond `MAX_HISTORY_RECORDS` so snapshots stay O(1) bounded. */
	private pruneHistory(): void {
		const terminal: ScheduleRecord[] = [];
		for (const s of this.schedules.values()) {
			if (s.status !== "active" && s.status !== "paused") {
				terminal.push(s);
			}
		}
		if (terminal.length <= MAX_HISTORY_RECORDS) return;

		terminal.sort((a, b) => a.updatedAt - b.updatedAt);
		const excess = terminal.length - MAX_HISTORY_RECORDS;
		for (let i = 0; i < excess; i++) {
			this.schedules.delete(terminal[i]!.id);
		}
	}

	/** Prune bounded history, persist the current snapshot, and trigger UI refresh hooks. */
	private persistAndNotify(): void {
		this.pruneHistory();
		this.onPersist(this.getSnapshot());
		this.onStateChange();
	}
}
