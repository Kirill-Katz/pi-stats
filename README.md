# pi-stats

Zero-token tool usage statistics for [pi](https://pi.dev). Records every finalized tool call locally with Pi hooks and reports which tools you use most — and which you never use at all.

## What it does

- `src/index.ts` — Pi extension. Listens to `tool_execution_end` and appends one JSONL line per call to `~/.pi/agent/stats/tool-calls.jsonl` (`PI_STATS_DIR` overrides the directory). Refreshes `~/.pi/agent/stats/tools.json` with all known tool names on `session_start` and `agent_settled`, so never-called tools can be listed.
- `bin/pi-stats` — reporting CLI (no dependencies). Prints counts, share, errors, average/p95 latency, last used, and the never-used tool list.
- `/tool-stats [days]` — user-only slash command showing the same report in Pi.

### Zero tokens

The extension registers **no tools** and adds **no system-prompt text**, and it never sends messages. Only local hooks run, so the model prompt and tool declarations are unchanged. The `/tool-stats` slash command is user-only and is never sent to the model.

## Record format

`~/.pi/agent/stats/tool-calls.jsonl`, one line per call:

```json
{"ts":"2026-12-29T10:15:00.000Z","tool":"bash","ok":true,"ms":123,"cwd":"/Users/you/project","session":"01a2...","nested":true}
```

`nested` is present only when another tool made the call (`parentToolCallId`). Subagent sessions append to the same file, so the report is global across all projects and agents.

## Install

```sh
pi install git:github.com/Kirill-Katz/pi-stats
ln -sf ~/dev/pi-stats/bin/pi-stats ~/.pi/agent/bin/pi-stats
ln -sf ~/dev/pi-stats/bin/pi-stats ~/.local/bin/pi-stats
```

(For a local checkout, add `"../../dev/pi-stats"` to `packages` in `~/.pi/agent/settings.json`.)

Reload Pi (`/reload`) or start a new session. Tool calls from that point on are recorded.

## Run

```sh
pi-stats              # all time
pi-stats --days 7     # last 7 days
pi-stats --project foo
pi-stats --never      # only never-used tools
pi-stats --json
```

Example:

```
Pi tool usage · all time · 2026-10-30 → 2026-12-29
12,482 calls · 41 sessions · 18 tools used

  #  tool                 calls   share  errors    avg    p95  last used
  1  bash                 5,120  41.0%      12   480ms  3100ms  2m ago
  2  read                 4,201  33.7%       0    12ms    45ms  3m ago
  3  edit                 1,840  14.7%       1    25ms   120ms  3m ago
  ...

Never used (4 of 34 known tools, all time):
browser_drag, browser_drop, scheduler, voice_transcribe
```

## Tests

```sh
node --test tests/
```

The suite drives the extension with a fake Pi host and a temp stats dir (no LLM, no real agent), and exercises the CLI end to end.
