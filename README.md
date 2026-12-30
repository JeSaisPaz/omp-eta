# omp-eta

Lightweight, zero-dependency **ETA, critical-path calculator, and ultra-minimal inline SVG Gantt timeline** skill for [Oh My Pi](https://github.com/can1357/oh-my-pi).

It separates LLM judgment (breaking down tasks, dependencies, and relative `S/M/L/XL` sizes) from deterministic timing math (real timestamps, CPM critical path, uncertainty bounds, and theme-native SVG rendering) so the agent cannot hallucinate durations or timelines.

## Anti-Hallucination Guarantees

- **No invented clock times:** On a cold start with 0 measured tasks, `omp-eta` switches to uncalibrated units (`u`) rather than guessing minutes or hours.
- **Evidence required:** `done` tasks outside `.omp/eta-log.jsonl` must provide both `measuredSec > 0` and non-empty `evidence` (or come from `start`/`done`, `record --evidence`, or `import-git`).
- **Explicit uncertainty:** Spread comes from empirical pace quantiles (`n=1` → wide `0.5×–2×`, `n=2–3` → min/median/max, `n≥4` → P25/P50/P75), with category matching when ≥ 2 samples share a `tag`. Incomparable tasks marked `unknown` render as dashed hollow bars with `?`.
- **Clean git repos:** Persistent velocity lives in `<repoRoot>/.omp/eta-log.jsonl`, automatically added to `.git/info/exclude` without touching `.gitignore`.
- **Oh My Pi native:** SVGs use only theme CSS variables (`var(--fg)`, `--muted`, `--border`, `--surface`, `--accent`, `--success`, `--warning`, `--error`), no painted background, and no scripts/animations. Markdown table `Estimate` cells start with provenance keywords (`measured`, `extrap`, `unknown`) so OMP's `autoGraph` does not emit a duplicate chart underneath.

## Install

### As an Oh My Pi plugin

```bash
omp plugin install 'github:JeSaisPaz/omp-eta'
```

### Manual skill copy

Copy `skills/eta` into any OMP skill root:

- Global (all projects): `~/.omp/agent/skills/eta`
- Project-local: `.omp/skills/eta` or `.agents/skills/eta`

Requires Bun (bundled with Oh My Pi) and optionally `git` for `import-git`.

## Usage

Invoke on demand inside Oh My Pi with `/skill:eta`, or run the script directly:

```bash
ETA=skills/eta/scripts/eta.ts

# Track live tasks
bun "$ETA" start T1 "Implement parser" --size M --tag code
bun "$ETA" done T1 --note "tests pass"

# Record measured work with explicit evidence
bun "$ETA" record T0 "Scaffold CLI" --duration 12m --evidence "user:reported" --size S --tag code

# Import inter-commit deltas from git history (idempotent; skips idle gaps > 8h)
bun "$ETA" import-git --since "2 days ago" --limit 20 --max-gap 8h --size M --tag code

# Inspect active and completed entries
bun "$ETA" log

# Render SVG Gantt + completion time in your timezone + Markdown table
bun "$ETA" render --plan plan.json --tz Europe/Brussels --format both
bun "$ETA" render --plan plan.json --workers 1 --format both
```

Completion times are shown in your local timezone by default, or in any IANA timezone passed via `--tz <IANA>` (e.g. `Europe/Brussels`, `America/Los_Angeles`, `UTC`).

### Visual Encoding

- **Green solid (`--success`)**: measured completed work (and elapsed segment left of `NOW` for in-progress tasks)
- **Red solid (`--error`)**: critical-path remaining task
- **Blue/accent solid (`--accent`)**: non-critical parallel/queued remaining task
- **Dashed hollow (`--warning` / `--error` border)**: `unknown` / unanchored scope (`?`)

## Test

```bash
bun test
```

## License

Licensed under the **MIT + NO CLAUDE License (MITNC-1.0)** (`SPDX-License-Identifier: LicenseRef-MITNC-1.0`). See [`LICENSE`](./LICENSE) for the full text.
