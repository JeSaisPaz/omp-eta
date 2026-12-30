// SPDX-License-Identifier: LicenseRef-MITNC-1.0
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildSchedule,
	computePaceStats,
	finishTask,
	importGit,
	indexLog,
	parseDuration,
	readLog,
	recordTask,
	renderCompletionSummary,
	renderMarkdownTable,
	renderSvg,
	startTask,
	formatClockRange,
	type LogEvent,
	type PlanInput,
} from "../skills/eta/scripts/eta";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const ETA_SCRIPT = path.join(REPO_ROOT, "skills", "eta", "scripts", "eta.ts");

function withTempDir(fn: (dir: string) => void): void {
	const dir = mkdtempSync(path.join(os.tmpdir(), "omp-eta-test-"));
	try {
		fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function initGitRepo(dir: string): void {
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
}

function commitAt(dir: string, filename: string, content: string, message: string, isoDate: string): string {
	writeFileSync(path.join(dir, filename), content, "utf8");
	execFileSync("git", ["add", filename], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", message], {
		cwd: dir,
		stdio: "ignore",
		env: {
			...process.env,
			GIT_AUTHOR_DATE: isoDate,
			GIT_COMMITTER_DATE: isoDate,
		},
	});
	return execFileSync("git", ["rev-parse", "--short=7", "HEAD"], {
		cwd: dir,
		encoding: "utf8",
	}).trim();
}

describe("log persistence and .git/info/exclude", () => {
	test("start -> done records real elapsed duration and updates .git/info/exclude without touching .gitignore", () => {
		withTempDir(dir => {
			initGitRepo(dir);
			const logPath = path.join(dir, ".omp", "eta-log.jsonl");
			const t0 = Date.parse("2026-12-30T10:00:00Z");
			const t1 = t0 + 15 * 60 * 1000;

			startTask(logPath, { id: "T1", title: "Write parser", size: "M", tag: "code", nowMs: t0 }, dir);
			const done = finishTask(logPath, { id: "T1", note: "tests green", nowMs: t1 }, dir);

			expect(done.durationSec).toBe(900);
			expect(done.size).toBe("M");
			expect(done.tag).toBe("code");
			expect(done.evidence).toContain("log:start->done");

			const excludePath = path.join(dir, ".git", "info", "exclude");
			expect(existsSync(excludePath)).toBe(true);
			const excludeLines = readFileSync(excludePath, "utf8")
				.split(/\r?\n/)
				.map(l => l.trim());
			expect(excludeLines.filter(l => l === ".omp/eta-log.jsonl").length).toBe(1);
			expect(existsSync(path.join(dir, ".gitignore"))).toBe(false);

			const events = readLog(logPath);
			expect(events.length).toBe(2);
			const idx = indexLog(events);
			expect(idx.activeStarts.size).toBe(0);
			expect(idx.doneById.get("T1")?.durationSec).toBe(900);
		});
	});

	test("done rejects unstarted task and record rejects missing/empty evidence", () => {
		withTempDir(dir => {
			const logPath = path.join(dir, ".omp", "eta-log.jsonl");
			expect(() => finishTask(logPath, { id: "NOPE" }, dir)).toThrow(/No active start event/);
			expect(() =>
				recordTask(logPath, { id: "T1", title: "Task", durationSec: 600, evidence: "   " }, dir),
			).toThrow(/evidence/i);
			expect(() =>
				recordTask(logPath, { id: "T1", title: "Task", durationSec: 0, evidence: "user:reported" }, dir),
			).toThrow(/> 0/);
		});
	});

	test("parseDuration handles compound units and rejects invalid input", () => {
		expect(parseDuration("45s")).toBe(45);
		expect(parseDuration("12m")).toBe(720);
		expect(parseDuration("1h30m")).toBe(5400);
		expect(parseDuration("2.5h")).toBe(9000);
		expect(parseDuration("1d")).toBe(86400);
		expect(parseDuration("120")).toBe(120);
		expect(() => parseDuration("abc")).toThrow();
		expect(() => parseDuration("0m")).toThrow();
	});
});

describe("import-git", () => {
	test("imports real inter-commit deltas, skips first commit and idle gaps, and is idempotent", () => {
		withTempDir(dir => {
			initGitRepo(dir);
			commitAt(dir, "a.txt", "1", "Initial commit", "2026-12-28T09:00:00Z");
			const sha2 = commitAt(dir, "b.txt", "2", "Add parser", "2026-12-28T09:20:00Z");
			const sha3 = commitAt(dir, "c.txt", "3", "Add tests", "2026-12-28T10:00:00Z");
			// 24h idle gap -> skipped
			commitAt(dir, "d.txt", "4", "Next day work", "2026-12-29T10:00:00Z");
			const sha5 = commitAt(dir, "e.txt", "5", "Fix bug", "2026-12-29T10:15:00Z");

			const logPath = path.join(dir, ".omp", "eta-log.jsonl");
			const first = importGit(logPath, { maxGapSec: 8 * 3600, size: "M", tag: "code" }, dir);
			expect(first.imported).toBe(3);
			expect(first.skippedIdleGaps).toBe(1);
			expect(first.skippedExisting).toBe(0);

			const done = indexLog(readLog(logPath)).doneById;
			expect(done.get(`git:${sha2}`)?.durationSec).toBe(20 * 60);
			expect(done.get(`git:${sha3}`)?.durationSec).toBe(40 * 60);
			expect(done.get(`git:${sha5}`)?.durationSec).toBe(15 * 60);
			expect(done.get(`git:${sha2}`)?.evidence).toBe(`git:${sha2}`);

			// Re-run is idempotent
			const second = importGit(logPath, { maxGapSec: 8 * 3600, size: "M", tag: "code" }, dir);
			expect(second.imported).toBe(0);
			expect(second.skippedIdleGaps).toBe(1);
			expect(second.skippedExisting).toBe(3);
		});
	});
});

describe("anti-hallucination guards", () => {
	test("rejects done tasks without log or evidence", () => {
		const plan: PlanInput = {
			tasks: [{ id: "T1", title: "Done without proof", status: "done" }],
		};
		expect(() => buildSchedule(plan, [])).toThrow(/evidence/i);

		const planNoEv: PlanInput = {
			tasks: [{ id: "T1", title: "Done without ev", status: "done", measuredSec: 300 }],
		};
		expect(() => buildSchedule(planNoEv, [])).toThrow(/evidence/i);
	});

	test("rejects empty plan, duplicate ids, unknown deps, and cycles", () => {
		expect(() => buildSchedule({ tasks: [] })).toThrow(/non-empty/);
		expect(() =>
			buildSchedule({
				tasks: [
					{ id: "T1", title: "A", status: "pending" },
					{ id: "T1", title: "B", status: "pending" },
				],
			}),
		).toThrow(/Duplicate/);
		expect(() =>
			buildSchedule({
				tasks: [{ id: "T1", title: "A", status: "pending", deps: ["MISSING"] }],
			}),
		).toThrow(/unknown task id/i);
		expect(() =>
			buildSchedule({
				tasks: [
					{ id: "T1", title: "A", status: "pending", deps: ["T2"] },
					{ id: "T2", title: "B", status: "pending", deps: ["T1"] },
				],
			}),
		).toThrow(/cycle/i);
	});

	test("cold start (0 measured tasks) switches to unitMode='units' with zero fabricated clock times", () => {
		const plan: PlanInput = {
			tasks: [
				{ id: "T1", title: "Design", status: "pending", size: "S" },
				{ id: "T2", title: "Build", status: "pending", size: "L", deps: ["T1"] },
			],
		};
		const sched = buildSchedule(plan, []);
		expect(sched.unitMode).toBe("units");
		expect(sched.makespanExp).toBe(5);
		expect(sched.counts.unknown).toBe(2);
		expect(sched.tasks.every(t => t.provenance === "unknown")).toBe(true);

		const svg = renderSvg(sched);
		expect(svg).toContain("uncalibrated");
		expect(svg).toContain("5u");
		expect(svg).not.toMatch(/ETA:\s*\d+[smhd]/);

		const md = renderMarkdownTable(sched);
		expect(md).toContain("unknown · ");
		expect(md).toContain("u?");
	});
});

describe("calibration math", () => {
	test("n=1 uses wide 0.5x–2x bounds; n=3 uses min/med/max; n>=4 uses P25/P50/P75", () => {
		const s1 = computePaceStats([100])!;
		expect(s1.low).toBe(50);
		expect(s1.exp).toBe(100);
		expect(s1.high).toBe(200);
		expect(s1.wide).toBe(true);

		const s3 = computePaceStats([100, 300, 200])!;
		expect(s3.low).toBe(100);
		expect(s3.exp).toBe(200);
		expect(s3.high).toBe(300);
		expect(s3.wide).toBe(false);

		const s5 = computePaceStats([100, 200, 300, 400, 500])!;
		expect(s5.low).toBe(200);
		expect(s5.exp).toBe(300);
		expect(s5.high).toBe(400);
	});

	test("uses tag-matched pace when >=2 samples match and falls back to global when <2", () => {
		const logEvents: LogEvent[] = [
			{ type: "done", id: "c1", title: "C1", ts: 1, durationSec: 200, size: "M", tag: "code", evidence: "log" },
			{ type: "done", id: "c2", title: "C2", ts: 2, durationSec: 400, size: "M", tag: "code", evidence: "log" },
			{ type: "done", id: "d1", title: "D1", ts: 3, durationSec: 2000, size: "M", tag: "docs", evidence: "log" },
		];
		const plan: PlanInput = {
			tasks: [
				{ id: "T1", title: "Code task", status: "pending", size: "M", tag: "code" },
				{ id: "T2", title: "Docs task", status: "pending", size: "M", tag: "docs" },
			],
		};
		const sched = buildSchedule(plan, logEvents);
		const t1 = sched.tasks.find(t => t.id === "T1")!;
		const t2 = sched.tasks.find(t => t.id === "T2")!;
		// code has 2 samples -> paces [100, 200] -> exp 150 * 2 = 300
		expect(t1.basisNote).toBe("tag=code, n=2");
		expect(t1.estExp).toBe(300);
		// docs has only 1 sample -> fallback to global [100, 200, 1000] -> exp 200 * 2 = 400
		expect(t2.basisNote).toBe("n=3");
		expect(t2.estExp).toBe(400);
	});

	test("in_progress subtracts elapsed time and flags overrun without claiming 0s remaining", () => {
		const t0 = Date.parse("2026-12-30T10:00:00Z");
		const logEvents: LogEvent[] = [
			{ type: "done", id: "d1", title: "Base", ts: t0, durationSec: 600, size: "M", evidence: "log" },
			{ type: "start", id: "active", title: "Underway", ts: t0 + 1000, size: "M" },
			{ type: "start", id: "late", title: "Overrunning", ts: t0 - 1200 * 1000, size: "M" },
		];
		const nowMs = t0 + 201 * 1000;
		const sched = buildSchedule(
			{
				tasks: [
					{ id: "active", title: "Underway", status: "in_progress", size: "M" },
					{ id: "late", title: "Overrunning", status: "in_progress", size: "M" },
				],
			},
			logEvents,
			{ nowMs },
		);
		const active = sched.tasks.find(t => t.id === "active")!;
		const late = sched.tasks.find(t => t.id === "late")!;
		// estExp = 600, elapsed = 200 -> remExp = 400
		expect(active.overrun).toBe(false);
		expect(active.elapsedSec).toBe(200);
		expect(active.remExp).toBe(400);

		expect(late.overrun).toBe(true);
		expect(late.remExp).toBeGreaterThan(0);
		expect(late.remLow).toBeGreaterThan(0);
		expect(late.remHigh).toBeGreaterThan(late.remExp);
		const md = renderMarkdownTable(sched);
		expect(md).toContain("overrun");
	});
});

describe("CPM and worker scheduling", () => {
	test("diamond DAG picks critical path and tracks branch dominance swaps for low/exp/high", () => {
		// Global samples: tag=fast has [20, 40, 200]? Better: use two tags with different spread.
		// fast: paces [50, 150, 250] (med 150) -> M(w=2) = [100, 300, 500]
		// steady: paces [100, 100, 100] -> widened [75, 100, 140]? Wait, give explicit values:
		// steady: paces [190, 200, 210] (med 200) -> M(w=2) = [380, 400, 420]
		// On parallel branches:
		//   low: max(100, 380) = 380 (steady dominates!)
		//   exp: max(300, 400) = 400 (steady critical!)
		//   high: max(500, 420) = 500 (fast dominates!)
		const logEvents: LogEvent[] = [
			{ type: "done", id: "f1", title: "f1", ts: 1, durationSec: 100, size: "M", tag: "fast", evidence: "log" },
			{ type: "done", id: "f2", title: "f2", ts: 2, durationSec: 300, size: "M", tag: "fast", evidence: "log" },
			{ type: "done", id: "f3", title: "f3", ts: 3, durationSec: 500, size: "M", tag: "fast", evidence: "log" },
			{ type: "done", id: "s1", title: "s1", ts: 4, durationSec: 380, size: "M", tag: "steady", evidence: "log" },
			{ type: "done", id: "s2", title: "s2", ts: 5, durationSec: 400, size: "M", tag: "steady", evidence: "log" },
			{ type: "done", id: "s3", title: "s3", ts: 6, durationSec: 420, size: "M", tag: "steady", evidence: "log" },
		];
		const plan: PlanInput = {
			tasks: [
				{ id: "A", title: "Fast branch", status: "pending", size: "M", tag: "fast" },
				{ id: "B", title: "Steady branch", status: "pending", size: "M", tag: "steady" },
				{ id: "C", title: "Merge", status: "pending", deps: ["A", "B"], size: "S", tag: "steady" },
			],
		};

		const parallel = buildSchedule(plan, logEvents);
		expect(parallel.criticalChain).toEqual(["B", "C"]);
		expect(parallel.makespanLow).toBe(380 + 190);
		expect(parallel.makespanExp).toBe(400 + 200);
		expect(parallel.makespanHigh).toBe(500 + 210);
		expect(parallel.tasks.find(t => t.id === "A")!.isCritical).toBe(false);
		expect(parallel.tasks.find(t => t.id === "B")!.isCritical).toBe(true);
		expect(parallel.tasks.find(t => t.id === "C")!.isCritical).toBe(true);

		// With --workers 1, tasks run sequentially -> sum of all three durations
		const seq = buildSchedule(plan, logEvents, { workers: 1 });
		expect(seq.makespanLow).toBe(100 + 380 + 190);
		expect(seq.makespanExp).toBe(300 + 400 + 200);
		expect(seq.makespanHigh).toBe(500 + 420 + 210);
		expect(seq.tasks.find(t => t.id === "A")!.schedStart).toBeGreaterThanOrEqual(400);
	});
});

describe("SVG, Markdown, and CLI compliance", () => {
	test("emits theme-native, escaped, background-free SVG and matching auto-graph-safe Markdown table", () => {
		const t0 = Date.parse("2026-12-30T15:00:00Z");
		const logEvents: LogEvent[] = [
			{ type: "done", id: "T1", title: "Init <core> & \"cfg\"", ts: t0 - 300_000, durationSec: 300, size: "S", evidence: "git:abc1234" },
			{ type: "done", id: "T2", title: "API > v1", ts: t0, durationSec: 600, size: "M", evidence: "log:start->done" },
		];
		const plan: PlanInput = {
			title: "Release <v2>",
			tasks: [
				{ id: "T1", title: "Init <core> & \"cfg\"", status: "done", size: "S" },
				{ id: "T2", title: "API > v1", status: "done", deps: ["T1"], size: "M" },
				{ id: "T3", title: "Parallel docs", status: "pending", deps: ["T1"], size: "S" },
				{ id: "T4", title: "Critical auth", status: "pending", deps: ["T2"], size: "M" },
				{ id: "T5", title: "Unknown migration", status: "pending", deps: ["T4"], size: "L", unknown: true },
			],
		};
		const sched = buildSchedule(plan, logEvents, { nowMs: t0 });
		const svg = renderSvg(sched);
		const md = renderMarkdownTable(sched);

		// Valid viewBox <= 1000
		const vb = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
		expect(vb).not.toBeNull();
		const vbW = Number(vb![1]);
		const vbH = Number(vb![2]);
		expect(vbW).toBeLessThanOrEqual(1000);

		// XML escaping
		expect(svg).toContain("&lt;core&gt; &amp; &quot;cfg&quot;");
		expect(svg).toContain("API &gt; v1");

		// Zero hardcoded hex or rgb colors
		expect(svg).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
		expect(svg).not.toMatch(/\brgba?\(/i);

		// Zero scripts, animations, foreignObject, or external href
		expect(svg).not.toMatch(/<(?:script|animate|foreignObject)\b/i);
		expect(svg).not.toMatch(/\bhref=/i);

		// Zero full-canvas background rect
		expect(svg).not.toContain(`width="${vbW}" height="${vbH}"`);

		// Dashed stroke present for unknown bar
		expect(svg).toContain('stroke-dasharray="5 3"');

		// Table Estimate cells start with provenance keywords & match SVG ordering
		const dataRows = md.split("\n").slice(2);
		expect(dataRows.length).toBe(5);
		for (const row of dataRows) {
			const cols = row.split("|").map(c => c.trim());
			expect(cols[4]).toMatch(/^(measured|extrap|unknown) · /);
		}
		expect(dataRows[0]).toContain("T1 ");
		expect(dataRows[1]).toContain("T2 ");
		expect(dataRows[2]).toContain("T4 ");
		expect(dataRows[3]).toContain("T3 ");
		expect(dataRows[4]).toContain("T5 ");
	});

	test("CLI runs end-to-end via stdin plan JSON with --tz", () => {
		withTempDir(dir => {
			const logPath = path.join(dir, "eta.jsonl");
			execFileSync(
				"bun",
				[ETA_SCRIPT, "record", "T0", "Setup", "--duration", "10m", "--evidence", "user:reported", "--size", "M", "--log", logPath],
				{ cwd: dir },
			);
			const planJson = JSON.stringify({
				tasks: [
					{ id: "T0", title: "Setup", status: "done", size: "M" },
					{ id: "T1", title: "Feature", status: "pending", deps: ["T0"], size: "M" },
				],
			});
			const out = execFileSync(
				"bun",
				[ETA_SCRIPT, "render", "--log", logPath, "--now", "2026-12-30T15:30:00Z", "--tz", "Europe/Brussels", "--format", "both"],
				{
					cwd: dir,
					input: planJson,
					encoding: "utf8",
				},
			);
			expect(out).toContain("```svg\n<svg ");
			expect(out).toContain("est. 16:40 CET");
			expect(out).toContain("**Estimated completion:** 16:35–16:50 CET (~16:40 CET, `Europe/Brussels`)");
			expect(out).toContain("| Task | State | Path | Estimate | Deps |");
		});
	});
});

describe("timezone-aware completion time", () => {
	test("renders exact local clock times for Europe/Brussels (CET) and America/Los_Angeles (PST)", () => {
		const nowMs = Date.parse("2026-12-30T15:30:00Z");
		const logEvents: LogEvent[] = [
			{ type: "done", id: "T0", title: "Base", ts: nowMs - 600_000, durationSec: 600, size: "M", evidence: "log" },
		];
		const plan: PlanInput = {
			tasks: [
				{ id: "T0", title: "Base", status: "done", size: "M" },
				{ id: "T1", title: "Next", status: "pending", deps: ["T0"], size: "M" },
			],
		};

		const brussels = buildSchedule(plan, logEvents, { nowMs, timeZone: "Europe/Brussels" });
		expect(brussels.timeZone).toBe("Europe/Brussels");
		expect(brussels.timeZoneShort).toBe("CET");
		expect(brussels.etaClockLow).toBe("16:35 CET");
		expect(brussels.etaClockExp).toBe("16:40 CET");
		expect(brussels.etaClockHigh).toBe("16:50 CET");
		expect(renderSvg(brussels)).toContain("est. 16:40 CET");
		expect(renderCompletionSummary(brussels)).toBe(
			"**Estimated completion:** 16:35–16:50 CET (~16:40 CET, `Europe/Brussels`) · **Remaining:** 5–20m (~10m)",
		);

		const la = buildSchedule(plan, logEvents, { nowMs, timeZone: "America/Los_Angeles" });
		expect(la.timeZone).toBe("America/Los_Angeles");
		expect(la.timeZoneShort).toBe("PST");
		expect(la.etaClockLow).toBe("07:35 PST");
		expect(la.etaClockExp).toBe("07:40 PST");
		expect(la.etaClockHigh).toBe("07:50 PST");
		expect(renderSvg(la)).toContain("est. 07:40 PST");
		expect(renderCompletionSummary(la)).toContain("07:35–07:50 PST (~07:40 PST, `America/Los_Angeles`)");
	});

	test("handles cross-midnight rollover with 00:xx (never 24:xx)", () => {
		const nowMs = Date.parse("2026-12-30T23:30:00Z");
		const logEvents: LogEvent[] = [
			{ type: "done", id: "T0", title: "Base", ts: nowMs - 2700_000, durationSec: 2700, size: "M", evidence: "log" },
		];
		const plan: PlanInput = {
			tasks: [
				{ id: "T0", title: "Base", status: "done", size: "M" },
				{ id: "T1", title: "Midnight task", status: "pending", deps: ["T0"], size: "M" },
			],
		};
		const sched = buildSchedule(plan, logEvents, { nowMs, timeZone: "UTC" });
		expect(sched.etaClockExp).toBe("Dec 31 00:15 UTC");
		expect(sched.etaClockExp).not.toContain("24:");
		expect(formatClockRange(nowMs, 15 * 60, 45 * 60, "UTC")).toBe("Dec 30 23:45–Dec 31 00:15 UTC");
	});

	test("rejects invalid --tz timezone", () => {
		const plan: PlanInput = {
			tasks: [{ id: "T1", title: "Task", status: "pending" }],
		};
		expect(() => buildSchedule(plan, [], { timeZone: "Not/AZone" })).toThrow(/Invalid --tz timezone/);
	});

	test("cold start leaves etaClockExp undefined and avoids fabricating clock times", () => {
		const plan: PlanInput = {
			tasks: [{ id: "T1", title: "Task", status: "pending", size: "M" }],
		};
		const sched = buildSchedule(plan, [], { timeZone: "Europe/Brussels" });
		expect(sched.unitMode).toBe("units");
		expect(sched.etaClockLow).toBeUndefined();
		expect(sched.etaClockExp).toBeUndefined();
		expect(sched.etaClockHigh).toBeUndefined();
		const summary = renderCompletionSummary(sched);
		expect(summary).toContain("uncalibrated");
		expect(summary).not.toContain("CET");
		expect(renderSvg(sched)).not.toContain("est.");
	});
});

describe("manifests and license validation", () => {
	test("plugin.json complies with Agent Plugins 1.0.0 schema and MITNC-1.0 license", () => {
		const allowed = new Set([
			"$schema",
			"name",
			"version",
			"description",
			"author",
			"homepage",
			"repository",
			"license",
			"keywords",
			"extensions",
		]);
		const plugin = JSON.parse(readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8")) as Record<string, unknown>;
		for (const key of Object.keys(plugin)) {
			expect(allowed.has(key)).toBe(true);
		}
		expect(plugin.$schema).toBe("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
		expect(plugin.name).toBe("omp-eta");
		expect(plugin.license).toBe("LicenseRef-MITNC-1.0");

		const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as Record<string, unknown>;
		expect(pkg.license).toBe("SEE LICENSE IN LICENSE");

		const licenseText = readFileSync(path.join(REPO_ROOT, "LICENSE"), "utf8");
		expect(licenseText).toContain("MIT + NO CLAUDE License (MITNC-1.0)");
		expect(licenseText).toContain("SPDX-License-Identifier: LicenseRef-MITNC-1.0");
	});

	test("SKILL.md frontmatter contains only the 6 closed Agent Skills fields", () => {
		const allowed = new Set(["name", "description", "license", "allowed-tools", "metadata", "compatibility"]);
		const raw = readFileSync(path.join(REPO_ROOT, "skills", "eta", "SKILL.md"), "utf8");
		const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
		expect(fmMatch).not.toBeNull();
		const fmLines = fmMatch![1]!.split(/\r?\n/);
		const keys: string[] = [];
		for (const line of fmLines) {
			if (!line.trim() || /^\s+/.test(line)) continue;
			const m = /^([a-zA-Z0-9_-]+):/.exec(line);
			expect(m).not.toBeNull();
			keys.push(m![1]!);
		}
		for (const key of keys) {
			expect(allowed.has(key)).toBe(true);
		}
		expect(keys).toContain("name");
		expect(keys).toContain("description");
		expect(fmMatch![1]).toContain("name: eta");
		expect(fmMatch![1]).toContain("license: LicenseRef-MITNC-1.0");
	});
});
