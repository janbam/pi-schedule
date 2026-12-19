/**
 * Unit tests for 5-field cron parsing, macros, POSIX DOM/DOW semantics,
 * leap years, and DST-aware next-run calculation in `src/cron.ts`.
 */

import { describe, expect, test } from "bun:test";
import { nextCronTimestamp, parseCron } from "../src/cron.ts";

describe("parseCron", () => {
	test("parses standard fields, ranges, lists, steps, named months/weekdays, and macros", () => {
		const step = parseCron("*/15 * * * *");
		expect(Array.from(step.minutes)).toEqual([0, 15, 30, 45]);

		const weekdays = parseCron("30 9 * * MON-FRI");
		expect(Array.from(weekdays.daysOfWeek)).toEqual([1, 2, 3, 4, 5]);

		const sun7 = parseCron("0 12 * JAN,DEC 5-7");
		expect(Array.from(sun7.months)).toEqual([1, 12]);
		expect(Array.from(sun7.daysOfWeek).sort()).toEqual([0, 5, 6]);

		// Stepped DOW (`1/2`, `1/3`) must not wrap through 7 into Sunday (0)
		expect(Array.from(parseCron("0 9 * * 1/2").daysOfWeek)).toEqual([1, 3, 5]);
		expect(Array.from(parseCron("0 9 * * 1/3").daysOfWeek)).toEqual([1, 4]);

		const daily = parseCron("@daily");
		expect(Array.from(daily.minutes)).toEqual([0]);
		expect(Array.from(daily.hours)).toEqual([0]);

		const hourly = parseCron("@hourly");
		expect(Array.from(hourly.minutes)).toEqual([0]);
		expect(hourly.hours.size).toBe(24);
	});

	test("rejects malformed fields, out-of-range values, and impossible dates", () => {
		expect(() => parseCron("")).toThrow(/empty/i);
		expect(() => parseCron("* * *")).toThrow(/5 fields/i);
		expect(() => parseCron("60 * * * *")).toThrow(/out of range/i);
		expect(() => parseCron("0 24 * * *")).toThrow(/out of range/i);
		expect(() => parseCron("*/0 * * * *")).toThrow(/positive/i);
		expect(() => parseCron("0 0 30 2 *")).toThrow(/no valid calendar date/i);
	});
});

describe("nextCronTimestamp", () => {
	test("advances to the next matching minute strictly after afterMs", () => {
		const cron = parseCron("*/5 * * * *");
		const exactBoundary = Date.parse("2026-12-19T10:05:00Z");
		expect(nextCronTimestamp(cron, exactBoundary, "UTC")).toBe(Date.parse("2026-12-19T10:10:00Z"));

		const midMinute = Date.parse("2026-12-19T10:04:40Z");
		expect(nextCronTimestamp(cron, midMinute, "UTC")).toBe(Date.parse("2026-12-19T10:05:00Z"));
	});

	test("evaluates wall-clock fields in the specified IANA timezone", () => {
		const cron = parseCron("0 9 * * 1-5");
		// Saturday 2026-12-19 10:00 CET -> Monday 2026-12-21 09:00 CET (08:00Z)
		const after = Date.parse("2026-12-19T09:00:00Z");
		expect(nextCronTimestamp(cron, after, "Europe/Berlin")).toBe(Date.parse("2026-12-21T08:00:00Z"));
	});

	test("applies POSIX OR semantics when both DOM and DOW are restricted", () => {
		// 15th of month OR Monday
		const cron = parseCron("0 9 15 * MON");
		// 2026-12-13 is Sunday -> Monday Dec 14 matches DOW before Tuesday Dec 15 matches DOM
		const after = Date.parse("2026-12-13T10:00:00Z");
		expect(nextCronTimestamp(cron, after, "UTC")).toBe(Date.parse("2026-12-14T09:00:00Z"));
	});

	test("handles leap-year Feb 29 schedules across years", () => {
		const cron = parseCron("0 12 29 2 *");
		const after = Date.parse("2026-12-19T00:00:00Z");
		expect(nextCronTimestamp(cron, after, "UTC")).toBe(Date.parse("2028-02-29T12:00:00Z"));
	});

	test("skips nonexistent DST spring-forward minutes cleanly", () => {
		// Europe/Berlin springs forward 2026-03-29 02:00 -> 03:00
		const cron = parseCron("30 2 * * *");
		const after = Date.parse("2026-03-29T00:30:00Z"); // 01:30 CET
		// 2026-03-29 02:30 doesn't exist; next valid occurrence is 2026-03-30 02:30 CEST (00:30Z)
		expect(nextCronTimestamp(cron, after, "Europe/Berlin")).toBe(Date.parse("2026-03-30T00:30:00Z"));
	});

	test("handles DST fall-back repeated hour without double-firing or looping", () => {
		// Europe/Berlin falls back 2026-10-25: 02:30 occurs at 00:30Z (CEST) and 01:30Z (CET)
		const cron = parseCron("30 2 * * *");

		// Before first 02:30 -> picks first occurrence (00:30Z)
		const beforeFirst = Date.parse("2026-10-25T00:00:00Z");
		expect(nextCronTimestamp(cron, beforeFirst, "Europe/Berlin")).toBe(Date.parse("2026-10-25T00:30:00Z"));

		// Right after first 02:30 fires (00:30Z) -> skips to next day (runs once on fall-back day)
		const atFirst = Date.parse("2026-10-25T00:30:00Z");
		expect(nextCronTimestamp(cron, atFirst, "Europe/Berlin")).toBe(Date.parse("2026-10-26T01:30:00Z"));

		// Created mid-second 02:xx hour (02:15 CET = 01:15Z) -> fires at 02:30 CET (01:30Z)
		const midSecond = Date.parse("2026-10-25T01:15:00Z");
		expect(nextCronTimestamp(cron, midSecond, "Europe/Berlin")).toBe(Date.parse("2026-10-25T01:30:00Z"));

		// Minute-59 right before fall-back boundary (`59 2 * * *` firing at 00:59Z) must NOT double-fire at 01:59Z
		const cron59 = parseCron("59 2 * * *");
		const atFirst59 = Date.parse("2026-10-25T00:59:00Z");
		expect(nextCronTimestamp(cron59, atFirst59, "Europe/Berlin")).toBe(Date.parse("2026-10-26T01:59:00Z"));
	});
});
