/**
 * Standard 5-field cron expression parser and DST-aware next-run calculator.
 *
 * Supports:
 * - Standard 5 fields: `minute hour day-of-month month day-of-week`
 * - Wildcards (`*`), single values, ranges (`1-5`), lists (`1,15,30`), steps (`*\/5`, `1-10/2`)
 * - Named months (`JAN`-`DEC`) and weekdays (`SUN`-`SAT`, with both `0` and `7` as Sunday)
 * - Readable macros (`@hourly`, `@daily`, `@midnight`, `@weekly`, `@monthly`, `@yearly`, `@annually`)
 * - POSIX OR semantics when both day-of-month and day-of-week are restricted
 * - Accurate IANA timezone evaluation and DST transition handling via `Intl.DateTimeFormat`
 */

import {
	daysInMonth,
	findRepeatedZonedEpochMs,
	getTimezoneOffsetMs,
	getZonedParts,
	zonedPartsToEpochMs,
} from "./time.ts";

/** Parsed representation of a validated 5-field cron expression. */
export interface ParsedCron {
	/** Original expression string (trimmed). */
	raw: string;
	/** Allowed minutes (0-59). */
	minutes: ReadonlySet<number>;
	/** Allowed hours (0-23). */
	hours: ReadonlySet<number>;
	/** Allowed days of month (1-31). */
	daysOfMonth: ReadonlySet<number>;
	/** Allowed months (1-12). */
	months: ReadonlySet<number>;
	/** Allowed days of week (0-6, 0 = Sunday). */
	daysOfWeek: ReadonlySet<number>;
	/** True when day-of-month field was an unrestricted wildcard (`*`). */
	domWildcard: boolean;
	/** True when day-of-week field was an unrestricted wildcard (`*`). */
	dowWildcard: boolean;
}

/** Standard cron shorthand macros expanded before field parsing. */
const CRON_MACROS: Readonly<Record<string, string>> = {
	"@hourly": "0 * * * *",
	"@daily": "0 0 * * *",
	"@midnight": "0 0 * * *",
	"@weekly": "0 0 * * 0",
	"@monthly": "0 0 1 * *",
	"@yearly": "0 0 1 1 *",
	"@annually": "0 0 1 1 *",
};

/** Named month aliases mapped to 1..12. */
const MONTH_NAMES: Readonly<Record<string, number>> = {
	jan: 1,
	feb: 2,
	mar: 3,
	apr: 4,
	may: 5,
	jun: 6,
	jul: 7,
	aug: 8,
	sep: 9,
	oct: 10,
	nov: 11,
	dec: 12,
};

/** Named weekday aliases mapped to 0..6 (Sunday = 0). */
const DOW_NAMES: Readonly<Record<string, number>> = {
	sun: 0,
	mon: 1,
	tue: 2,
	wed: 3,
	thu: 4,
	fri: 5,
	sat: 6,
};

/** Maximum years to search forward when finding the next cron occurrence (covers leap years). */
const MAX_SEARCH_YEARS = 8;

/** Parse a single numeric or named cron atom within `[min, max]`. */
function parseCronAtom(
	raw: string,
	min: number,
	max: number,
	fieldName: string,
	names?: Readonly<Record<string, number>>,
	normalizeValue?: (v: number) => number,
): number {
	const lowered = raw.toLowerCase();
	let value: number;

	if (names && lowered in names) {
		value = names[lowered]!;
	} else if (/^\d+$/.test(raw)) {
		value = Number(raw);
	} else {
		throw new Error(`Invalid token "${raw}" in cron ${fieldName} field.`);
	}

	if (value < min || value > max) {
		throw new Error(`Value ${raw} out of range (${min}-${max}) in cron ${fieldName} field.`);
	}

	return normalizeValue ? normalizeValue(value) : value;
}

/** Parse one comma-separated cron field into a set of allowed integers. */
function parseCronField(
	field: string,
	min: number,
	max: number,
	fieldName: string,
	options?: {
		/** Upper bound for wildcard (`*`) and open-ended step (`start/step`) iteration (e.g. 6 for DOW). */
		stepMax?: number;
		names?: Readonly<Record<string, number>>;
		normalizeValue?: (v: number) => number;
	},
): { values: Set<number>; isWildcard: boolean } {
	const stepMax = options?.stepMax ?? max;
	const names = options?.names;
	const normalizeValue = options?.normalizeValue;
	const values = new Set<number>();
	const isWildcard = field === "*";

	for (const segment of field.split(",")) {
		if (!segment) {
			throw new Error(`Empty list element in cron ${fieldName} field "${field}".`);
		}

		const slashParts = segment.split("/");
		if (slashParts.length > 2) {
			throw new Error(`Invalid step syntax "${segment}" in cron ${fieldName} field.`);
		}

		const rangeExpr = slashParts[0]!;
		const stepStr = slashParts[1];
		let step = 1;
		if (stepStr !== undefined) {
			if (!/^\d+$/.test(stepStr)) {
				throw new Error(`Invalid step "${stepStr}" in cron ${fieldName} field.`);
			}
			step = Number(stepStr);
			if (step <= 0) {
				throw new Error(`Step must be positive in cron ${fieldName} field "${segment}".`);
			}
		}

		let start: number;
		let end: number;

		if (rangeExpr === "*") {
			start = min;
			end = stepMax;
		} else if (rangeExpr.includes("-")) {
			const bounds = rangeExpr.split("-");
			if (bounds.length !== 2 || !bounds[0] || !bounds[1]) {
				throw new Error(`Invalid range "${rangeExpr}" in cron ${fieldName} field.`);
			}
			// Do not normalize `7 -> 0` before checking range ordering so `5-7` (Fri-Sun) works.
			start = parseCronAtom(bounds[0], min, max, fieldName, names);
			end = parseCronAtom(bounds[1], min, max, fieldName, names);
			if (start > end) {
				throw new Error(`Range start ${bounds[0]} exceeds end ${bounds[1]} in cron ${fieldName} field.`);
			}
		} else {
			start = parseCronAtom(rangeExpr, min, max, fieldName, names);
			// Standard cron semantics: `start/step` iterates up to `stepMax` (avoiding spurious 7 -> 0 Sunday on DOW).
			end = stepStr !== undefined ? Math.max(start, stepMax) : start;
		}

		for (let v = start; v <= end; v += step) {
			values.add(normalizeValue ? normalizeValue(v) : v);
		}
	}

	if (values.size === 0) {
		throw new Error(`Cron ${fieldName} field "${field}" matched no values.`);
	}

	return { values, isWildcard };
}

/**
 * Parse and validate a 5-field cron expression or macro (`@hourly`, `@daily`, etc.).
 *
 * Rejects impossible calendar combinations such as Feb 30 (`0 0 30 2 *`) immediately
 * so errors surface at creation time instead of timing out during scheduling.
 */
export function parseCron(expression: string): ParsedCron {
	const trimmed = expression.trim();
	if (!trimmed) {
		throw new Error('Cron expression cannot be empty. Examples: "*/5 * * * *", "0 9 * * 1-5", "@daily".');
	}

	const macroKey = trimmed.toLowerCase();
	const expanded = CRON_MACROS[macroKey] ?? trimmed;
	const fields = expanded.split(/\s+/);

	if (fields.length !== 5) {
		const extraHint =
			fields.length === 6 ? ' For sub-minute intervals, use `every` (e.g. every: "30s") instead of 6-field cron.' : "";
		throw new Error(
			`Cron expression "${trimmed}" must have 5 fields (minute hour day-of-month month day-of-week) or be a macro (@hourly, @daily, @weekly, @monthly, @yearly). Got ${fields.length} field(s).${extraHint}`,
		);
	}

	const minutes = parseCronField(fields[0]!, 0, 59, "minute");
	const hours = parseCronField(fields[1]!, 0, 23, "hour");
	const daysOfMonth = parseCronField(fields[2]!, 1, 31, "day-of-month");
	const months = parseCronField(fields[3]!, 1, 12, "month", { names: MONTH_NAMES });
	const daysOfWeek = parseCronField(fields[4]!, 0, 7, "day-of-week", {
		stepMax: 6,
		names: DOW_NAMES,
		normalizeValue: (v) => (v === 7 ? 0 : v),
	});

	// Verify at least one allowed (month, day-of-month) pair can exist on a real calendar
	// when day-of-week is wildcard (prevents impossible expressions like `0 0 31 2 *`).
	if (daysOfWeek.isWildcard && !daysOfMonth.isWildcard) {
		let anyValidDay = false;
		for (const m of months.values) {
			// Check against leap year 2024 so Feb 29 is allowed.
			const maxDays = daysInMonth(2024, m);
			for (const d of daysOfMonth.values) {
				if (d <= maxDays) {
					anyValidDay = true;
					break;
				}
			}
			if (anyValidDay) break;
		}
		if (!anyValidDay) {
			throw new Error(`Cron expression "${trimmed}" matches no valid calendar date.`);
		}
	}

	return {
		raw: trimmed,
		minutes: minutes.values,
		hours: hours.values,
		daysOfMonth: daysOfMonth.values,
		months: months.values,
		daysOfWeek: daysOfWeek.values,
		domWildcard: daysOfMonth.isWildcard,
		dowWildcard: daysOfWeek.isWildcard,
	};
}

/** Check whether a calendar date matches the cron day-of-month and day-of-week constraints. */
function matchesDay(parsed: ParsedCron, year: number, month: number, day: number): boolean {
	const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
	const domMatch = parsed.daysOfMonth.has(day);
	const dowMatch = parsed.daysOfWeek.has(dow);

	// Standard POSIX cron rule: when both DOM and DOW are explicitly restricted, either match triggers.
	if (!parsed.domWildcard && !parsed.dowWildcard) {
		return domMatch || dowMatch;
	}
	return domMatch && dowMatch;
}

/** Find the smallest element in a small integer set that is `>= target`, or `null`. */
function nextInSet(set: ReadonlySet<number>, target: number, max: number): number | null {
	for (let v = target; v <= max; v++) {
		if (set.has(v)) return v;
	}
	return null;
}

/**
 * Compute the next UTC epoch timestamp strictly after `afterMs` matching `parsed` in `timeZone`.
 *
 * Uses wall-clock field jumping for speed, then validates against `zonedPartsToEpochMs`
 * so DST spring-forward gaps are cleanly skipped and fall-back repeated hours never loop.
 */
export function nextCronTimestamp(parsed: ParsedCron, afterMs: number, timeZone: string): number {
	// Cron granularity is 1 minute; start searching at the next whole minute strictly after `afterMs`.
	let firstCandidateUtc = Math.floor(afterMs / 60_000) * 60_000 + 60_000;

	// If stepping from `afterMs` to `firstCandidateUtc` crosses a DST fall-back transition
	// (e.g. `02:59 CEST` -> `02:00 CET`), advance past the repeated wall-clock span so wall-clock
	// jobs like `59 2 * * *` fire once on fall-back day instead of repeating.
	const offsetBefore = getTimezoneOffsetMs(afterMs, timeZone);
	const offsetAtCandidate = getTimezoneOffsetMs(firstCandidateUtc, timeZone);
	if (offsetAtCandidate < offsetBefore) {
		firstCandidateUtc += offsetBefore - offsetAtCandidate;
	}

	const startParts = getZonedParts(firstCandidateUtc, timeZone);

	let year = startParts.year;
	let month = startParts.month;
	let day = startParts.day;
	let hour = startParts.hour;
	let minute = startParts.minute;
	const maxYear = startParts.year + MAX_SEARCH_YEARS;

	// Guard loop count so malformed/pathological states can never hang the event loop.
	for (let iterations = 0; iterations < 50_000 && year <= maxYear; iterations++) {
		// 1. Align month.
		if (!parsed.months.has(month)) {
			const nextMonth = nextInSet(parsed.months, month + 1, 12);
			if (nextMonth !== null) {
				month = nextMonth;
			} else {
				year++;
				month = nextInSet(parsed.months, 1, 12)!;
			}
			day = 1;
			hour = 0;
			minute = 0;
			continue;
		}

		// 2. Align calendar day within the current month.
		const monthDays = daysInMonth(year, month);
		if (day > monthDays) {
			month++;
			if (month > 12) {
				year++;
				month = 1;
			}
			day = 1;
			hour = 0;
			minute = 0;
			continue;
		}

		if (!matchesDay(parsed, year, month, day)) {
			day++;
			hour = 0;
			minute = 0;
			continue;
		}

		// 3. Align hour.
		if (!parsed.hours.has(hour)) {
			const nextHour = nextInSet(parsed.hours, hour + 1, 23);
			if (nextHour !== null) {
				hour = nextHour;
				minute = 0;
			} else {
				day++;
				hour = 0;
				minute = 0;
			}
			continue;
		}

		// 4. Align minute.
		if (!parsed.minutes.has(minute)) {
			const nextMinute = nextInSet(parsed.minutes, minute + 1, 59);
			if (nextMinute !== null) {
				minute = nextMinute;
			} else {
				hour++;
				if (hour > 23) {
					day++;
					hour = 0;
				}
				minute = 0;
			}
			continue;
		}

		// 5. Convert matched wall-clock time to UTC epoch and verify DST validity.
		const epochMs = zonedPartsToEpochMs({ year, month, day, hour, minute, second: 0 }, timeZone);
		if (epochMs !== null && epochMs > afterMs) {
			return epochMs;
		}

		// Handle DST fall-back repeated hour: if the first occurrence was `<= afterMs` (e.g. a schedule
		// newly created mid-second repeated hour), target its second occurrence if still ahead.
		if (epochMs !== null && epochMs <= afterMs) {
			const secondOccurrence = findRepeatedZonedEpochMs(
				{ year, month, day, hour, minute, second: 0 },
				epochMs,
				timeZone,
			);
			if (secondOccurrence !== null && secondOccurrence > afterMs) {
				return secondOccurrence;
			}
		}

		// Either nonexistent spring-forward minute or already <= afterMs: advance by 1 minute.
		minute++;
		if (minute > 59) {
			minute = 0;
			hour++;
			if (hour > 23) {
				hour = 0;
				day++;
			}
		}
	}

	throw new Error(`Could not find next occurrence for cron "${parsed.raw}" in timezone ${timeZone} within ${MAX_SEARCH_YEARS} years.`);
}
