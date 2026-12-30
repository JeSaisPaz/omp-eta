---
name: eta
description: >-
  Calculate an evidence-grounded ETA, critical path, concise task table, and
  ultra-minimal inline SVG Gantt timeline from measured completed work. Use when
  the user asks for an ETA, progress timeline, critical path, or invokes
  /skill:eta.
license: LicenseRef-MITNC-1.0
compatibility: Requires Bun (bundled with Oh My Pi) and git (optional, for repo history evidence).
---

# ETA & Critical Path

Use `<skill-dir>/scripts/eta.ts` (via `bun`) to measure completed work, compute the critical path, and render the inline SVG Gantt timeline and Markdown table.

## Anti-Hallucination Rules

- **Never invent durations or timestamps.** Every `done` task must come from `.omp/eta-log.jsonl` or include explicit `measuredSec` + non-empty `evidence` (e.g. `git:a1b2c3`, `mtime:src/a.ts`, `user:reported`).
- **Never compute CPM, ETA ranges, or SVG coordinates by hand.** Always run `scripts/eta.ts render`.
- **Never disguise unknown scope.** Mark incomparable or unanchored tasks `"unknown": true`. On a cold start (0 measured tasks), keep the script's uncalibrated unit output (`u`) and ask to record or import at least 1 real measurement.
- **No silent repo noise.** The script writes to `<repoRoot>/.omp/eta-log.jsonl` and adds it to `.git/info/exclude` without touching `.gitignore`.

## Commands

Resolve `ETA` to `<skill-dir>/scripts/eta.ts`:

```bash
# Track live agent tasks
bun "$ETA" start T1 "Implement parser" --size M --tag code
bun "$ETA" done T1 --note "tests green"

# Record externally measured work (duration + evidence required)
bun "$ETA" record T0 "Scaffold API" --duration 12m --evidence "user:reported" --size S --tag code

# Import inter-commit deltas from git history (idempotent; skips idle gaps > 8h)
bun "$ETA" import-git --since "2 days ago" --limit 20 --max-gap 8h --size M --tag code

# Inspect active and recently completed log entries
bun "$ETA" log --limit 15

# Render inline SVG + completion time + auto-graph-safe Markdown table
# Add --tz <IANA> for the user's timezone and --workers 1 for sequential runs
bun "$ETA" render --plan plan.json --tz Europe/Brussels --format both
```

`render` also accepts plan JSON on stdin.

## Minimal Plan JSON

```json
{
  "title": "Auth refactor",
  "tasks": [
    { "id": "T1", "title": "Token schema", "status": "done", "size": "S", "tag": "code" },
    { "id": "T2", "title": "Refresh flow", "status": "in_progress", "deps": ["T1"], "size": "M", "tag": "code" },
    { "id": "T3", "title": "Docs update", "status": "pending", "deps": ["T1"], "size": "S", "tag": "docs" },
    { "id": "T4", "title": "Legacy migration", "status": "pending", "deps": ["T2"], "size": "L", "unknown": true }
  ]
}
```

- `status`: `"done" | "in_progress" | "pending"`
- `size` (optional, default `"M"`): `"S"` (1), `"M"` (2), `"L"` (4), `"XL"` (8)
- `tag` (optional): category label; matches category pace when ≥ 2 measured samples share the tag
- `measuredSec` + `evidence`: required for `done` tasks not already in `.omp/eta-log.jsonl`
- `elapsedSec` + `evidence`: optional for `in_progress` tasks without an active `start` event
- `--tz <IANA>`: user's IANA timezone (e.g. `Europe/Brussels`, `America/Los_Angeles`, `UTC`) for completion clock time; always pass it whenever it may differ from the host OS timezone (defaults to local machine timezone)
- `--workers N`: constrains parallel independent tasks to `N` workers (use `--workers 1` for sequential work)

## Output Rules

1. Paste the script's ```` ```svg ```` block, estimated completion line (in the user's timezone), and Markdown table **verbatim**.
2. Do **not** narrate or restate bars, percentages, or durations already shown in the SVG and table.
3. Add at most 1–2 concise lines noting blockers, overruns, or `unknown` tasks that need measurement.
