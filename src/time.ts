/**
 * Timezone, duration, and absolute timestamp parsing and formatting utilities.
 *
 * Built directly on standard ECMAScript `Intl.DateTimeFormat` with zero external
 * dependencies so `pi-schedule` works identically under Node, Bun, and jiti.
 */

/** Calendar wall-clock components in a specific IANA timezone. */
export interface ZonedDateParts {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
	/** Day of week where 0 = Sunday .. 6 = Saturday. */
	weekday: number;
}

/** Result of parsing an absolute target timestamp. */
export interface ParsedAbsoluteTime {
	/** Resolved UTC epoch milliseconds. */
	epochMs: number;
	/** True when a bare time-of-day (e.g. `"09:00"`) had already passed today and rolled to tomorrow. */
	rolledToTomorrow: boolean;
}

/** Unit multipliers in milliseconds for duration parsing. */
const DURATION_UNITS_MS: Readonly<Record<string, number>> = {
	ms: 1,
	msec: 1,
	msecs: 1,
	millisecond: 1,
	milliseconds: 1,
	s: 1_000,
	sec: 1_000,
	secs: 1_000,
	second: 1_000,
	seconds: 1_000,
	m: 60_000,
	min: 60_000,
	mins: 60_000,
	minute: 60_000,
	minutes: 60_000,
	h: 3_600_000,
	hr: 3_600_000,
	hrs: 3_600_000,
	hour: 3_600_000,
	hours: 3_600_000,
	d: 86_400_000,
	day: 86_400_000,
	days: 86_400_000,
	w: 604_800_000,
	wk: 604_800_000,
	wks: 604_800_000,
	week: 604_800_000,
	weeks: 604_800_000,
};

/** Weekday name lookup (0 = Sunday .. 6 = Saturday). */
const WEEKDAY_MAP: Readonly<Record<string, number>> = {
	sun: 0,
	sunday: 0,
	mon: 1,
	monday: 1,
	tue: 2,
	tues: 2,
	tuesday: 2,
	wed: 3,
	weds: 3,
	wednesday: 3,
	thu: 4,
	thur: 4,
	thurs: 4,
	thursday: 4,
	fri: 5,
	friday: 5,
	sat: 6,
	saturday: 6,
};

/** Short weekday names emitted by `en-US` `Intl.DateTimeFormat`. */
const SHORT_WEEKDAY_TO_INDEX: Readonly<Record<string, number>> = {
	Sun: 0,
	Mon: 1,
	Tue: 2,
	Wed: 3,
	Thu: 4,
	Fri: 5,
	Sat: 6,
};

/** Cache of `Intl.DateTimeFormat` instances keyed by IANA timezone name for fast cron/time lookups. */
const partsFormatterCache = new Map<string, Intl.DateTimeFormat>();

/** Return the host system's IANA timezone, falling back to `"UTC"` if unavailable. */
export function getLocalTimezone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/**
 * Validate and normalize an optional IANA timezone name.
 *
 * Throws a descriptive error if the timezone identifier is not recognized by `Intl`.
 */
export function resolveTimezone(timezone?: string): string {
	const candidate = timezone?.trim();
	if (!candidate) {
		return getLocalTimezone();
	}

	try {
		const formatter = new Intl.DateTimeFormat("en-US", { timeZone: candidate });
		return formatter.resolvedOptions().timeZone;
	} catch {
		throw new Error(
			`Invalid timezone "${candidate}". Use a valid IANA timezone such as "UTC", "Europe/Berlin", or "America/New_York".`,
		);
	}
}

/** Retrieve a cached `Intl.DateTimeFormat` configured to extract numeric wall-clock parts. */
function getPartsFormatter(timeZone: string): Intl.DateTimeFormat {
	let formatter = partsFormatterCache.get(timeZone);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat("en-US", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			weekday: "short",
			hourCycle: "h23",
		});
		partsFormatterCache.set(timeZone, formatter);
	}
	return formatter;
}

/** Extract wall-clock calendar components for `epochMs` in the given IANA `timeZone`. */
export function getZonedParts(epochMs: number, timeZone: string): ZonedDateParts {
	const parts = getPartsFormatter(timeZone).formatToParts(new Date(epochMs));
	let year = 0;
	let month = 0;
	let day = 0;
	let hour = 0;
	let minute = 0;
	let second = 0;
	let weekday = 0;

	for (const part of parts) {
		switch (part.type) {
			case "year":
				year = Number(part.value);
				break;
			case "month":
				month = Number(part.value);
				break;
			case "day":
				day = Number(part.value);
				break;
			case "hour":
				// Normalize rare ICU "24" midnight representation to 0.
				hour = Number(part.value) % 24;
				break;
			case "minute":
				minute = Number(part.value);
				break;
			case "second":
				second = Number(part.value);
				break;
			case "weekday":
				weekday = SHORT_WEEKDAY_TO_INDEX[part.value] ?? 0;
				break;
		}
	}

	return { year, month, day, hour, minute, second, weekday };
}

/** Compute the UTC offset in milliseconds (`localWallAsUtc - epochMs`) for `epochMs` in `timeZone`. */
export function getTimezoneOffsetMs(epochMs: number, timeZone: string): number {
	const parts = getZonedParts(epochMs, timeZone);
	const wallAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
	// Truncate sub-second precision from epochMs so offset is an exact multiple of seconds.
	const truncatedEpoch = Math.floor(epochMs / 1000) * 1000;
	return wallAsUtc - truncatedEpoch;
}

/**
 * Convert wall-clock date/time components in `timeZone` to UTC epoch milliseconds.
 *
 * Returns `null` when the requested wall-clock time falls inside a DST spring-forward
 * gap and therefore does not exist in `timeZone`.
 */
export function zonedPartsToEpochMs(
	parts: { year: number; month: number; day: number; hour: number; minute: number; second?: number },
	timeZone: string,
): number | null {
	const second = parts.second ?? 0;
	const targetWallUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, second);

	// Two-pass fixed-point offset refinement converges cleanly across DST boundaries.
	let candidate = targetWallUtc - getTimezoneOffsetMs(targetWallUtc, timeZone);
	const refinedOffset = getTimezoneOffsetMs(candidate, timeZone);
	candidate = targetWallUtc - refinedOffset;

	// Verify the resolved instant round-trips back to the exact requested wall-clock time;
	// a mismatch indicates a nonexistent spring-forward DST gap.
	const verified = getZonedParts(candidate, timeZone);
	if (
		verified.year !== parts.year ||
		verified.month !== parts.month ||
		verified.day !== parts.day ||
		verified.hour !== parts.hour ||
		verified.minute !== parts.minute ||
		verified.second !== second
	) {
		return null;
	}

	// On DST fall-back (ambiguous wall-clock hour), canonically prefer the earliest matching instant.
	// Check both 60-minute and 30-minute offsets so half-hour DST zones (e.g. Australia/Lord_Howe) work too.
	for (const shiftMs of [3_600_000, 1_800_000]) {
		const earlier = candidate - shiftMs;
		const earlierParts = getZonedParts(earlier, timeZone);
		if (
			earlierParts.year === parts.year &&
			earlierParts.month === parts.month &&
			earlierParts.day === parts.day &&
			earlierParts.hour === parts.hour &&
			earlierParts.minute === parts.minute &&
			earlierParts.second === second
		) {
			return earlier;
		}
	}

	return candidate;
}

/**
 * Find the second occurrence of an ambiguous DST fall-back wall-clock instant if one exists
 * after `firstEpochMs`, or `null` when the wall-clock time is unambiguous.
 */
export function findRepeatedZonedEpochMs(
	parts: { year: number; month: number; day: number; hour: number; minute: number; second?: number },
	firstEpochMs: number,
	timeZone: string,
): number | null {
	const second = parts.second ?? 0;
	for (const shiftMs of [1_800_000, 3_600_000]) {
		const later = firstEpochMs + shiftMs;
		const check = getZonedParts(later, timeZone);
		if (
			check.year === parts.year &&
			check.month === parts.month &&
			check.day === parts.day &&
			check.hour === parts.hour &&
			check.minute === parts.minute &&
			check.second === second
		) {
			return later;
		}
	}
	return null;
}

/** Validate that `(year, month, day)` is a real calendar date (rejects e.g. Feb 30 or Apr 31). */
export function isValidCalendarDate(year: number, month: number, day: number): boolean {
	if (month < 1 || month > 12 || day < 1 || day > 31) return false;
	const check = new Date(Date.UTC(year, month - 1, day));
	return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

/** Return the number of days in `(year, month)` where `month` is 1..12. */
export function daysInMonth(year: number, month: number): number {
	return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Shift a calendar date `(year, month, day)` by `deltaDays` days using UTC date arithmetic. */
export function addCalendarDays(
	year: number,
	month: number,
	day: number,
	deltaDays: number,
): { year: number; month: number; day: number } {
	const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
	return {
		year: shifted.getUTCFullYear(),
		month: shifted.getUTCMonth() + 1,
		day: shifted.getUTCDate(),
	};
}

/**
 * Parse a human-friendly duration string into positive milliseconds.
 *
 * Accepts compact and spaced compound durations (`"30s"`, `"1h30m"`, `"2d 4h 15m"`,
 * `"1.5h"`, `"5 minutes and 30 seconds"`, `"+10m"`, `"in 2m"`). Rejects bare unitless
 * numbers loudly so seconds vs. minutes are never guessed.
 */
export function parseDuration(raw: string): number {
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new Error('Duration cannot be empty. Examples: "30s", "5m", "1h30m", "2d 4h".');
	}

	// Reject bare unitless numbers immediately with a helpful hint.
	if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
		throw new Error(
			`Duration "${trimmed}" is missing a unit. Specify a unit such as "${trimmed}s", "${trimmed}m", or "${trimmed}h".`,
		);
	}

	// Strip optional leading `+` or `in ` prefix.
	const normalized = trimmed
		.replace(/^in\s+/i, "")
		.replace(/^\+\s*/, "")
		.trim();

	if (!normalized) {
		throw new Error(`Invalid duration "${raw}". Examples: "30s", "5m", "1h30m", "2d 4h".`);
	}

	// Walk left-to-right consuming `<number><unit>` tokens separated by whitespace, commas, or "and".
	const tokenPattern = /(\d+(?:\.\d+)?)\s*([a-zA-Z]+)/y;
	const separatorPattern = /(?:\s*,\s*|\s+and\s+|\s+)/y;

	let pos = 0;
	let totalMs = 0;
	let tokenCount = 0;

	while (pos < normalized.length) {
		tokenPattern.lastIndex = pos;
		const match = tokenPattern.exec(normalized);
		if (!match) {
			throw new Error(
				`Invalid duration "${raw}" near "${normalized.slice(pos)}". Examples: "30s", "5m", "1h30m", "2d 4h".`,
			);
		}

		const amount = Number(match[1]);
		const unitKey = match[2]!.toLowerCase();
		const multiplier = DURATION_UNITS_MS[unitKey];
		if (!multiplier) {
			throw new Error(
				`Unknown duration unit "${match[2]}" in "${raw}". Supported units: ms, s/sec/seconds, m/min/minutes, h/hr/hours, d/days, w/weeks.`,
			);
		}
		if (!Number.isFinite(amount) || amount < 0) {
			throw new Error(`Invalid numeric value "${match[1]}" in duration "${raw}".`);
		}

		totalMs += amount * multiplier;
		tokenCount++;
		pos = tokenPattern.lastIndex;

		// Consume optional separator between compound segments.
		if (pos < normalized.length) {
			separatorPattern.lastIndex = pos;
			const sepMatch = separatorPattern.exec(normalized);
			if (sepMatch) {
				pos = separatorPattern.lastIndex;
			}
		}
	}

	const roundedMs = Math.round(totalMs);
	if (tokenCount === 0 || !Number.isFinite(roundedMs) || roundedMs <= 0) {
		throw new Error(`Duration "${raw}" must be greater than zero.`);
	}

	return roundedMs;
}

/** Parse a 24-hour or 12-hour clock time string (`"14:30"`, `"14:30:15"`, `"2:30pm"`, `"9am"`). */
function parseTimeOfDay(raw: string): { hour: number; minute: number; second: number } | null {
	const match = raw
		.trim()
		.match(/^(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*(am|pm)?$/i);
	if (!match) return null;

	const rawHour = Number(match[1]);
	const minute = match[2] !== undefined ? Number(match[2]) : 0;
	const second = match[3] !== undefined ? Number(match[3]) : 0;
	const meridiem = match[4]?.toLowerCase();

	// Bare integer without `:mm` or `am/pm` (like `"14"`) is too ambiguous to accept as a clock time.
	if (match[2] === undefined && !meridiem) {
		return null;
	}
	if (minute < 0 || minute > 59 || second < 0 || second > 59) {
		return null;
	}

	let hour = rawHour;
	if (meridiem) {
		if (rawHour < 1 || rawHour > 12) return null;
		if (meridiem === "am") {
			hour = rawHour === 12 ? 0 : rawHour;
		} else {
			hour = rawHour === 12 ? 12 : rawHour + 12;
		}
	} else if (rawHour < 0 || rawHour > 23) {
		return null;
	}

	return { hour, minute, second };
}

/** Convert a wall-clock date/time in `timeZone` to epoch ms, throwing a clear error on DST gaps. */
function requireValidZonedEpoch(
	parts: { year: number; month: number; day: number; hour: number; minute: number; second: number },
	timeZone: string,
	raw: string,
): number {
	const epochMs = zonedPartsToEpochMs(parts, timeZone);
	if (epochMs === null) {
		const dateStr = `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
		const timeStr = `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;
		throw new Error(
			`Time "${raw}" (${dateStr} ${timeStr}) does not exist in timezone ${timeZone} due to a daylight saving time transition.`,
		);
	}
	return epochMs;
}

/**
 * Parse an absolute target time string into UTC epoch milliseconds.
 *
 * Supported formats:
 * - Full ISO-8601 with explicit offset or `Z`: `"2026-12-19T14:30:00+01:00"`, `"2026-12-19T13:30:00Z"`
 * - Local ISO date + time (evaluated in `timeZone`): `"2026-12-19 14:30"`, `"2026-12-19T14:30:00"`, `"2026-12-19 2:30pm"`
 * - Bare time-of-day (rolls to tomorrow if already passed today): `"14:30"`, `"9:05"`, `"2:30pm"`, `"9am"`
 * - Relative day + time: `"today 14:30"`, `"tomorrow 09:00"`, `"tomorrow at 9:30am"`, `"mon 09:00"`, `"next friday 10:00"`
 *
 * Throws if the format is unrecognized or if an explicit date/time is already in the past.
 */
export function parseAbsoluteTime(raw: string, nowMs: number, timeZone: string): ParsedAbsoluteTime {
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new Error('Absolute time cannot be empty. Examples: "14:30", "tomorrow 09:00", "2026-12-19 14:30".');
	}

	// 1. ISO-8601 date+time with explicit offset or trailing Z — compute UTC directly from captured groups.
	const isoWithOffset = trimmed.match(
		/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?\s*(Z|([+-])(\d{2}):?(\d{2}))$/i,
	);
	if (isoWithOffset) {
		const year = Number(isoWithOffset[1]);
		const month = Number(isoWithOffset[2]);
		const day = Number(isoWithOffset[3]);
		const hour = Number(isoWithOffset[4]);
		const minute = Number(isoWithOffset[5]);
		const second = isoWithOffset[6] !== undefined ? Number(isoWithOffset[6]) : 0;
		const millisecond = isoWithOffset[7] !== undefined ? Number(isoWithOffset[7].padEnd(3, "0")) : 0;

		if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
			throw new Error(`Invalid calendar date or time in "${raw}".`);
		}

		let offsetMs = 0;
		const tzToken = isoWithOffset[8]!;
		if (tzToken.toUpperCase() !== "Z") {
			const sign = isoWithOffset[9] === "-" ? -1 : 1;
			const offHours = Number(isoWithOffset[10]);
			const offMinutes = Number(isoWithOffset[11]);
			if (offHours > 23 || offMinutes > 59) {
				throw new Error(`Invalid timezone offset "${tzToken}" in "${raw}".`);
			}
			offsetMs = sign * (offHours * 60 + offMinutes) * 60_000;
		}

		const epochMs = Date.UTC(year, month - 1, day, hour, minute, second, millisecond) - offsetMs;
		if (epochMs <= nowMs) {
			throw new Error(
				`Target time "${raw}" (${formatTimestamp(epochMs, timeZone)}) is in the past. Current time is ${formatTimestamp(nowMs, timeZone)}.`,
			);
		}
		return { epochMs, rolledToTomorrow: false };
	}

	// 2. Local date + time without timezone offset (evaluated in `timeZone`).
	const localDateTime = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:\s+at\s+|[T ]+)(.+)$/i);
	if (localDateTime) {
		const year = Number(localDateTime[1]);
		const month = Number(localDateTime[2]);
		const day = Number(localDateTime[3]);
		const tod = parseTimeOfDay(localDateTime[4]!);

		if (!isValidCalendarDate(year, month, day) || !tod) {
			throw new Error(`Invalid date or time in "${raw}". Example: "2026-12-19 14:30" or "2026-12-19T14:30:00".`);
		}

		const epochMs = requireValidZonedEpoch(
			{ year, month, day, hour: tod.hour, minute: tod.minute, second: tod.second },
			timeZone,
			raw,
		);
		if (epochMs <= nowMs) {
			throw new Error(
				`Target time "${raw}" (${formatTimestamp(epochMs, timeZone)}) is in the past. Current time is ${formatTimestamp(nowMs, timeZone)}.`,
			);
		}
		return { epochMs, rolledToTomorrow: false };
	}

	const nowParts = getZonedParts(nowMs, timeZone);

	// 3. Bare time-of-day (`"14:30"`, `"2:30pm"`, `"9am"`): today if ahead, otherwise tomorrow.
	const bareTime = parseTimeOfDay(trimmed);
	if (bareTime) {
		const todayParts = {
			year: nowParts.year,
			month: nowParts.month,
			day: nowParts.day,
			hour: bareTime.hour,
			minute: bareTime.minute,
			second: bareTime.second,
		};
		const todayEpoch = zonedPartsToEpochMs(todayParts, timeZone);

		// If the target wall-clock time is still ahead of the current wall-clock time today but
		// maps to a nonexistent DST spring-forward gap, fail loudly instead of silently rolling to tomorrow.
		const targetSecOfDay = bareTime.hour * 3600 + bareTime.minute * 60 + bareTime.second;
		const nowSecOfDay = nowParts.hour * 3600 + nowParts.minute * 60 + nowParts.second;
		if (todayEpoch === null && targetSecOfDay > nowSecOfDay) {
			requireValidZonedEpoch(todayParts, timeZone, raw);
		}

		if (todayEpoch !== null) {
			if (todayEpoch > nowMs) {
				return { epochMs: todayEpoch, rolledToTomorrow: false };
			}
			// During a DST fall-back repeated hour, check whether the second occurrence is still ahead today.
			const secondEpoch = findRepeatedZonedEpochMs(todayParts, todayEpoch, timeZone);
			if (secondEpoch !== null && secondEpoch > nowMs) {
				return { epochMs: secondEpoch, rolledToTomorrow: false };
			}
		}

		const tomorrow = addCalendarDays(nowParts.year, nowParts.month, nowParts.day, 1);
		const tomorrowEpoch = requireValidZonedEpoch(
			{
				year: tomorrow.year,
				month: tomorrow.month,
				day: tomorrow.day,
				hour: bareTime.hour,
				minute: bareTime.minute,
				second: bareTime.second,
			},
			timeZone,
			raw,
		);
		return { epochMs: tomorrowEpoch, rolledToTomorrow: true };
	}

	// 4. Relative day keywords: `today <time>`, `tomorrow <time>`, `[next] <weekday> [at] <time>`.
	const relativeDayMatch = trimmed.match(/^(today|tomorrow|(?:next\s+)?[a-z]+)\s+(?:at\s+)?(.+)$/i);
	if (relativeDayMatch) {
		const dayToken = relativeDayMatch[1]!.toLowerCase().replace(/\s+/g, " ");
		const tod = parseTimeOfDay(relativeDayMatch[2]!);
		if (tod) {
			if (dayToken === "today") {
				const todayParts = {
					year: nowParts.year,
					month: nowParts.month,
					day: nowParts.day,
					hour: tod.hour,
					minute: tod.minute,
					second: tod.second,
				};
				let epochMs = requireValidZonedEpoch(todayParts, timeZone, raw);
				if (epochMs <= nowMs) {
					const secondEpoch = findRepeatedZonedEpochMs(todayParts, epochMs, timeZone);
					if (secondEpoch !== null && secondEpoch > nowMs) {
						epochMs = secondEpoch;
					} else {
						throw new Error(
							`Target time "${raw}" (${formatTimestamp(epochMs, timeZone)}) has already passed today. Current time is ${formatTimestamp(nowMs, timeZone)}.`,
						);
					}
				}
				return { epochMs, rolledToTomorrow: false };
			}

			if (dayToken === "tomorrow") {
				const tomorrow = addCalendarDays(nowParts.year, nowParts.month, nowParts.day, 1);
				const epochMs = requireValidZonedEpoch(
					{
						year: tomorrow.year,
						month: tomorrow.month,
						day: tomorrow.day,
						hour: tod.hour,
						minute: tod.minute,
						second: tod.second,
					},
					timeZone,
					raw,
				);
				return { epochMs, rolledToTomorrow: false };
			}

			const hasNextPrefix = dayToken.startsWith("next ");
			const weekdayWord = hasNextPrefix ? dayToken.slice(5) : dayToken;
			const targetWeekday = WEEKDAY_MAP[weekdayWord];
			if (targetWeekday !== undefined) {
				let deltaDays = (targetWeekday - nowParts.weekday + 7) % 7;
				// If `"next <weekday>"` is specified on that same weekday, always advance a full week.
				if (deltaDays === 0 && hasNextPrefix) {
					deltaDays = 7;
				}
				const targetDate = addCalendarDays(nowParts.year, nowParts.month, nowParts.day, deltaDays);
				let epochMs = requireValidZonedEpoch(
					{
						year: targetDate.year,
						month: targetDate.month,
						day: targetDate.day,
						hour: tod.hour,
						minute: tod.minute,
						second: tod.second,
					},
					timeZone,
					raw,
				);
				// If the matching weekday is today but the clock time already passed, move to next week.
				if (epochMs <= nowMs) {
					const nextWeek = addCalendarDays(targetDate.year, targetDate.month, targetDate.day, 7);
					epochMs = requireValidZonedEpoch(
						{
							year: nextWeek.year,
							month: nextWeek.month,
							day: nextWeek.day,
							hour: tod.hour,
							minute: tod.minute,
							second: tod.second,
						},
						timeZone,
						raw,
					);
				}
				return { epochMs, rolledToTomorrow: false };
			}
		}
	}

	throw new Error(
		`Could not parse time "${raw}". Examples: "14:30", "2:30pm", "tomorrow 09:00", "mon 09:00", "2026-12-19 14:30", or ISO-8601 "2026-12-19T14:30:00+01:00".`,
	);
}

/**
 * Parse an `until` cutoff that accepts either a relative duration (`"2h"`, `"30m"`)
 * or an absolute time (`"18:00"`, `"tomorrow 09:00"`, ISO-8601).
 */
export function parseUntilTime(raw: string, nowMs: number, timeZone: string): number {
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new Error('`until` cannot be empty. Provide a duration (e.g. "2h") or time (e.g. "18:00").');
	}

	// Prefer duration parsing when the string has no colons/date separators and parses cleanly as a duration.
	if (!trimmed.includes(":") && !/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
		try {
			const durationMs = parseDuration(trimmed);
			return nowMs + durationMs;
		} catch {
			// Fall through to absolute time parsing (e.g. "9am", "tomorrow 9am").
		}
	}

	return parseAbsoluteTime(trimmed, nowMs, timeZone).epochMs;
}

/** Format a UTC offset in milliseconds as `"+01:00"` / `"-05:00"` / `"+00:00"`. */
export function formatUtcOffset(offsetMs: number): string {
	const sign = offsetMs >= 0 ? "+" : "-";
	const totalMinutes = Math.round(Math.abs(offsetMs) / 60_000);
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	return `${sign}${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

/**
 * Format an epoch timestamp as a readable wall-clock string with UTC offset and timezone.
 *
 * Examples:
 * - Full: `"2026-12-19 14:30:00 +01:00 (Europe/Berlin)"`
 * - Compact: `"2026-12-19 14:30:00 +01:00"`
 */
export function formatTimestamp(epochMs: number, timeZone: string, options?: { compact?: boolean }): string {
	const p = getZonedParts(epochMs, timeZone);
	const date = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
	const time = `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}:${String(p.second).padStart(2, "0")}`;
	const offset = formatUtcOffset(getTimezoneOffsetMs(epochMs, timeZone));
	if (options?.compact) {
		return `${date} ${time} ${offset}`;
	}
	return `${date} ${time} ${offset} (${timeZone})`;
}

/**
 * Format a duration in milliseconds into a crisp, human-readable string.
 *
 * Examples: `"500ms"`, `"45s"`, `"5m 12s"`, `"2h 30m"`, `"3d 4h"`.
 */
export function formatDuration(ms: number): string {
	const abs = Math.max(0, Math.round(Math.abs(ms)));
	if (abs < 1_000) return `${abs}ms`;

	const days = Math.floor(abs / 86_400_000);
	const hours = Math.floor((abs % 86_400_000) / 3_600_000);
	const minutes = Math.floor((abs % 3_600_000) / 60_000);
	const seconds = Math.floor((abs % 60_000) / 1_000);

	const parts: string[] = [];
	if (days > 0) parts.push(`${days}d`);
	if (hours > 0) parts.push(`${hours}h`);
	if (minutes > 0 && days === 0) parts.push(`${minutes}m`);
	if (seconds > 0 && days === 0 && hours === 0) parts.push(`${seconds}s`);

	return parts.length > 0 ? parts.join(" ") : "0s";
}

/** Format a countdown relative to `nowMs` (`"in 5m 12s"`, `"now"`, `"overdue by 3s"`). */
export function formatCountdown(targetMs: number, nowMs: number): string {
	const diff = targetMs - nowMs;
	if (Math.abs(diff) < 500) return "now";
	if (diff > 0) return `in ${formatDuration(diff)}`;
	return `overdue by ${formatDuration(-diff)}`;
}
