/**
 * Unit tests for TUI renderers, footer status formatting, and `SchedulesPanel`
 * keyboard interactions in `src/ui.ts`.
 */

import { describe, expect, test } from "bun:test";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { ScheduleManager } from "../src/scheduler.ts";
import type { ScheduleToolDetails, WakeupMessageDetails } from "../src/types.ts";
import {
	formatFooterStatus,
	renderScheduleCall,
	renderScheduleResult,
	renderWakeupMessage,
	SchedulesPanel,
} from "../src/ui.ts";

/** Minimal passthrough Theme mock for deterministic renderer assertions. */
const mockTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	underline: (text: string) => text,
	strikethrough: (text: string) => text,
} as unknown as Theme;

/** Minimal ToolRenderContext mock. */
const mockRenderCtx = {
	lastComponent: undefined,
	isError: false,
	keyHint: (_id: string, desc: string) => `Ctrl+O ${desc}`,
	keyText: () => "Ctrl+O",
};

describe("pi-schedule TUI renderers", () => {
	test("formatFooterStatus reports empty, single active, multi active, and paused-only states", () => {
		const now = Date.parse("2026-12-19T10:00:00Z");
		const manager = new ScheduleManager({ now: () => now });

		expect(formatFooterStatus(manager, now)).toBeUndefined();

		manager.create({ in: "5m", label: "ci-poll", prompt: "Check CI", timezone: "UTC" });
		expect(formatFooterStatus(manager, now)).toBe("⏰ s1 ci-poll in 5m");

		manager.create({ in: "2m", prompt: "Sooner check", timezone: "UTC" });
		expect(formatFooterStatus(manager, now)).toBe("⏰ 2 schedules · next: s2 in 2m");

		manager.pause({ all: true });
		expect(formatFooterStatus(manager, now)).toBe("⏰ 2 paused");
		manager.dispose();
	});

	test("renderScheduleCall and renderScheduleResult render compact and expanded views", () => {
		const now = Date.parse("2026-12-19T10:00:00Z");
		const manager = new ScheduleManager({ now: () => now });
		const { schedule } = manager.create({
			in: "5m",
			label: "deploy",
			prompt: "Verify rollout",
			timezone: "UTC",
		});

		const callComp = renderScheduleCall(
			{ action: "create", in: "5m", label: "deploy", prompt: "Verify rollout" },
			mockTheme,
			mockRenderCtx,
		);
		expect(callComp.render(120).join("\n")).toContain("schedule create in 5m [deploy]");

		const details: ScheduleToolDetails = {
			action: "create",
			now,
			timezone: "UTC",
			schedule,
		};
		const compact = renderScheduleResult(
			{ content: [{ type: "text", text: "Scheduled" }], details },
			{ expanded: false, isPartial: false },
			mockTheme,
			mockRenderCtx,
		);
		expect(compact.render(120).join("\n")).toContain("Scheduled s1 (deploy)");

		const expanded = renderScheduleResult(
			{ content: [{ type: "text", text: "Scheduled" }], details },
			{ expanded: true, isPartial: false },
			mockTheme,
			mockRenderCtx,
		);
		expect(expanded.render(120).join("\n")).toContain("prompt: Verify rollout");

		// Thrown tool errors (isError=true, details=undefined) must route through theme.fg("error", ...)
		let errorColorUsed = false;
		const errorSpyTheme = {
			...mockTheme,
			fg: (color: string, text: string) => {
				if (color === "error") errorColorUsed = true;
				return text;
			},
		} as unknown as Theme;
		const errComp = renderScheduleResult(
			{ content: [{ type: "text", text: "Schedule not found" }], details: undefined },
			{ expanded: false, isPartial: false },
			errorSpyTheme,
			{ ...mockRenderCtx, isError: true },
		);
		expect(errorColorUsed).toBe(true);
		expect(errComp.render(120).join("\n")).toContain("Schedule not found");

		// Paused schedule in list/update result must display "paused", not a live countdown
		manager.pause({ id: "s1" });
		const pausedComp = renderScheduleResult(
			{
				content: [{ type: "text", text: "Updated" }],
				details: { action: "update", now, timezone: "UTC", schedule: manager.resolve("s1") },
			},
			{ expanded: false, isPartial: false },
			mockTheme,
			mockRenderCtx,
		);
		expect(pausedComp.render(120).join("\n")).toContain("· paused ");
		manager.dispose();
	});

	test("renderWakeupMessage renders header, prompt body, and expanded metadata", () => {
		const details: WakeupMessageDetails = {
			scheduleId: "s1",
			label: "health",
			kind: "every",
			spec: "5m",
			prompt: "Check health endpoint",
			timezone: "UTC",
			deliverAs: "followUp",
			runNumber: 2,
			maxRuns: 5,
			scheduledFor: Date.parse("2026-12-19T10:05:00Z"),
			firedAt: Date.parse("2026-12-19T10:05:00Z"),
			delayMs: 0,
			nextRunAt: Date.parse("2026-12-19T10:10:00Z"),
			completedAfterRun: false,
		};

		const comp = renderWakeupMessage(
			{
				role: "custom",
				customType: "pi-schedule:wakeup",
				content: "Check health endpoint",
				display: true,
				details,
				timestamp: details.firedAt,
			},
			{
				expanded: true,
				outputPad: 1,
				keyHint: (_id, desc) => desc,
				keyText: () => "",
			},
			mockTheme,
		);

		const rendered = comp!.render(120).join("\n");
		expect(rendered).toContain('⏰ Scheduled wakeup · s1 "health"');
		expect(rendered).toContain("run 2/5");
		expect(rendered).toContain("Check health endpoint");
		expect(rendered).toContain("spec: every 5m");
	});

	test("SchedulesPanel handles navigation, pause/resume, cancel, history toggle, and close", () => {
		const manager = new ScheduleManager();
		manager.create({ in: "10m", label: "first", prompt: "First job", timezone: "UTC" });
		manager.create({ in: "20m", label: "second", prompt: "Second job", timezone: "UTC" });

		let renders = 0;
		let closed = false;
		const tui = { requestRender: () => renders++ } as unknown as TUI;
		const keybindings = { matches: () => false } as unknown as KeybindingsManager;

		const panel = new SchedulesPanel(tui, mockTheme, keybindings, manager, {
			onPauseToggle: (id) => {
				const s = manager.resolve(id);
				if (s.status === "active") manager.pause({ id });
				else if (s.status === "paused") manager.resume({ id });
				else throw new Error(`Cannot pause/resume ${s.id} (status: ${s.status}).`);
			},
			onCancel: (id) => manager.cancel({ id }),
			onTrigger: (id) => manager.triggerNow(id),
			onClose: () => {
				closed = true;
			},
		});

		const initial = panel.render(100).join("\n");
		expect(initial).toContain("s1 (first)");
		expect(initial).toContain("s2 (second)");

		// Pause s1 (cursor sticks to s1 even though it re-sorted below active s2)
		panel.handleInput("p");
		expect(manager.resolve("s1").status).toBe("paused");

		// Press p again to verify cursor stayed on s1 -> resumes s1, then pause again
		panel.handleInput("p");
		expect(manager.resolve("s1").status).toBe("active");
		panel.handleInput("p");
		expect(manager.resolve("s1").status).toBe("paused");

		// Move up to active s2 and cancel it, then toggle history and close
		panel.handleInput("k");
		panel.handleInput("d");
		expect(manager.resolve("s2").status).toBe("cancelled");

		panel.handleInput("h");
		expect(panel.render(100).join("\n")).toContain("s2 (second)");

		// Pressing p on a cancelled historical row reports error instead of claiming "Resumed"
		panel.handleInput("j");
		panel.handleInput("p");
		expect(panel.render(100).join("\n")).toContain("Cannot pause/resume s2");

		// dispose() is safe to call externally (e.g. pi teardown) and idempotent with close
		panel.dispose();
		panel.handleInput("q");
		expect(closed).toBe(true);
		expect(renders).toBeGreaterThan(0);
		manager.dispose();
	});
});
