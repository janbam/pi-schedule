/**
 * Deterministic unit tests for `ScheduleManager` lifecycle, timer chunking,
 * recurring limits, busy handling, user-input cancellation, and session restore.
 */

import { describe, expect, test } from "bun:test";
import {
	MAX_HISTORY_RECORDS,
	MAX_TIMER_STEP_MS,
	ScheduleManager,
	type TimerHandle,
	type WakeupDispatch,
} from "../src/scheduler.ts";
import type { ScheduleSnapshot } from "../src/types.ts";

/** Virtual clock + timer harness for deterministic millisecond-exact schedule testing. */
function createHarness(initialNowMs = Date.parse("2026-12-19T10:00:00Z")) {
	let currentNow = initialNowMs;
	let nextTimerId = 1;
	let idle = true;
	let randValue = 0.5;

	const scheduledTimers = new Map<number, { dueAt: number; fn: () => void }>();
	const fired: WakeupDispatch[] = [];
	const snapshots: ScheduleSnapshot[] = [];

	const manager = new ScheduleManager({
		now: () => currentNow,
		random: () => randValue,
		isAgentIdle: () => idle,
		setTimer: (fn, ms) => {
			const id = nextTimerId++;
			scheduledTimers.set(id, { dueAt: currentNow + Math.max(0, ms), fn });
			return id as unknown as TimerHandle;
		},
		clearTimer: (handle) => {
			scheduledTimers.delete(handle as unknown as number);
		},
		onPersist: (snapshot) => {
			snapshots.push(structuredClone(snapshot));
		},
		onFire: (dispatch) => {
			fired.push(dispatch);
		},
	});

	/** Advance virtual time by `deltaMs`, firing any due timers in chronological order. */
	const advance = (deltaMs: number): void => {
		const target = currentNow + deltaMs;
		while (true) {
			let earliestId: number | null = null;
			let earliestDue = Infinity;
			for (const [id, entry] of scheduledTimers) {
				if (entry.dueAt <= target && entry.dueAt < earliestDue) {
					earliestDue = entry.dueAt;
					earliestId = id;
				}
			}
			if (earliestId === null) break;
			const entry = scheduledTimers.get(earliestId)!;
			scheduledTimers.delete(earliestId);
			currentNow = entry.dueAt;
			entry.fn();
		}
		currentNow = target;
	};

	return {
		manager,
		fired,
		snapshots,
		scheduledTimers,
		advance,
		setNow: (ms: number) => {
			currentNow = ms;
		},
		setIdle: (val: boolean) => {
			idle = val;
		},
		setRandom: (val: number) => {
			randValue = val;
		},
		now: () => currentNow,
	};
}

describe("ScheduleManager one-shot & recurring lifecycles", () => {
	test("fires a relative one-shot schedule and marks it completed", () => {
		const h = createHarness();
		const { schedule } = h.manager.create({
			in: "30s",
			label: "build-check",
			prompt: "Inspect build status",
			timezone: "UTC",
		});

		expect(schedule.id).toBe("s1");
		expect(schedule.status).toBe("active");
		expect(h.fired.length).toBe(0);

		h.advance(29_999);
		expect(h.fired.length).toBe(0);

		h.advance(1);
		expect(h.fired.length).toBe(1);
		expect(h.fired[0]!.details.scheduleId).toBe("s1");
		expect(h.fired[0]!.details.completedAfterRun).toBe(true);
		expect(h.fired[0]!.content).toContain('s1 "build-check"');
		expect(h.fired[0]!.content).toContain("Inspect build status");
		expect(h.manager.list().length).toBe(0);
		expect(h.manager.list({ includeHistory: true })[0]!.status).toBe("completed");
	});

	test("chunks long timers past MAX_TIMER_STEP_MS (and beyond 32-bit overflow) safely", () => {
		const h = createHarness();
		// 30 days (> 24.85-day Node 32-bit setTimeout limit)
		const thirtyDaysMs = 30 * 86_400_000;
		h.manager.create({ in: "30d", prompt: "Monthly audit", timezone: "UTC" });

		// Initial timer step must be capped at MAX_TIMER_STEP_MS
		const firstTimer = Array.from(h.scheduledTimers.values())[0]!;
		expect(firstTimer.dueAt - h.now()).toBe(MAX_TIMER_STEP_MS);

		// Jump system clock forward by 30d - 1s, then step through the final chunk
		h.setNow(h.now() + thirtyDaysMs - 1_000);
		h.advance(500);
		expect(h.fired.length).toBe(0);

		h.advance(500);
		expect(h.fired.length).toBe(1);
		expect(h.fired[0]!.details.prompt).toBe("Monthly audit");
	});

	test("fires recurring interval schedules up to max_runs then completes", () => {
		const h = createHarness();
		h.manager.create({
			every: "10s",
			maxRuns: 3,
			prompt: "Poll endpoint",
			timezone: "UTC",
		});

		h.advance(35_000);
		expect(h.fired.length).toBe(3);
		expect(h.fired.map((f) => f.details.runNumber)).toEqual([1, 2, 3]);
		expect(h.fired[2]!.details.completedAfterRun).toBe(true);
		expect(h.manager.list().length).toBe(0);
		expect(h.manager.list({ includeHistory: true })[0]!.status).toBe("completed");
	});

	test("expires recurring schedules cleanly at the `until` cutoff", () => {
		const h = createHarness();
		h.manager.create({
			every: "10s",
			until: "25s",
			prompt: "Check health",
			timezone: "UTC",
		});

		// Fires at t=10s and t=20s; t=30s exceeds until (25s) so schedule expires after run 2.
		h.advance(40_000);
		expect(h.fired.length).toBe(2);
		expect(h.fired[1]!.details.completedAfterRun).toBe(true);
		expect(h.manager.list({ includeHistory: true })[0]!.status).toBe("expired");
	});

	test("applies optional jitter deterministically", () => {
		const h = createHarness();
		h.setRandom(0.5);
		const { schedule } = h.manager.create({
			in: "10s",
			jitter: "4s",
			prompt: "Jittered check",
			timezone: "UTC",
		});

		// 10s + floor(0.5 * 4000) = 12s; intentional jitter must not report false delayMs
		expect(schedule.effectiveNextRunAt).toBe(schedule.nextRunAt! + 2_000);
		h.advance(11_999);
		expect(h.fired.length).toBe(0);
		h.advance(1);
		expect(h.fired.length).toBe(1);
		expect(h.fired[0]!.details.delayMs).toBe(0);
	});

	test("clears inherited maxRuns=1 when updating a one-shot schedule to recurring", () => {
		const h = createHarness();
		h.manager.create({ in: "10s", label: "convert", prompt: "Tick", timezone: "UTC" });
		const { schedule } = h.manager.update({ id: "convert", every: "5s" });
		expect(schedule.kind).toBe("every");
		expect(schedule.maxRuns).toBeUndefined();

		h.advance(16_000);
		expect(h.fired.length).toBe(3);
	});

	test("resolve() returns an isolated clone and manual trigger on paused recurring sets nextRunAt=null", () => {
		const h = createHarness();
		h.manager.create({ every: "10s", label: "paused-rec", prompt: "Ping", timezone: "UTC" });
		const snapshotBefore = h.manager.resolve("s1");
		h.manager.pause({ id: "s1" });
		expect(snapshotBefore.status).toBe("active");

		h.manager.triggerNow("s1");
		expect(h.fired.length).toBe(1);
		expect(h.fired[0]!.details.nextRunAt).toBeNull();
		expect(h.fired[0]!.content).not.toContain("next:");
	});

	test("readOnly restore loads schedules without arming timers or firing missed one-shots", () => {
		const h1 = createHarness();
		h1.manager.create({ in: "1m", prompt: "Old reminder", timezone: "UTC" });
		const snap = h1.manager.getSnapshot();

		const h2 = createHarness(h1.now() + 5 * 60_000);
		h2.manager.restoreFromSnapshot(snap, "startup", undefined, { readOnly: true });
		expect(h2.manager.list().length).toBe(1);
		h2.advance(60_000);
		expect(h2.fired.length).toBe(0);
	});
});

describe("ScheduleManager busy handling, user input, update, pause/resume, cancel", () => {
	test("respects skip_if_busy and coalesces duplicate recurring ticks within one busy run", () => {
		const h = createHarness();
		h.manager.create({
			every: "5s",
			skipIfBusy: true,
			label: "skipper",
			prompt: "Skipped poll",
			timezone: "UTC",
		});
		h.manager.create({
			every: "5s",
			skipIfBusy: false,
			label: "coalescer",
			prompt: "Coalesced poll",
			timezone: "UTC",
		});

		h.setIdle(false);
		h.advance(16_000); // ticks at 5s, 10s, 15s while busy

		// skipper skips all 3; coalescer queues once and coalesces the next 2
		const skipperFires = h.fired.filter((f) => f.details.label === "skipper");
		const coalescerFires = h.fired.filter((f) => f.details.label === "coalescer");
		expect(skipperFires.length).toBe(0);
		expect(coalescerFires.length).toBe(1);

		// Once agent settles idle, both resume firing normally
		h.setIdle(true);
		h.manager.handleAgentSettled();
		h.advance(5_000); // tick at 20s

		expect(h.fired.filter((f) => f.details.label === "skipper").length).toBe(1);
		expect(h.fired.filter((f) => f.details.label === "coalescer").length).toBe(2);
	});

	test("auto-cancels only schedules with cancel_on_user_input when user sends a prompt", () => {
		const h = createHarness();
		h.manager.create({ in: "1m", label: "ephemeral", cancelOnUserInput: true, prompt: "Check in", timezone: "UTC" });
		h.manager.create({ in: "1m", label: "persistent", cancelOnUserInput: false, prompt: "Still fire", timezone: "UTC" });

		const cancelled = h.manager.handleUserInput();
		expect(cancelled.map((s) => s.label)).toEqual(["ephemeral"]);

		h.advance(60_000);
		expect(h.fired.length).toBe(1);
		expect(h.fired[0]!.details.label).toBe("persistent");
	});

	test("supports update/reschedule by ID or unique label, plus pause/resume/cancel", () => {
		const h = createHarness();
		h.manager.create({ in: "10s", label: "deploy", prompt: "Original prompt", timezone: "UTC" });

		// Update by label: snooze to 30s and edit prompt
		const { schedule: updated } = h.manager.update({
			id: "deploy",
			in: "30s",
			prompt: "Updated prompt",
		});
		expect(updated.id).toBe("s1");
		expect(updated.prompt).toBe("Updated prompt");

		// Pause before firing, advance past 30s -> must NOT fire while paused
		h.manager.pause({ id: "s1" });
		h.advance(35_000);
		expect(h.fired.length).toBe(0);

		// Resume past-due one-shot -> fires on next tick
		h.manager.resume({ id: "s1" });
		h.advance(1);
		expect(h.fired.length).toBe(1);
		expect(h.fired[0]!.details.prompt).toBe("Updated prompt");
		expect(h.fired[0]!.details.delayMs).toBe(5_000);
	});

	test("nextTurn delivery mode sets triggerTurn=false", () => {
		const h = createHarness();
		h.manager.create({
			in: "5s",
			deliverAs: "nextTurn",
			prompt: "Mention release notes next time",
			timezone: "UTC",
		});

		h.advance(5_000);
		expect(h.fired.length).toBe(1);
		expect(h.fired[0]!.deliverAs).toBe("nextTurn");
		expect(h.fired[0]!.triggerTurn).toBe(false);
	});

	test("validates conflicting timing fields and invalid inputs loudly", () => {
		const h = createHarness();
		expect(() => h.manager.create({ prompt: "Missing timing" })).toThrow(/exactly one timing/i);
		expect(() => h.manager.create({ in: "5s", at: "14:30", prompt: "Conflict" })).toThrow(/only one timing/i);
		expect(() => h.manager.create({ in: "5s", prompt: "   " })).toThrow(/prompt.*required/i);
		expect(() => h.manager.create({ in: "5s", maxRuns: 3, prompt: "Bad maxRuns" })).toThrow(/recurring/i);
		expect(() => h.manager.create({ every: "200ms", prompt: "Too fast" })).toThrow(/at least 1s/i);
	});
});

describe("ScheduleManager session restore (reload, resume, fork, tree)", () => {
	test("pauses inherited active schedules automatically on session fork", () => {
		const h1 = createHarness();
		h1.manager.create({ in: "5m", label: "parent-job", prompt: "Do work", timezone: "UTC" });
		const snap = h1.manager.getSnapshot();

		const h2 = createHarness(h1.now());
		const res = h2.manager.restoreFromSnapshot(snap, "fork");
		expect(res.pausedOnFork).toBe(1);
		expect(h2.manager.list()[0]!.status).toBe("paused");

		h2.advance(10 * 60_000);
		expect(h2.fired.length).toBe(0);
	});

	test("fires missed one-shot once on resume and advances missed recurring without bursts", () => {
		const h1 = createHarness();
		h1.manager.create({ in: "1m", label: "oneshot", prompt: "Missed reminder", timezone: "UTC" });
		h1.manager.create({ every: "1m", label: "recurring", prompt: "Periodic check", timezone: "UTC" });
		const snap = h1.manager.getSnapshot();

		// Resume 10 minutes later
		const h2 = createHarness(h1.now() + 10 * 60_000);
		const res = h2.manager.restoreFromSnapshot(snap, "resume");
		expect(res.missedOneShots).toBe(1);
		expect(res.skippedRecurring).toBe(1);

		// Immediate tick fires only the missed one-shot (with 9m delay), NOT 10 recurring bursts
		h2.advance(1);
		expect(h2.fired.length).toBe(1);
		expect(h2.fired[0]!.details.label).toBe("oneshot");
		expect(h2.fired[0]!.details.delayMs).toBe(9 * 60_000);

		// Next minute fires the recurring schedule cleanly
		h2.advance(60_000);
		expect(h2.fired.length).toBe(2);
		expect(h2.fired[1]!.details.label).toBe("recurring");
	});

	test("detects CLI --fork via sessionId mismatch even when restore reason is startup", () => {
		const h1 = createHarness();
		h1.manager.restoreFromSnapshot(null, "startup", "session-parent");
		h1.manager.create({ in: "5m", label: "parent-only", prompt: "Do work", timezone: "UTC" });
		const snap = h1.manager.getSnapshot();
		expect(snap.sessionId).toBe("session-parent");

		const h2 = createHarness(h1.now());
		const res = h2.manager.restoreFromSnapshot(snap, "startup", "session-child");
		expect(res.pausedOnFork).toBe(1);
		expect(h2.manager.list()[0]!.status).toBe("paused");
	});

	test("prunes terminal history beyond MAX_HISTORY_RECORDS while retaining all active/paused schedules", () => {
		const h = createHarness();
		h.manager.create({ in: "1h", label: "still-active", prompt: "Keep me", timezone: "UTC" });

		for (let i = 0; i < MAX_HISTORY_RECORDS + 15; i++) {
			const { schedule } = h.manager.create({ in: "10s", prompt: `Job ${i}`, timezone: "UTC" });
			h.advance(10);
			h.manager.cancel({ id: schedule.id });
		}

		const all = h.manager.list({ includeHistory: true });
		const terminal = all.filter((s) => s.status !== "active" && s.status !== "paused");
		expect(terminal.length).toBe(MAX_HISTORY_RECORDS);
		expect(all.some((s) => s.label === "still-active" && s.status === "active")).toBe(true);
	});
});
