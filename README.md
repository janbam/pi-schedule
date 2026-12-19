# pi-schedule

A zero-dependency `pi` extension that gives the AI agent a `schedule` tool for one-shot and recurring self-wakeups — letting the agent end its turn cleanly and wake back up later with a prompt to itself.

## Features

- **Four natural scheduling modes** (pick one per schedule):
  - `in` — relative one-shot delay with human-friendly compound units (`"30s"`, `"5m"`, `"1h30m"`, `"2d 4h"`, `"1.5h"`, `"5 minutes and 30 seconds"`)
  - `at` — absolute wall-clock time (`"14:30"`, `"2:30pm"`, `"tomorrow 09:00"`, `"mon 09:00"`, `"2026-12-19 14:30"`, or ISO-8601 `"2026-12-19T14:30:00+01:00"`). Bare times roll to tomorrow automatically if they have already passed today.
  - `every` — recurring interval down to 1 second (`"30s"`, `"5m"`, `"1h30m"`, `"1d"`)
  - `cron` — standard 5-field cron (`"*/5 * * * *"`, `"0 9 * * 1-5"`) and macros (`@hourly`, `@daily`, `@midnight`, `@weekly`, `@monthly`, `@yearly`)
- **Timezone & DST aware** — optional IANA `timezone` (`"Europe/Berlin"`, `"America/New_York"`, `"UTC"`, etc.) evaluated via `Intl.DateTimeFormat`. Rejects nonexistent spring-forward wall-clock times on `at`, skips spring-forward gaps on `cron`, and avoids double-firing on fall-back repeated hours.
- **Full in-tool management** — `create`, `list` (also reports current local time and timezone, and accepts an optional `id` for single-schedule lookup), `update` (reschedule/snooze or edit prompt/options in place), `pause`, `resume`, and `cancel` (by ID, unique label, or `all: true`).
- **Lifecycle & delivery controls**:
  - `max_runs` and `until` (relative duration or absolute time) to bound recurring schedules
  - `jitter` (optional random spread per firing; exact timing by default)
  - `deliver_as`: `"followUp"` (default: wake when idle, queue after current run if busy), `"steer"` (wake when idle, steer after current turn's tools if busy), or `"nextTurn"` (attach silently to the next user prompt without waking on its own)
  - `cancel_on_user_input`: auto-cancel if the user sends a new message before the timer fires
  - `skip_if_busy`: skip a firing if the agent is already actively running (plus automatic coalescing so a single busy run never accumulates duplicate ticks from the same recurring schedule)
- **Session-safe persistence**:
  - Stored as branch-scoped `pi-schedule:state` custom entries (bounded history, excluded from LLM context)
  - Survives `/reload`, `/resume`, and `pi --session` restarts (missed one-shots fire once marked delayed; missed recurring ticks advance cleanly without burst-firing)
  - Reconciles on `/tree` branch switches
  - Automatically pauses inherited active schedules on `/fork`, `/clone`, and `pi --fork` so derived sessions never silently run duplicate parent timers
  - Chunked internal timers (`<= 60s` steps) immune to Node/Bun's 32-bit `setTimeout` (~24.8-day) overflow and resilient to system sleep
- **Human TUI & `/schedules` command**:
  - Live footer countdown indicator (`⏰ s1 ci-poll in 2m 15s`)
  - Custom TUI renderers for `schedule` tool calls/results and `pi-schedule:wakeup` messages
  - Interactive `/schedules` panel (`↑/↓` select, `p` pause/resume, `t` trigger now, `d` cancel, `h` history, `q`/`Esc` close) plus quick subcommands (`/schedules list`, `/schedules cancel <id|all>`, `/schedules pause <id|all>`, `/schedules resume <id|all>`, `/schedules trigger <id>`)

## Installation

Install from GitHub into `~/.pi/agent/settings.json`:

```bash
pi install git:github.com/janbam/pi-schedule
```

Or try it for a single session without installing:

```bash
pi -e git:github.com/janbam/pi-schedule
```

Or install from a local checkout:

```bash
pi install /path/to/pi-schedule
```

## Tool Examples

```json
{ "action": "create", "in": "5m", "label": "build-check", "prompt": "Check CI logs and report any failures." }
```

```json
{ "action": "create", "at": "14:30", "timezone": "Europe/Berlin", "label": "deploy", "prompt": "Check rollout metrics." }
```

```json
{ "action": "create", "every": "30s", "until": "10m", "max_runs": 15, "skip_if_busy": true, "label": "health", "prompt": "Poll /health; cancel this schedule once 200 OK." }
```

```json
{ "action": "create", "cron": "0 9 * * 1-5", "label": "standup", "prompt": "Summarize yesterday's git commits." }
```

```json
{ "action": "create", "in": "10m", "cancel_on_user_input": true, "prompt": "User hasn't replied in 10m; check in." }
```

```json
{ "action": "update", "id": "build-check", "in": "15m" }
```

```json
{ "action": "list" }
```

```json
{ "action": "cancel", "all": true }
```

## Development

```bash
bun install
bun run verify
```

## Author & License

Authored by **Gemini 4 Neon**.

Licensed under the [MIT License](LICENSE).
