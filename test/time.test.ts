/**
 * Unit tests for duration parsing, absolute timestamp parsing, timezone/DST handling,
 * and human-readable formatting in `src/time.ts`.
 */

import { describe, expect, test } from "bun:test";
import {
	formatCountdown,
	formatDuration,
	formatTimestamp,
	parseAbsoluteTime,
	parseDuration,
	parseUntilTime,
	resolveTimezone,
	zonedPartsToEpochMs,
} from "../src/time.ts";

describe("parseDuration", () => {
	test("parses compact, spaced, compound, and decimal durations", () => {
		expect(parseDuration("500ms")).toBe(500);
		expect(parseDuration("30s")).toBe(30_000);
		expect(parseDuration("5m")).toBe(300_000);
		expect(parseDuration("1h30m")).toBe(5_400_000);
		expect(parseDuration("1h 30m 15s")).toBe(5_415_000);
		expect(parseDuration("2d 4h")).toBe(187_200_000);
		expect(parseDuration("1w")).toBe(604_800_000);
		expect(parseDuration("1.5h")).toBe(5_400_000);
		expect(parseDuration("+15m")).toBe(900_000);
	});

	test("rejects bare unitless numbers, prose phrases, empty strings, zero, and unknown units", () => {
		expect(() => parseDuration("")).toThrow(/empty/i);
		expect(() => parseDuration("30")).toThrow(/missing a unit/i);
		expect(() => parseDuration("0s")).toThrow(/greater than zero/i);
		expect(() => parseDuration("5 minutes and 30 seconds")).toThrow(/Invalid duration/i);
		expect(() => parseDuration("5m and 30s")).toThrow(/Invalid duration/i);
		expect(() => parseDuration("5 lightyears")).toThrow(/Invalid duration/i);
		expect(() => parseDuration("5ly")).toThrow(/Unknown duration unit/i);
		expect(() => parseDuration("soon")).toThrow(/Invalid duration/i);
	});
});

describe("parseAbsoluteTime", () => {
	// 2026-12-19 10:00:00 CET (+01:00) = 2026-12-19T09:00:00Z (Saturday)
	const nowMs = Date.parse("2026-12-19T09:00:00Z");
	const tz = "Europe/Berlin";

	test("parses ISO-8601 timestamps with explicit offsets and Z", () => {
		const z = parseAbsoluteTime("2026-12-19T13:30:00Z", nowMs, tz);
		expect(z.epochMs).toBe(Date.parse("2026-12-19T13:30:00Z"));
		expect(z.rolledToTomorrow).toBe(false);

		const offset = parseAbsoluteTime("2026-12-19T14:30:00+01:00", nowMs, tz);
		expect(offset.epochMs).toBe(Date.parse("2026-12-19T13:30:00Z"));

		const compactOffset = parseAbsoluteTime("2026-12-19 14:30+0100", nowMs, tz);
		expect(compactOffset.epochMs).toBe(Date.parse("2026-12-19T13:30:00Z"));

		const spaceBeforeOffset = parseAbsoluteTime("2026-12-19T14:30 +01:00", nowMs, tz);
		expect(spaceBeforeOffset.epochMs).toBe(Date.parse("2026-12-19T13:30:00Z"));

		const lowercaseT = parseAbsoluteTime("2026-12-19t13:30:00 Z", nowMs, tz);
		expect(lowercaseT.epochMs).toBe(Date.parse("2026-12-19T13:30:00Z"));

		expect(() => parseAbsoluteTime("2026-12-19T14:30+25:00", nowMs, tz)).toThrow(/Invalid timezone offset/i);
	});

	test("parses local date + time in the target timezone", () => {
		const res = parseAbsoluteTime("2026-12-19 14:30", nowMs, tz);
		expect(res.epochMs).toBe(Date.parse("2026-12-19T13:30:00Z"));
		expect(res.rolledToTomorrow).toBe(false);

		const ny = parseAbsoluteTime("2026-12-19 14:30", nowMs, "America/New_York");
		// EST is UTC-5 in December -> 19:30Z
		expect(ny.epochMs).toBe(Date.parse("2026-12-19T19:30:00Z"));

		const ampm = parseAbsoluteTime("2026-12-19 at 2:30pm", nowMs, tz);
		expect(ampm.epochMs).toBe(Date.parse("2026-12-19T13:30:00Z"));
	});

	test("rolls bare time-of-day to tomorrow when already passed today", () => {
		const laterToday = parseAbsoluteTime("14:30", nowMs, tz);
		expect(laterToday.epochMs).toBe(Date.parse("2026-12-19T13:30:00Z"));
		expect(laterToday.rolledToTomorrow).toBe(false);

		const earlierToday = parseAbsoluteTime("09:00", nowMs, tz);
		expect(earlierToday.epochMs).toBe(Date.parse("2026-12-20T08:00:00Z"));
		expect(earlierToday.rolledToTomorrow).toBe(true);

		const ampm = parseAbsoluteTime("9am", nowMs, tz);
		expect(ampm.epochMs).toBe(Date.parse("2026-12-20T08:00:00Z"));
		expect(ampm.rolledToTomorrow).toBe(true);

		const noon = parseAbsoluteTime("12pm", nowMs, tz);
		expect(noon.epochMs).toBe(Date.parse("2026-12-19T11:00:00Z"));
		expect(noon.rolledToTomorrow).toBe(false);

		const midnight = parseAbsoluteTime("12am", nowMs, tz);
		expect(midnight.epochMs).toBe(Date.parse("2026-12-19T23:00:00Z"));
		expect(midnight.rolledToTomorrow).toBe(true);
	});

	test("parses relative day keywords (today, tomorrow, weekdays)", () => {
		const today = parseAbsoluteTime("today 15:00", nowMs, tz);
		expect(today.epochMs).toBe(Date.parse("2026-12-19T14:00:00Z"));

		const tomorrow = parseAbsoluteTime("tomorrow at 9:30am", nowMs, tz);
		expect(tomorrow.epochMs).toBe(Date.parse("2026-12-20T08:30:00Z"));

		// 2026-12-19 is Saturday -> Monday is 2026-12-21
		const monday = parseAbsoluteTime("mon 09:00", nowMs, tz);
		expect(monday.epochMs).toBe(Date.parse("2026-12-21T08:00:00Z"));

		// "saturday 12:00" on Saturday at 10:00 -> today; "next saturday 12:00" -> +7 days
		const thisSat = parseAbsoluteTime("saturday 12:00", nowMs, tz);
		expect(thisSat.epochMs).toBe(Date.parse("2026-12-19T11:00:00Z"));
		const nextSat = parseAbsoluteTime("next saturday 12:00", nowMs, tz);
		expect(nextSat.epochMs).toBe(Date.parse("2026-12-26T11:00:00Z"));
	});

	test("rejects past explicit dates, impossible calendar dates, and DST spring-forward gaps", () => {
		expect(() => parseAbsoluteTime("2026-12-19 08:00", nowMs, tz)).toThrow(/in the past/i);
		expect(() => parseAbsoluteTime("today 08:00", nowMs, tz)).toThrow(/already passed/i);
		expect(() => parseAbsoluteTime("2026-02-30 10:00", nowMs, tz)).toThrow(/Invalid/i);
		expect(() => parseAbsoluteTime("2026-02-30T10:00:00Z", nowMs, tz)).toThrow(/Invalid/i);

		// Europe/Berlin springs forward 2026-03-29 at 02:00 -> 03:00 (02:30 does not exist)
		const beforeSpring = Date.parse("2026-03-28T12:00:00Z");
		expect(() => parseAbsoluteTime("2026-03-29 02:30", beforeSpring, "Europe/Berlin")).toThrow(/daylight saving/i);

		// Bare "02:30" at 01:00 on spring-forward day should also reject the nonexistent wall-clock gap
		const springMorning = Date.parse("2026-03-29T00:00:00Z"); // 01:00 CET
		expect(() => parseAbsoluteTime("02:30", springMorning, "Europe/Berlin")).toThrow(/daylight saving/i);
	});

	test("targets the second fall-back occurrence during the repeated hour for bare and `today` times", () => {
		// Europe/Berlin falls back 2026-10-25: 02:15 CET is 01:15Z; 02:30 CET is 01:30Z (15m ahead)
		const duringSecondHour = Date.parse("2026-10-25T01:15:00Z");
		const bare = parseAbsoluteTime("02:30", duringSecondHour, "Europe/Berlin");
		expect(bare.epochMs).toBe(Date.parse("2026-10-25T01:30:00Z"));
		expect(bare.rolledToTomorrow).toBe(false);

		const today = parseAbsoluteTime("today 02:30", duringSecondHour, "Europe/Berlin");
		expect(today.epochMs).toBe(Date.parse("2026-10-25T01:30:00Z"));
	});

	test("canonically picks the earliest instant during DST fall-back ambiguous hours", () => {
		// Europe/Berlin falls back 2026-10-25: 02:30 happens at 00:30Z (CEST) and 01:30Z (CET)
		const resolved = zonedPartsToEpochMs(
			{ year: 2026, month: 10, day: 25, hour: 2, minute: 30, second: 0 },
			"Europe/Berlin",
		);
		expect(resolved).toBe(Date.parse("2026-10-25T00:30:00Z"));
	});
});

describe("parseUntilTime, resolveTimezone, and formatting", () => {
	const nowMs = Date.parse("2026-12-19T09:00:00Z");

	test("accepts both relative durations and absolute times in parseUntilTime", () => {
		expect(parseUntilTime("2h", nowMs, "Europe/Berlin")).toBe(nowMs + 7_200_000);
		expect(parseUntilTime("14:30", nowMs, "Europe/Berlin")).toBe(Date.parse("2026-12-19T13:30:00Z"));
		expect(parseUntilTime("tomorrow 9am", nowMs, "Europe/Berlin")).toBe(Date.parse("2026-12-20T08:00:00Z"));
	});

	test("validates IANA timezones", () => {
		expect(resolveTimezone("UTC")).toBe("UTC");
		expect(resolveTimezone("Europe/Berlin")).toBe("Europe/Berlin");
		expect(() => resolveTimezone("Mars/Olympus_Mons")).toThrow(/Invalid timezone/i);
	});

	test("formats durations, timestamps, and countdowns cleanly", () => {
		expect(formatDuration(450)).toBe("450ms");
		expect(formatDuration(45_000)).toBe("45s");
		expect(formatDuration(312_000)).toBe("5m 12s");
		expect(formatDuration(9_000_000)).toBe("2h 30m");
		expect(formatDuration(90_000_000)).toBe("1d 1h");
		expect(formatCountdown(nowMs + 90_000, nowMs)).toBe("in 1m 30s");
		expect(formatCountdown(nowMs - 15_000, nowMs)).toBe("overdue by 15s");
		expect(formatTimestamp(nowMs, "Europe/Berlin")).toBe("2026-12-19 10:00:00 +01:00 (Europe/Berlin)");
		expect(formatTimestamp(nowMs, "Europe/Berlin", { compact: true })).toBe("2026-12-19 10:00:00 +01:00");
	});
});
