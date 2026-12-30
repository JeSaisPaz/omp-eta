#!/usr/bin/env bun
// SPDX-License-Identifier: LicenseRef-MITNC-1.0
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import * as path from "node:path";

export type Size = "S" | "M" | "L" | "XL";
export type TaskStatus = "done" | "in_progress" | "pending";
export type Provenance = "measured" | "extrapolated" | "unknown";
export type UnitMode = "time" | "units";

export const SIZE_WEIGHTS: Readonly<Record<Size, number>> = {
	S: 1,
	M: 2,
	L: 4,
	XL: 8,
};

const VALID_SIZES = new Set<string>(["S", "M", "L", "XL"]);
const VALID_STATUSES = new Set<string>(["done", "in_progress", "pending"]);

export interface LogStartEvent {
	type: "start";
	id: string;
	title: string;
	ts: number;
	size?: Size;
	tag?: string;
}

export interface LogDoneEvent {
	type: "done";
	id: string;
	title: string;
	ts: number;
	durationSec: number;
	size?: Size;
	tag?: string;
	evidence: string;
}

export type LogEvent = LogStartEvent | LogDoneEvent;

export interface PlanTaskInput {
	id: string;
	title: string;
	status: TaskStatus;
	deps?: string[];
	size?: Size;
	tag?: string;
	unknown?: boolean;
	measuredSec?: number;
	evidence?: string;
	elapsedSec?: number;
}

export interface PlanInput {
	title?: string;
	tasks: PlanTaskInput[];
}

export interface PaceStats {
	count: number;
	low: number;
	exp: number;
	high: number;
	wide: boolean;
}

export interface ComputedTask {
	id: string;
	title: string;
	status: TaskStatus;
	deps: string[];
	size: Size;
	tag?: string;
	provenance: Provenance;
	basisNote: string;
	evidence?: string;
	measuredSec?: number;
	elapsedSec?: number;
	doneTs?: number;
	overrun: boolean;
	estLow: number;
	estExp: number;
	estHigh: number;
	remLow: number;
	remExp: number;
	remHigh: number;
	es: number;
	ef: number;
	ls: number;
	lf: number;
	slack: number;
	schedStart: number;
	schedEnd: number;
	isCritical: boolean;
	worker?: number;
}

export interface ScheduleResult {
	title?: string;
	unitMode: UnitMode;
	nowMs: number;
	timeZone: string;
	timeZoneShort: string;
	etaClockLow?: string;
	etaClockExp?: string;
	etaClockHigh?: string;
	workers?: number;
	sampleCount: number;
	makespanLow: number;
	makespanExp: number;
	makespanHigh: number;
	cpmMakespanExp: number;
	criticalChain: string[];
	counts: {
		done: number;
		inProgress: number;
		pending: number;
		measured: number;
		extrapolated: number;
		unknown: number;
	};
	tasks: ComputedTask[];
}

export interface RenderOptions {
	width?: number;
	nowMs?: number;
	workers?: number;
	timeZone?: string;
}

interface ParsedArgs {
	positionals: string[];
	flags: Map<string, string | true>;
}

const VALUE_FLAGS = new Set([
	"size",
	"tag",
	"log",
	"now",
	"tz",
	"title",
	"note",
	"duration",
	"evidence",
	"since",
	"limit",
	"max-gap",
	"plan",
	"workers",
	"format",
	"width",
]);

// =============================================================================
// Path, Git Exclude, and Parsing Helpers
// =============================================================================

export function findRepoRoot(startDir: string = process.cwd()): string | null {
	let dir = path.resolve(startDir);
	while (true) {
		if (existsSync(path.join(dir, ".git"))) return dir;
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

export function resolveDefaultLogPath(cwd: string = process.cwd()): string {
	const root = findRepoRoot(cwd) ?? path.resolve(cwd);
	return path.join(root, ".omp", "eta-log.jsonl");
}

export function ensureGitExclude(logPath: string, cwd: string = process.cwd()): boolean {
	const absLog = path.resolve(logPath);
	const repoRoot = findRepoRoot(path.dirname(absLog)) ?? findRepoRoot(cwd);
	if (!repoRoot) return false;

	const rel = path.relative(repoRoot, absLog).split(path.sep).join("/");
	if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
	if (rel !== ".omp/eta-log.jsonl") return false;

	let excludePath: string;
	try {
		const raw = execFileSync("git", ["rev-parse", "--git-path", "info/exclude"], {
			cwd: repoRoot,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (!raw) return false;
		excludePath = path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
	} catch {
		return false;
	}

	const entry = ".omp/eta-log.jsonl";
	const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
	const lines = existing.split(/\r?\n/).map(line => line.trim());
	if (lines.includes(entry)) return false;

	mkdirSync(path.dirname(excludePath), { recursive: true });
	const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
	appendFileSync(excludePath, `${prefix}${entry}\n`, "utf8");
	return true;
}

export function parseDuration(input: string): number {
	const trimmed = input.trim();
	if (!trimmed) throw new Error("Duration cannot be empty.");

	if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
		const sec = Number(trimmed);
		if (!Number.isFinite(sec) || sec <= 0) throw new Error(`Duration must be > 0: "${input}"`);
		return Math.round(sec);
	}

	const unitSeconds: Record<string, number> = {
		s: 1,
		sec: 1,
		secs: 1,
		m: 60,
		min: 60,
		mins: 60,
		h: 3600,
		hr: 3600,
		hrs: 3600,
		d: 86400,
		day: 86400,
		days: 86400,
	};

	const compact = trimmed.replace(/\s+/g, "").toLowerCase();
	const tokenRe = /(\d+(?:\.\d+)?)(days|day|secs|sec|mins|min|hrs|hr|[smhd])/g;
	let total = 0;
	let consumed = 0;
	let match: RegExpExecArray | null;
	while ((match = tokenRe.exec(compact)) !== null) {
		if (match.index !== consumed) {
			throw new Error(`Invalid duration format: "${input}". Expected e.g. 45s, 12m, 1h30m, 2.5h, 1d.`);
		}
		const amount = Number(match[1]);
		const unit = match[2]!;
		total += amount * unitSeconds[unit]!;
		consumed = match.index + match[0].length;
	}
	if (consumed !== compact.length || !Number.isFinite(total) || total <= 0) {
		throw new Error(`Invalid duration format: "${input}". Expected e.g. 45s, 12m, 1h30m, 2.5h, 1d.`);
	}
	return Math.max(1, Math.round(total));
}

export function parseNowMs(raw?: string): number {
	if (!raw) return Date.now();
	const trimmed = raw.trim();
	if (/^\d+$/.test(trimmed)) {
		const num = Number(trimmed);
		if (!Number.isFinite(num)) throw new Error(`Invalid --now timestamp: "${raw}"`);
		return num < 1e11 ? num * 1000 : num;
	}
	const parsed = Date.parse(trimmed);
	if (Number.isNaN(parsed)) throw new Error(`Invalid --now timestamp: "${raw}"`);
	return parsed;
}

function assertSize(raw?: string): Size | undefined {
	if (raw === undefined) return undefined;
	const upper = raw.trim().toUpperCase();
	if (!VALID_SIZES.has(upper)) {
		throw new Error(`Invalid size "${raw}". Expected S, M, L, or XL.`);
	}
	return upper as Size;
}

function parseArgs(argv: string[]): ParsedArgs {
	const positionals: string[] = [];
	const flags = new Map<string, string | true>();
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--") {
			positionals.push(...argv.slice(i + 1));
			break;
		}
		if (arg.startsWith("--")) {
			const body = arg.slice(2);
			const eq = body.indexOf("=");
			if (eq >= 0) {
				flags.set(body.slice(0, eq), body.slice(eq + 1));
			} else if (VALUE_FLAGS.has(body)) {
				const next = argv[i + 1];
				if (next === undefined) throw new Error(`Missing value for --${body}`);
				flags.set(body, next);
				i++;
			} else {
				flags.set(body, true);
			}
		} else {
			positionals.push(arg);
		}
	}
	return { positionals, flags };
}

function getStringFlag(flags: Map<string, string | true>, name: string): string | undefined {
	const val = flags.get(name);
	if (val === undefined) return undefined;
	if (val === true) throw new Error(`Missing value for --${name}`);
	return val;
}

// =============================================================================
// Log I/O
// =============================================================================

export function readLog(logPath: string): LogEvent[] {
	if (!existsSync(logPath)) return [];
	const text = readFileSync(logPath, "utf8");
	const events: LogEvent[] = [];
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!.trim();
		if (!line) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			throw new Error(`Corrupt JSONL entry at ${logPath}:${i + 1}`);
		}
		if (!parsed || typeof parsed !== "object") continue;
		const ev = parsed as Record<string, unknown>;
		if (ev.type === "start" && typeof ev.id === "string" && typeof ev.ts === "number") {
			events.push({
				type: "start",
				id: ev.id,
				title: typeof ev.title === "string" ? ev.title : ev.id,
				ts: ev.ts,
				size: typeof ev.size === "string" ? assertSize(ev.size) : undefined,
				tag: typeof ev.tag === "string" ? ev.tag : undefined,
			});
		} else if (
			ev.type === "done" &&
			typeof ev.id === "string" &&
			typeof ev.ts === "number" &&
			typeof ev.durationSec === "number" &&
			typeof ev.evidence === "string"
		) {
			events.push({
				type: "done",
				id: ev.id,
				title: typeof ev.title === "string" ? ev.title : ev.id,
				ts: ev.ts,
				durationSec: ev.durationSec,
				size: typeof ev.size === "string" ? assertSize(ev.size) : undefined,
				tag: typeof ev.tag === "string" ? ev.tag : undefined,
				evidence: ev.evidence,
			});
		}
	}
	return events;
}

export function appendLogEvent(logPath: string, event: LogEvent, cwd: string = process.cwd()): void {
	mkdirSync(path.dirname(path.resolve(logPath)), { recursive: true });
	ensureGitExclude(logPath, cwd);
	appendFileSync(logPath, `${JSON.stringify(event)}\n`, "utf8");
}

export function indexLog(events: readonly LogEvent[]): {
	activeStarts: Map<string, LogStartEvent>;
	doneById: Map<string, LogDoneEvent>;
} {
	const activeStarts = new Map<string, LogStartEvent>();
	const doneById = new Map<string, LogDoneEvent>();
	for (const ev of events) {
		if (ev.type === "start") {
			activeStarts.set(ev.id, ev);
		} else {
			activeStarts.delete(ev.id);
			doneById.set(ev.id, ev);
		}
	}
	return { activeStarts, doneById };
}

export function startTask(
	logPath: string,
	params: { id: string; title: string; size?: Size; tag?: string; nowMs?: number },
	cwd: string = process.cwd(),
): LogStartEvent {
	const id = params.id.trim();
	const title = params.title.trim();
	if (!id) throw new Error("Task id cannot be empty.");
	if (!title) throw new Error("Task title cannot be empty.");
	const event: LogStartEvent = {
		type: "start",
		id,
		title,
		ts: params.nowMs ?? Date.now(),
		...(params.size ? { size: params.size } : {}),
		...(params.tag?.trim() ? { tag: params.tag.trim() } : {}),
	};
	appendLogEvent(logPath, event, cwd);
	return event;
}

export function finishTask(
	logPath: string,
	params: { id: string; title?: string; size?: Size; tag?: string; note?: string; nowMs?: number },
	cwd: string = process.cwd(),
): LogDoneEvent {
	const id = params.id.trim();
	if (!id) throw new Error("Task id cannot be empty.");
	const { activeStarts } = indexLog(readLog(logPath));
	const start = activeStarts.get(id);
	if (!start) {
		throw new Error(
			`No active start event found for "${id}". Use "record --duration <dur> --evidence <source>" or "import-git" to log externally measured work.`,
		);
	}
	const nowMs = params.nowMs ?? Date.now();
	const durationSec = Math.max(1, Math.round((nowMs - start.ts) / 1000));
	const note = params.note?.trim();
	const event: LogDoneEvent = {
		type: "done",
		id,
		title: params.title?.trim() || start.title,
		ts: nowMs,
		durationSec,
		...(params.size ?? start.size ? { size: params.size ?? start.size } : {}),
		...(params.tag?.trim() ?? start.tag ? { tag: params.tag?.trim() ?? start.tag } : {}),
		evidence: note ? `log:start->done (${note})` : "log:start->done",
	};
	appendLogEvent(logPath, event, cwd);
	return event;
}

export function recordTask(
	logPath: string,
	params: {
		id: string;
		title: string;
		durationSec: number;
		evidence: string;
		size?: Size;
		tag?: string;
		nowMs?: number;
	},
	cwd: string = process.cwd(),
): LogDoneEvent {
	const id = params.id.trim();
	const title = params.title.trim();
	const evidence = params.evidence.trim();
	if (!id) throw new Error("Task id cannot be empty.");
	if (!title) throw new Error("Task title cannot be empty.");
	if (!Number.isFinite(params.durationSec) || params.durationSec <= 0) {
		throw new Error(`Duration must be > 0 seconds (got ${params.durationSec}).`);
	}
	if (!evidence) {
		throw new Error("Non-empty --evidence is required to record a duration (e.g. git:a1b2c3, mtime:src/a.ts, user:reported).");
	}
	const event: LogDoneEvent = {
		type: "done",
		id,
		title,
		ts: params.nowMs ?? Date.now(),
		durationSec: Math.max(1, Math.round(params.durationSec)),
		...(params.size ? { size: params.size } : {}),
		...(params.tag?.trim() ? { tag: params.tag.trim() } : {}),
		evidence,
	};
	appendLogEvent(logPath, event, cwd);
	return event;
}

export function importGit(
	logPath: string,
	params: { since?: string; limit?: number; maxGapSec?: number; size?: Size; tag?: string } = {},
	cwd: string = process.cwd(),
): { imported: number; skippedIdleGaps: number; skippedExisting: number; entries: LogDoneEvent[] } {
	const limit = params.limit ?? 20;
	const maxGapSec = params.maxGapSec ?? 8 * 3600;
	if (!Number.isInteger(limit) || limit <= 0) throw new Error(`--limit must be a positive integer (got ${limit}).`);
	if (!Number.isFinite(maxGapSec) || maxGapSec <= 0) throw new Error(`--max-gap must be > 0 seconds.`);

	const gitArgs = ["log", "--reverse", `--format=%H%x09%ct%x09%s`, "-n", String(limit)];
	if (params.since) gitArgs.push(`--since=${params.since}`);

	let stdout: string;
	try {
		stdout = execFileSync("git", gitArgs, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		throw new Error(`Failed to read git log: ${msg}`);
	}

	const commits: Array<{ sha: string; shortSha: string; ct: number; subject: string }> = [];
	for (const line of stdout.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const parts = line.split("\t");
		if (parts.length < 3) continue;
		const sha = parts[0]!.trim();
		const ct = Number(parts[1]!.trim());
		const subject = parts.slice(2).join("\t").trim();
		if (!sha || !Number.isFinite(ct)) continue;
		commits.push({ sha, shortSha: sha.slice(0, 7), ct, subject: subject || sha.slice(0, 7) });
	}

	const { doneById } = indexLog(readLog(logPath));
	let imported = 0;
	let skippedIdleGaps = 0;
	let skippedExisting = 0;
	const entries: LogDoneEvent[] = [];

	// Never fabricate a duration for the first commit in the range.
	for (let i = 1; i < commits.length; i++) {
		const prev = commits[i - 1]!;
		const curr = commits[i]!;
		const delta = curr.ct - prev.ct;
		if (delta <= 0 || delta > maxGapSec) {
			skippedIdleGaps++;
			continue;
		}
		const id = `git:${curr.shortSha}`;
		if (doneById.has(id)) {
			skippedExisting++;
			continue;
		}
		const event: LogDoneEvent = {
			type: "done",
			id,
			title: curr.subject,
			ts: curr.ct * 1000,
			durationSec: Math.round(delta),
			...(params.size ? { size: params.size } : {}),
			...(params.tag?.trim() ? { tag: params.tag.trim() } : {}),
			evidence: id,
		};
		appendLogEvent(logPath, event, cwd);
		doneById.set(id, event);
		entries.push(event);
		imported++;
	}

	return { imported, skippedIdleGaps, skippedExisting, entries };
}

// =============================================================================
// Calibration, Validation, CPM & Scheduling
// =============================================================================

function quantile(sorted: readonly number[], q: number): number {
	if (sorted.length === 0) return 0;
	if (sorted.length === 1) return sorted[0]!;
	const pos = (sorted.length - 1) * q;
	const base = Math.floor(pos);
	const rest = pos - base;
	const lower = sorted[base]!;
	const upper = sorted[Math.min(base + 1, sorted.length - 1)]!;
	return lower + rest * (upper - lower);
}

export function computePaceStats(paces: readonly number[]): PaceStats | null {
	const clean = paces.filter(p => Number.isFinite(p) && p > 0).sort((a, b) => a - b);
	const n = clean.length;
	if (n === 0) return null;

	if (n === 1) {
		const p = clean[0]!;
		return { count: 1, low: 0.5 * p, exp: p, high: 2.0 * p, wide: true };
	}
	if (n <= 3) {
		const lowRaw = clean[0]!;
		const exp = quantile(clean, 0.5);
		const highRaw = clean[n - 1]!;
		if (lowRaw === highRaw) {
			return { count: n, low: 0.75 * exp, exp, high: 1.4 * exp, wide: false };
		}
		return { count: n, low: lowRaw, exp, high: highRaw, wide: false };
	}
	const lowRaw = quantile(clean, 0.25);
	const exp = quantile(clean, 0.5);
	const highRaw = quantile(clean, 0.75);
	if (lowRaw === highRaw) {
		return { count: n, low: 0.85 * exp, exp, high: 1.25 * exp, wide: false };
	}
	return { count: n, low: lowRaw, exp, high: highRaw, wide: false };
}

function topoSort(tasks: readonly { id: string; deps: readonly string[] }[]): {
	order: number[];
	idToIndex: Map<string, number>;
} {
	const idToIndex = new Map<string, number>();
	for (let i = 0; i < tasks.length; i++) {
		const id = tasks[i]!.id;
		if (idToIndex.has(id)) throw new Error(`Duplicate task id: "${id}"`);
		idToIndex.set(id, i);
	}

	const indegree = new Array<number>(tasks.length).fill(0);
	const adj: number[][] = Array.from({ length: tasks.length }, () => []);

	for (let i = 0; i < tasks.length; i++) {
		const seenDeps = new Set<string>();
		for (const depId of tasks[i]!.deps) {
			if (!idToIndex.has(depId)) {
				throw new Error(`Task "${tasks[i]!.id}" depends on unknown task id "${depId}"`);
			}
			if (depId === tasks[i]!.id) {
				throw new Error(`Dependency cycle detected involving: ${depId}`);
			}
			if (seenDeps.has(depId)) continue;
			seenDeps.add(depId);
			const depIdx = idToIndex.get(depId)!;
			adj[depIdx]!.push(i);
			indegree[i] = indegree[i]! + 1;
		}
	}

	const queue: number[] = [];
	for (let i = 0; i < tasks.length; i++) {
		if (indegree[i] === 0) queue.push(i);
	}

	const order: number[] = [];
	while (queue.length > 0) {
		const u = queue.shift()!;
		order.push(u);
		for (const v of adj[u]!) {
			indegree[v] = indegree[v]! - 1;
			if (indegree[v] === 0) queue.push(v);
		}
	}

	if (order.length !== tasks.length) {
		const cycleIds = tasks
			.filter((_, i) => indegree[i]! > 0)
			.map(t => t.id)
			.join(", ");
		throw new Error(`Dependency cycle detected involving: ${cycleIds}`);
	}

	return { order, idToIndex };
}

function forwardMakespan(
	unfinishedIndices: readonly number[],
	order: readonly number[],
	unfinishedDeps: readonly number[][],
	durations: readonly number[],
): number {
	const set = new Set(unfinishedIndices);
	const ef = new Array<number>(durations.length).fill(0);
	let makespan = 0;
	for (const u of order) {
		if (!set.has(u)) continue;
		let es = 0;
		for (const p of unfinishedDeps[u]!) {
			if (ef[p]! > es) es = ef[p]!;
		}
		const finish = es + durations[u]!;
		ef[u] = finish;
		if (finish > makespan) makespan = finish;
	}
	return makespan;
}

function scheduleWithWorkers(
	unfinishedIndices: readonly number[],
	unfinishedDeps: readonly number[][],
	unfinishedSuccs: readonly number[][],
	durations: readonly number[],
	lsPriority: readonly number[],
	isCritical: readonly boolean[],
	workers: number,
): { makespan: number; starts: number[]; ends: number[]; workerOf: Array<number | undefined> } {
	const total = durations.length;
	const starts = new Array<number>(total).fill(0);
	const ends = new Array<number>(total).fill(0);
	const workerOf = new Array<number | undefined>(total).fill(undefined);

	if (unfinishedIndices.length === 0) {
		return { makespan: 0, starts, ends, workerOf };
	}

	const remIn = new Array<number>(total).fill(0);
	for (const u of unfinishedIndices) {
		remIn[u] = unfinishedDeps[u]!.length;
	}

	const ready: number[] = unfinishedIndices.filter(u => remIn[u] === 0);
	const workerFree = new Array<number>(workers).fill(0);
	let makespan = 0;

	while (ready.length > 0) {
		ready.sort((a, b) => {
			const lsDiff = lsPriority[a]! - lsPriority[b]!;
			if (Math.abs(lsDiff) > 1e-9) return lsDiff;
			if (isCritical[a] !== isCritical[b]) return isCritical[a] ? -1 : 1;
			return a - b;
		});
		const u = ready.shift()!;
		let depReadyAt = 0;
		for (const p of unfinishedDeps[u]!) {
			if (ends[p]! > depReadyAt) depReadyAt = ends[p]!;
		}

		let bestW = 0;
		let bestStart = Math.max(workerFree[0]!, depReadyAt);
		for (let w = 1; w < workers; w++) {
			const candStart = Math.max(workerFree[w]!, depReadyAt);
			if (candStart < bestStart || (candStart === bestStart && workerFree[w]! < workerFree[bestW]!)) {
				bestStart = candStart;
				bestW = w;
			}
		}

		const end = bestStart + durations[u]!;
		starts[u] = bestStart;
		ends[u] = end;
		workerOf[u] = bestW + 1;
		workerFree[bestW] = end;
		if (end > makespan) makespan = end;

		for (const v of unfinishedSuccs[u]!) {
			remIn[v] = remIn[v]! - 1;
			if (remIn[v] === 0) ready.push(v);
		}
	}

	return { makespan, starts, ends, workerOf };
}

export function buildSchedule(
	plan: PlanInput,
	logEvents: readonly LogEvent[] = [],
	options: { nowMs?: number; workers?: number; timeZone?: string } = {},
): ScheduleResult {
	if (!plan || !Array.isArray(plan.tasks) || plan.tasks.length === 0) {
		throw new Error("Plan must contain a non-empty 'tasks' array.");
	}
	if (options.workers !== undefined && (!Number.isInteger(options.workers) || options.workers < 1)) {
		throw new Error(`--workers must be a positive integer (got ${options.workers}).`);
	}

	const nowMs = options.nowMs ?? Date.now();
	const timeZone = resolveTimeZone(options.timeZone);
	const { activeStarts, doneById } = indexLog(logEvents);

	const normalized = plan.tasks.map((task, idx) => {
		if (!task || typeof task !== "object") throw new Error(`Task at index ${idx} must be an object.`);
		const id = typeof task.id === "string" ? task.id.trim() : "";
		const title = typeof task.title === "string" ? task.title.trim() : "";
		if (!id) throw new Error(`Task at index ${idx} has empty id.`);
		if (!title) throw new Error(`Task "${id}" has empty title.`);
		if (!VALID_STATUSES.has(task.status)) {
			throw new Error(`Task "${id}" has invalid status "${String(task.status)}". Expected done, in_progress, or pending.`);
		}
		const size = assertSize(task.size) ?? "M";
		const deps = Array.isArray(task.deps) ? task.deps.map(d => String(d).trim()).filter(Boolean) : [];
		return {
			id,
			title,
			status: task.status,
			deps,
			size,
			tag: task.tag?.trim() || undefined,
			unknown: task.unknown === true,
			measuredSec: task.measuredSec,
			evidence: task.evidence?.trim() || undefined,
			elapsedSec: task.elapsedSec,
		};
	});

	const { order, idToIndex } = topoSort(normalized);

	// Validate done/in_progress evidence requirements & gather completed samples (deduped by id)
	interface Sample {
		id: string;
		pace: number;
		tag?: string;
	}
	const sampleMap = new Map<string, Sample>();
	for (const ev of doneById.values()) {
		if (ev.durationSec > 0) {
			const w = SIZE_WEIGHTS[ev.size ?? "M"];
			sampleMap.set(ev.id, { id: ev.id, pace: ev.durationSec / w, tag: ev.tag });
		}
	}

	const resolvedDone = new Map<string, { measuredSec: number; evidence: string; doneTs?: number }>();
	const resolvedElapsed = new Map<string, number>();

	for (const task of normalized) {
		if (task.status === "done") {
			const logged = doneById.get(task.id);
			if (logged) {
				resolvedDone.set(task.id, {
					measuredSec: logged.durationSec,
					evidence: logged.evidence,
					doneTs: logged.ts,
				});
				if (!sampleMap.has(task.id)) {
					sampleMap.set(task.id, {
						id: task.id,
						pace: logged.durationSec / SIZE_WEIGHTS[task.size],
						tag: task.tag ?? logged.tag,
					});
				}
			} else {
				if (
					task.measuredSec === undefined ||
					!Number.isFinite(task.measuredSec) ||
					task.measuredSec <= 0 ||
					!task.evidence
				) {
					throw new Error(
						`Done task "${task.id}" has no log entry. Provide both measuredSec > 0 and non-empty evidence, or log it with start/done/record/import-git.`,
					);
				}
				resolvedDone.set(task.id, {
					measuredSec: Math.round(task.measuredSec),
					evidence: task.evidence,
				});
				sampleMap.set(task.id, {
					id: task.id,
					pace: task.measuredSec / SIZE_WEIGHTS[task.size],
					tag: task.tag,
				});
			}
		} else if (task.status === "in_progress") {
			const active = activeStarts.get(task.id);
			if (active) {
				resolvedElapsed.set(task.id, Math.max(0, Math.round((nowMs - active.ts) / 1000)));
			} else if (task.elapsedSec !== undefined) {
				if (!Number.isFinite(task.elapsedSec) || task.elapsedSec < 0) {
					throw new Error(`In-progress task "${task.id}" has invalid elapsedSec (${task.elapsedSec}).`);
				}
				if (!task.evidence) {
					throw new Error(
						`In-progress task "${task.id}" provides elapsedSec without a log start entry; non-empty evidence is required.`,
					);
				}
				resolvedElapsed.set(task.id, Math.round(task.elapsedSec));
			} else {
				resolvedElapsed.set(task.id, 0);
			}
		}
	}

	const allSamples = Array.from(sampleMap.values());
	const globalPace = computePaceStats(allSamples.map(s => s.pace));
	const unitMode: UnitMode = globalPace === null ? "units" : "time";

	const tagPaces = new Map<string, number[]>();
	for (const s of allSamples) {
		if (!s.tag) continue;
		const list = tagPaces.get(s.tag) ?? [];
		list.push(s.pace);
		tagPaces.set(s.tag, list);
	}

	const computed: ComputedTask[] = normalized.map(task => {
		const w = SIZE_WEIGHTS[task.size];

		if (task.status === "done") {
			const info = resolvedDone.get(task.id)!;
			return {
				id: task.id,
				title: task.title,
				status: "done",
				deps: task.deps,
				size: task.size,
				tag: task.tag,
				provenance: "measured",
				basisNote: info.evidence,
				evidence: info.evidence,
				measuredSec: info.measuredSec,
				doneTs: info.doneTs,
				overrun: false,
				estLow: info.measuredSec,
				estExp: info.measuredSec,
				estHigh: info.measuredSec,
				remLow: 0,
				remExp: 0,
				remHigh: 0,
				es: 0,
				ef: 0,
				ls: 0,
				lf: 0,
				slack: 0,
				schedStart: 0,
				schedEnd: 0,
				isCritical: false,
			};
		}

		let provenance: Provenance;
		let basisNote: string;
		let estLow: number;
		let estExp: number;
		let estHigh: number;

		if (unitMode === "units") {
			provenance = "unknown";
			estLow = 0.5 * w;
			estExp = w;
			estHigh = 2.0 * w;
			basisNote = "uncalibrated";
		} else if (task.unknown) {
			const gp = globalPace!;
			provenance = "unknown";
			estLow = Math.max(1, 0.5 * gp.low * w);
			estExp = Math.max(1, gp.exp * w);
			estHigh = Math.max(estExp, 3.0 * gp.high * w);
			basisNote = `unanchored, global n=${gp.count}`;
		} else {
			const matched = task.tag ? tagPaces.get(task.tag) : undefined;
			const useTag = matched !== undefined && matched.length >= 2;
			const stats = useTag ? computePaceStats(matched)! : globalPace!;
			provenance = "extrapolated";
			estLow = Math.max(1, stats.low * w);
			estExp = Math.max(1, stats.exp * w);
			estHigh = Math.max(estExp, stats.high * w);
			const prefix = useTag ? `tag=${task.tag}, ` : "";
			basisNote = `${prefix}n=${stats.count}${stats.wide ? ", wide" : ""}`;
		}

		const elapsedSec = task.status === "in_progress" ? (resolvedElapsed.get(task.id) ?? 0) : 0;
		let remLow = estLow;
		let remExp = estExp;
		let remHigh = estHigh;
		let overrun = false;

		if (task.status === "in_progress" && elapsedSec > 0 && unitMode === "time") {
			if (elapsedSec < estExp) {
				remLow = Math.max(0, estLow - elapsedSec);
				remExp = estExp - elapsedSec;
				remHigh = Math.max(remExp, estHigh - elapsedSec);
			} else {
				overrun = true;
				remLow = Math.max(1, Math.round(0.1 * estExp));
				remExp = Math.max(remLow, Math.round(Math.max(estHigh - elapsedSec, 0.25 * estExp)));
				remHigh = Math.max(remExp * 2, Math.round(elapsedSec * 0.5));
			}
		}

		return {
			id: task.id,
			title: task.title,
			status: task.status,
			deps: task.deps,
			size: task.size,
			tag: task.tag,
			provenance,
			basisNote,
			evidence: task.evidence,
			elapsedSec: task.status === "in_progress" ? elapsedSec : undefined,
			overrun,
			estLow,
			estExp,
			estHigh,
			remLow,
			remExp,
			remHigh,
			es: 0,
			ef: 0,
			ls: 0,
			lf: 0,
			slack: 0,
			schedStart: 0,
			schedEnd: 0,
			isCritical: false,
		};
	});

	// Build unfinished-only dependency graph for remaining CPM
	const unfinishedIndices: number[] = [];
	const unfinishedSet = new Set<number>();
	for (let i = 0; i < computed.length; i++) {
		if (computed[i]!.status !== "done") {
			unfinishedIndices.push(i);
			unfinishedSet.add(i);
		}
	}

	const unfinishedDeps: number[][] = Array.from({ length: computed.length }, () => []);
	const unfinishedSuccs: number[][] = Array.from({ length: computed.length }, () => []);
	for (const u of unfinishedIndices) {
		const seen = new Set<number>();
		for (const depId of computed[u]!.deps) {
			const p = idToIndex.get(depId)!;
			if (!unfinishedSet.has(p) || seen.has(p)) continue;
			seen.add(p);
			unfinishedDeps[u]!.push(p);
			unfinishedSuccs[p]!.push(u);
		}
	}

	const remLowArr = computed.map(t => t.remLow);
	const remExpArr = computed.map(t => t.remExp);
	const remHighArr = computed.map(t => t.remHigh);

	// Forward pass (remExp)
	let cpmMakespanExp = 0;
	for (const u of order) {
		if (!unfinishedSet.has(u)) continue;
		let es = 0;
		for (const p of unfinishedDeps[u]!) {
			if (computed[p]!.ef > es) es = computed[p]!.ef;
		}
		computed[u]!.es = es;
		computed[u]!.ef = es + computed[u]!.remExp;
		if (computed[u]!.ef > cpmMakespanExp) cpmMakespanExp = computed[u]!.ef;
	}

	// Backward pass (remExp)
	for (let k = order.length - 1; k >= 0; k--) {
		const u = order[k]!;
		if (!unfinishedSet.has(u)) continue;
		let lf = cpmMakespanExp;
		for (const s of unfinishedSuccs[u]!) {
			if (computed[s]!.ls < lf) lf = computed[s]!.ls;
		}
		computed[u]!.lf = lf;
		computed[u]!.ls = lf - computed[u]!.remExp;
		const slack = computed[u]!.ls - computed[u]!.es;
		computed[u]!.slack = Math.abs(slack) < 1e-9 ? 0 : slack;
		computed[u]!.isCritical = Math.abs(slack) < 1e-6 && computed[u]!.remExp > 0;
	}

	// Extract one clean critical path chain
	const criticalChain: string[] = [];
	const critRoots = unfinishedIndices.filter(u => computed[u]!.isCritical && computed[u]!.es < 1e-6);
	if (critRoots.length > 0) {
		let cur: number | undefined = critRoots[0];
		while (cur !== undefined) {
			criticalChain.push(computed[cur]!.id);
			const curEf = computed[cur]!.ef;
			const next = unfinishedSuccs[cur]!.find(
				s => computed[s]!.isCritical && Math.abs(computed[s]!.es - curEf) < 1e-6,
			);
			cur = next;
		}
	}

	let makespanLow: number;
	let makespanExp: number;
	let makespanHigh: number;

	if (options.workers !== undefined) {
		const lsPriority = computed.map(t => t.ls);
		const critFlags = computed.map(t => t.isCritical);
		const lowRes = scheduleWithWorkers(
			unfinishedIndices,
			unfinishedDeps,
			unfinishedSuccs,
			remLowArr,
			lsPriority,
			critFlags,
			options.workers,
		);
		const expRes = scheduleWithWorkers(
			unfinishedIndices,
			unfinishedDeps,
			unfinishedSuccs,
			remExpArr,
			lsPriority,
			critFlags,
			options.workers,
		);
		const highRes = scheduleWithWorkers(
			unfinishedIndices,
			unfinishedDeps,
			unfinishedSuccs,
			remHighArr,
			lsPriority,
			critFlags,
			options.workers,
		);
		makespanLow = lowRes.makespan;
		makespanExp = expRes.makespan;
		makespanHigh = highRes.makespan;
		for (const u of unfinishedIndices) {
			computed[u]!.schedStart = expRes.starts[u]!;
			computed[u]!.schedEnd = expRes.ends[u]!;
			computed[u]!.worker = expRes.workerOf[u];
		}
	} else {
		makespanLow = forwardMakespan(unfinishedIndices, order, unfinishedDeps, remLowArr);
		makespanExp = cpmMakespanExp;
		makespanHigh = forwardMakespan(unfinishedIndices, order, unfinishedDeps, remHighArr);
		for (const u of unfinishedIndices) {
			computed[u]!.schedStart = computed[u]!.es;
			computed[u]!.schedEnd = computed[u]!.ef;
		}
	}

	const counts = {
		done: 0,
		inProgress: 0,
		pending: 0,
		measured: 0,
		extrapolated: 0,
		unknown: 0,
	};
	for (const t of computed) {
		if (t.status === "done") counts.done++;
		else if (t.status === "in_progress") counts.inProgress++;
		else counts.pending++;

		if (t.provenance === "measured") counts.measured++;
		else if (t.provenance === "extrapolated") counts.extrapolated++;
		else counts.unknown++;
	}

	const hasRemaining = unfinishedIndices.length > 0;
	const timeZoneShort = resolveTimeZoneShort(new Date(nowMs + Math.round(makespanExp) * 1000), timeZone);
	let etaClockLow: string | undefined;
	let etaClockExp: string | undefined;
	let etaClockHigh: string | undefined;
	if (unitMode === "time" && hasRemaining) {
		const lowClock = formatClockTarget(nowMs, makespanLow, timeZone);
		const expClock = formatClockTarget(nowMs, makespanExp, timeZone);
		const highClock = formatClockTarget(nowMs, makespanHigh, timeZone);
		etaClockLow = `${lowClock.text} ${lowClock.tzShort}`;
		etaClockExp = `${expClock.text} ${expClock.tzShort}`;
		etaClockHigh = `${highClock.text} ${highClock.tzShort}`;
	}

	return {
		title: plan.title?.trim() || undefined,
		unitMode,
		nowMs,
		timeZone,
		timeZoneShort,
		...(etaClockLow ? { etaClockLow, etaClockExp, etaClockHigh } : {}),
		workers: options.workers,
		sampleCount: allSamples.length,
		makespanLow,
		makespanExp,
		makespanHigh,
		cpmMakespanExp,
		criticalChain,
		counts,
		tasks: computed,
	};
}

// =============================================================================
// Formatting Helpers
// =============================================================================

export function formatDuration(value: number, unitMode: UnitMode = "time"): string {
	if (unitMode === "units") {
		const rounded = Math.round(value * 10) / 10;
		const str = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace(/\.0$/, "");
		return `${str}u`;
	}

	const sec = Math.max(0, Math.round(value));
	if (sec < 120) return `${sec}s`;
	if (sec < 3600) return `${Math.round(sec / 60)}m`;
	if (sec < 48 * 3600) {
		const totalMin = Math.round(sec / 60);
		const hrs = Math.floor(totalMin / 60);
		const mins = totalMin % 60;
		if (mins === 0) return `${hrs}h`;
		return `${hrs}h ${mins}m`;
	}
	const totalHrs = Math.round(sec / 3600);
	const days = Math.floor(totalHrs / 24);
	const hrs = totalHrs % 24;
	return hrs === 0 ? `${days}d` : `${days}d ${hrs}h`;
}

export function formatRange(low: number, high: number, unitMode: UnitMode, suffix = ""): string {
	const a = formatDuration(low, unitMode);
	const b = formatDuration(high, unitMode);
	if (a === b) return `${a}${suffix}`;
	if (unitMode === "units") {
		const aNum = a.slice(0, -1);
		return `${aNum}–${b}${suffix}`;
	}
	const unitA = a.replace(/[\d.\s]+/g, "");
	const unitB = b.replace(/[\d.\s]+/g, "");
	if (unitA === unitB && /^[smhd]$/.test(unitA)) {
		return `${a.slice(0, -1)}–${b}${suffix}`;
	}
	return `${a}–${b}${suffix}`;
}

export function resolveTimeZone(explicitTz?: string): string {
	const tz =
		explicitTz?.trim() ||
		process.env.TZ?.trim() ||
		Intl.DateTimeFormat().resolvedOptions().timeZone ||
		"UTC";
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: tz });
	} catch {
		throw new Error(`Invalid --tz timezone "${tz}". Expected an IANA timezone name (e.g. Europe/Brussels, America/Los_Angeles, UTC).`);
	}
	return tz;
}

export function resolveTimeZoneShort(date: Date, timeZone: string): string {
	const pickPart = (locale: string): string | undefined => {
		const parts = new Intl.DateTimeFormat(locale, {
			timeZone,
			timeZoneName: "short",
		}).formatToParts(date);
		return parts.find(p => p.type === "timeZoneName")?.value;
	};
	const us = pickPart("en-US") ?? "UTC";
	if (/^GMT[+-]/.test(us)) {
		const gb = pickPart("en-GB");
		if (gb && !/^GMT[+-]/.test(gb)) return gb;
	}
	return us;
}

function zonedDateParts(date: Date, timeZone: string): { dateKey: string; monthDay: string; hhmm: string } {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone,
		year: "numeric",
		month: "short",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(date);
	const get = (type: string): string => parts.find(p => p.type === type)?.value ?? "";
	const year = get("year");
	const month = get("month");
	const day = get("day");
	const rawHour = get("hour");
	const hour = rawHour === "24" ? "00" : rawHour;
	const minute = get("minute");
	return {
		dateKey: `${year}-${month}-${day}`,
		monthDay: `${month} ${day}`,
		hhmm: `${hour}:${minute}`,
	};
}

export function formatClockTarget(
	nowMs: number,
	offsetSec: number,
	timeZone: string = resolveTimeZone(),
): { text: string; tzShort: string; dateKey: string } {
	const nowParts = zonedDateParts(new Date(nowMs), timeZone);
	const targetDate = new Date(nowMs + Math.round(offsetSec) * 1000);
	const targetParts = zonedDateParts(targetDate, timeZone);
	const tzShort = resolveTimeZoneShort(targetDate, timeZone);
	const text =
		nowParts.dateKey === targetParts.dateKey ? targetParts.hhmm : `${targetParts.monthDay} ${targetParts.hhmm}`;
	return { text, tzShort, dateKey: targetParts.dateKey };
}

export function formatClockRange(
	nowMs: number,
	lowSec: number,
	highSec: number,
	timeZone: string = resolveTimeZone(),
): string {
	const low = formatClockTarget(nowMs, lowSec, timeZone);
	const high = formatClockTarget(nowMs, highSec, timeZone);
	let lowText = low.text;
	let highText = high.text;
	if (low.dateKey !== high.dateKey) {
		const lp = zonedDateParts(new Date(nowMs + Math.round(lowSec) * 1000), timeZone);
		const hp = zonedDateParts(new Date(nowMs + Math.round(highSec) * 1000), timeZone);
		lowText = `${lp.monthDay} ${lp.hhmm}`;
		highText = `${hp.monthDay} ${hp.hhmm}`;
	}
	if (lowText === highText && low.tzShort === high.tzShort) {
		return `${lowText} ${low.tzShort}`;
	}
	if (low.tzShort === high.tzShort) {
		return `${lowText}–${highText} ${high.tzShort}`;
	}
	return `${lowText} ${low.tzShort}–${highText} ${high.tzShort}`;
}

function escapeXml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function truncateLabel(text: string, maxChars = 24): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars - 1)}…`;
}

function escapeMdCell(text: string): string {
	return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function taskEndLabel(task: ComputedTask, unitMode: UnitMode): string {
	if (task.status === "done") {
		return formatDuration(task.measuredSec ?? task.estExp, "time");
	}
	const q = task.provenance === "unknown" ? "?" : "";
	return formatRange(task.remLow, task.remHigh, unitMode, q);
}

// =============================================================================
// Ultra-Minimal Inline SVG Renderer (OMP Theme-Native)
// =============================================================================

export function orderTasksForDisplay(schedule: ScheduleResult): {
	doneTasks: ComputedTask[];
	remainingTasks: ComputedTask[];
	orderedTasks: ComputedTask[];
} {
	const doneTasks = schedule.tasks
		.filter(t => t.status === "done")
		.sort((a, b) => (a.doneTs ?? Infinity) - (b.doneTs ?? Infinity));
	const remainingTasks = schedule.tasks
		.filter(t => t.status !== "done")
		.sort((a, b) => {
			if (Math.abs(a.schedStart - b.schedStart) > 1e-6) return a.schedStart - b.schedStart;
			if (a.isCritical !== b.isCritical) return a.isCritical ? -1 : 1;
			return 0;
		});
	return { doneTasks, remainingTasks, orderedTasks: [...doneTasks, ...remainingTasks] };
}

export function renderSvg(schedule: ScheduleResult, options: { width?: number } = {}): string {
	const width = Math.min(1000, Math.max(460, Math.round(options.width ?? 760)));
	const padX = 16;
	const headerY1 = 24;
	const headerY2 = 44;
	const legendY = 66;
	const axisY = 92;
	const rowsTop = 104;
	const rowHeight = 30;
	const barHeight = 16;
	const labelWidth = 195;
	const rightLabelPad = 118;

	const trackLeft = padX + labelWidth;
	const trackWidth = Math.max(180, width - trackLeft - rightLabelPad - padX);
	const trackRight = trackLeft + trackWidth;

	const { doneTasks, remainingTasks, orderedTasks } = orderTasksForDisplay(schedule);

	// Compute done timeline segments left of t = 0
	let doneSum = 0;
	const doneSegments = new Map<string, { start: number; end: number }>();
	for (let i = doneTasks.length - 1; i >= 0; i--) {
		const t = doneTasks[i]!;
		const dur = t.measuredSec ?? 0;
		doneSegments.set(t.id, { start: -(doneSum + dur), end: -doneSum });
		doneSum += dur;
	}
	const maxElapsed = remainingTasks.reduce((m, t) => Math.max(m, t.elapsedSec ?? 0), 0);
	const leftTrueSpan = Math.max(doneSum, maxElapsed);
	const remAxisMax = Math.max(
		schedule.makespanExp,
		remainingTasks.reduce((m, t) => Math.max(m, t.schedEnd), 0),
	);

	// Use unified linear scale unless historical done span vastly dwarfs remaining work
	const compressLeft = remAxisMax > 0 && leftTrueSpan > 2 * remAxisMax && schedule.unitMode === "time";
	const leftShare =
		leftTrueSpan === 0 ? 0 : remAxisMax === 0 ? 1 : compressLeft ? 0.32 : leftTrueSpan / (leftTrueSpan + remAxisMax);
	const nowX = trackLeft + Math.round(trackWidth * leftShare);
	const leftPx = nowX - trackLeft;
	const rightPx = trackRight - nowX;

	const xLeft = (secBeforeNow: number): number => {
		if (leftTrueSpan <= 0 || leftPx <= 0) return nowX;
		return nowX - (secBeforeNow / leftTrueSpan) * leftPx;
	};
	const xRight = (valAfterNow: number): number => {
		if (remAxisMax <= 0 || rightPx <= 0) return nowX;
		return nowX + (valAfterNow / remAxisMax) * rightPx;
	};

	const height = rowsTop + orderedTasks.length * rowHeight + 18;

	// Build header text
	let headline: string;
	if (remainingTasks.length === 0) {
		headline = `All ${schedule.counts.done} task${schedule.counts.done === 1 ? "" : "s"} complete (${formatDuration(doneSum, "time")} measured)`;
	} else if (schedule.unitMode === "units") {
		headline = `ETA: uncalibrated (${formatDuration(schedule.makespanExp, "units")} on critical path · record ≥1 task to anchor)`;
	} else {
		const rangeStr = formatRange(schedule.makespanLow, schedule.makespanHigh, "time");
		const expStr = formatDuration(schedule.makespanExp, "time");
		const targetClock =
			schedule.etaClockExp ??
			`${formatClockTarget(schedule.nowMs, schedule.makespanExp, schedule.timeZone).text} ${schedule.timeZoneShort}`;
		headline = `ETA: ${rangeStr} (~${expStr} · est. ${targetClock})`;
	}

	const subParts: string[] = [];
	if (schedule.criticalChain.length > 0) {
		subParts.push(`Critical: ${schedule.criticalChain.join(" → ")}`);
	}
	subParts.push(
		`Basis: ${schedule.counts.measured} measured, ${schedule.counts.extrapolated} extrap, ${schedule.counts.unknown} unknown`,
	);
	if (schedule.workers !== undefined) {
		subParts.push(`${schedule.workers} worker${schedule.workers === 1 ? "" : "s"}`);
	}
	const subline = subParts.join(" · ");

	const lines: string[] = [];
	lines.push(`<svg viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">`);

	// Header
	lines.push(
		`  <text x="${padX}" y="${headerY1}" font-size="15" font-weight="700" fill="var(--fg)">${escapeXml(truncateLabel(headline, 84))}</text>`,
	);
	lines.push(
		`  <text x="${padX}" y="${headerY2}" font-size="12" fill="var(--muted)">${escapeXml(truncateLabel(subline, 96))}</text>`,
	);

	// Legend
	const legendItems: Array<{ label: string; draw: (x: number, y: number) => string }> = [
		{
			label: "Done",
			draw: (x, y) => `<rect x="${x}" y="${y}" width="10" height="10" rx="2" fill="var(--success)"/>`,
		},
		{
			label: "Critical",
			draw: (x, y) => `<rect x="${x}" y="${y}" width="10" height="10" rx="2" fill="var(--error)"/>`,
		},
		{
			label: "Non-critical",
			draw: (x, y) =>
				`<rect x="${x}" y="${y}" width="10" height="10" rx="2" fill="var(--accent)" fill-opacity="0.8"/>`,
		},
		{
			label: "Unknown (?)",
			draw: (x, y) =>
				`<rect x="${x}" y="${y}" width="10" height="10" rx="2" fill="var(--surface)" fill-opacity="0.35" stroke="var(--warning)" stroke-width="1.5" stroke-dasharray="3 2"/>`,
		},
	];
	let lx = padX;
	for (const item of legendItems) {
		lines.push(`  ${item.draw(lx, legendY - 9)}`);
		lines.push(
			`  <text x="${lx + 15}" y="${legendY}" font-size="11" fill="var(--muted)">${escapeXml(item.label)}</text>`,
		);
		lx += 26 + item.label.length * 7;
	}

	// Axis line & ticks
	lines.push(
		`  <line x1="${trackLeft}" y1="${axisY}" x2="${trackRight}" y2="${axisY}" stroke="var(--border)" stroke-width="1"/>`,
	);

	const ticks: Array<{ x: number; label: string; anchor: string }> = [];
	if (leftTrueSpan > 0 && leftPx >= 56) {
		ticks.push({
			x: trackLeft,
			label: compressLeft ? `◀ -${formatDuration(leftTrueSpan, "time")}` : `-${formatDuration(leftTrueSpan, "time")}`,
			anchor: "start",
		});
	}
	ticks.push({ x: nowX, label: "NOW", anchor: leftTrueSpan === 0 ? "start" : remAxisMax === 0 ? "end" : "middle" });
	if (remAxisMax > 0 && rightPx >= 90) {
		const mid = remAxisMax / 2;
		const midX = xRight(mid);
		if (midX - nowX >= 42 && trackRight - midX >= 42) {
			ticks.push({
				x: midX,
				label: `+${formatDuration(mid, schedule.unitMode)}`,
				anchor: "middle",
			});
		}
		ticks.push({
			x: trackRight,
			label: `+${formatDuration(remAxisMax, schedule.unitMode)}`,
			anchor: "end",
		});
	} else if (remAxisMax > 0 && rightPx >= 36) {
		ticks.push({
			x: trackRight,
			label: `+${formatDuration(remAxisMax, schedule.unitMode)}`,
			anchor: "end",
		});
	}

	for (const tick of ticks) {
		const isNow = tick.label === "NOW";
		lines.push(
			`  <line x1="${tick.x.toFixed(1)}" y1="${axisY - 3}" x2="${tick.x.toFixed(1)}" y2="${axisY + 3}" stroke="${isNow ? "var(--fg)" : "var(--border)"}" stroke-width="1"/>`,
		);
		lines.push(
			`  <text x="${tick.x.toFixed(1)}" y="${axisY - 7}" font-size="11"${isNow ? ' font-weight="700"' : ""} text-anchor="${tick.anchor}" fill="${isNow ? "var(--fg)" : "var(--muted)"}">${escapeXml(tick.label)}</text>`,
		);
	}

	// Task rows
	const minBarW = 6;
	for (let i = 0; i < orderedTasks.length; i++) {
		const task = orderedTasks[i]!;
		const rowTop = rowsTop + i * rowHeight;
		const barY = rowTop + Math.floor((rowHeight - barHeight) / 2);
		const textY = rowTop + Math.floor(rowHeight / 2) + 4;

		if (i > 0) {
			lines.push(
				`  <line x1="${padX}" y1="${rowTop}" x2="${width - padX}" y2="${rowTop}" stroke="var(--border)" stroke-opacity="0.35" stroke-width="1"/>`,
			);
		}

		const displayLabel = truncateLabel(task.title, 24);
		const labelFill = task.status === "done" ? "var(--muted)" : "var(--fg)";
		lines.push(
			`  <text x="${padX}" y="${textY}" font-size="13" fill="${labelFill}">${escapeXml(displayLabel)}</text>`,
		);

		const endLabel = taskEndLabel(task, schedule.unitMode);
		let labelAnchorX = nowX + 8;

		if (task.status === "done") {
			const seg = doneSegments.get(task.id)!;
			const rawX1 = xLeft(-seg.start);
			const rawX2 = xLeft(-seg.end);
			const bx = Math.max(trackLeft, rawX1);
			const bw = Math.max(minBarW, Math.min(trackRight, rawX2) - bx);
			const clampedX = bx + bw > nowX ? Math.max(trackLeft, nowX - bw) : bx;
			lines.push(
				`  <rect x="${clampedX.toFixed(1)}" y="${barY}" width="${bw.toFixed(1)}" height="${barHeight}" rx="3" fill="var(--success)"/>`,
			);
			labelAnchorX = Math.max(nowX, clampedX + bw) + 8;
		} else {
			// Elapsed portion left of NOW for in_progress tasks
			if (task.status === "in_progress" && (task.elapsedSec ?? 0) > 0 && schedule.unitMode === "time") {
				const ex1 = Math.max(trackLeft, xLeft(task.elapsedSec!));
				const ew = Math.max(minBarW, nowX - ex1);
				const eStart = Math.max(trackLeft, nowX - ew);
				lines.push(
					`  <rect x="${eStart.toFixed(1)}" y="${barY}" width="${ew.toFixed(1)}" height="${barHeight}" rx="3" fill="var(--success)"/>`,
				);
			}

			// Remaining portion right of NOW
			const rawX1 = xRight(task.schedStart);
			const rawX2 = xRight(task.schedEnd);
			const bx = Math.min(trackRight - minBarW, Math.max(nowX, rawX1));
			const bw = Math.max(minBarW, Math.min(trackRight, rawX2) - bx);

			if (task.provenance === "unknown") {
				const strokeColor = task.isCritical ? "var(--error)" : "var(--warning)";
				lines.push(
					`  <rect x="${bx.toFixed(1)}" y="${barY}" width="${bw.toFixed(1)}" height="${barHeight}" rx="3" fill="var(--surface)" fill-opacity="0.35" stroke="${strokeColor}" stroke-width="2" stroke-dasharray="5 3"/>`,
				);
			} else if (task.isCritical) {
				lines.push(
					`  <rect x="${bx.toFixed(1)}" y="${barY}" width="${bw.toFixed(1)}" height="${barHeight}" rx="3" fill="var(--error)"/>`,
				);
			} else {
				lines.push(
					`  <rect x="${bx.toFixed(1)}" y="${barY}" width="${bw.toFixed(1)}" height="${barHeight}" rx="3" fill="var(--accent)" fill-opacity="0.8"/>`,
				);
			}
			labelAnchorX = bx + bw + 8;
		}

		const endFill = task.isCritical ? "var(--fg)" : "var(--muted)";
		lines.push(
			`  <text x="${Math.min(width - padX - 4, labelAnchorX).toFixed(1)}" y="${textY}" font-size="12" fill="${endFill}">${escapeXml(endLabel)}</text>`,
		);
	}

	// Vertical NOW line spanning all task rows
	const nowBottom = rowsTop + orderedTasks.length * rowHeight;
	lines.push(
		`  <line x1="${nowX.toFixed(1)}" y1="${axisY}" x2="${nowX.toFixed(1)}" y2="${nowBottom}" stroke="var(--fg)" stroke-opacity="0.7" stroke-width="1.5" stroke-dasharray="3 3"/>`,
	);

	lines.push("</svg>");
	return lines.join("\n");
}

// =============================================================================
// Markdown Table Renderer (Auto-Graph Safe)
// =============================================================================

export function renderCompletionSummary(schedule: ScheduleResult): string {
	const doneCount = schedule.counts.done;
	const remainingCount = schedule.counts.inProgress + schedule.counts.pending;
	if (remainingCount === 0) {
		const doneSum = schedule.tasks
			.filter(t => t.status === "done")
			.reduce((sum, t) => sum + (t.measuredSec ?? 0), 0);
		return `**Completed:** all ${doneCount} task${doneCount === 1 ? "" : "s"} finished (${formatDuration(doneSum, "time")} measured)`;
	}
	if (schedule.unitMode === "units") {
		return `**Estimated completion:** uncalibrated (${formatDuration(schedule.makespanExp, "units")} on critical path; record ≥1 task to anchor clock time)`;
	}
	const clockRange = formatClockRange(schedule.nowMs, schedule.makespanLow, schedule.makespanHigh, schedule.timeZone);
	const clockExp = schedule.etaClockExp ?? `${formatClockTarget(schedule.nowMs, schedule.makespanExp, schedule.timeZone).text} ${schedule.timeZoneShort}`;
	const remRange = formatRange(schedule.makespanLow, schedule.makespanHigh, "time");
	const remExp = formatDuration(schedule.makespanExp, "time");
	return `**Estimated completion:** ${clockRange} (~${clockExp}, \`${schedule.timeZone}\`) · **Remaining:** ${remRange} (~${remExp})`;
}

export function renderMarkdownTable(schedule: ScheduleResult): string {
	const rows: string[] = [];
	rows.push("| Task | State | Path | Estimate | Deps |");
	rows.push("| --- | --- | --- | --- | --- |");

	for (const task of orderTasksForDisplay(schedule).orderedTasks) {
		const taskLabel = escapeMdCell(`${task.id} ${task.title}`);
		const stateLabel =
			task.status === "done" ? "done" : task.status === "in_progress" ? "in_progress" : "pending";
		const pathLabel =
			task.status === "done"
				? "—"
				: task.isCritical
					? "**critical**"
					: schedule.workers !== undefined
						? "queued"
						: "parallel";

		let estimateLabel: string;
		if (task.status === "done") {
			const dur = formatDuration(task.measuredSec ?? task.estExp, "time");
			const ev = task.evidence ?? "log";
			estimateLabel = `measured · ${dur} (${ev})`;
		} else if (task.status === "in_progress") {
			const range = formatRange(
				task.remLow,
				task.remHigh,
				schedule.unitMode,
				task.provenance === "unknown" ? "?" : "",
			);
			const prefix = task.provenance === "unknown" ? "unknown" : "extrap";
			const elapsed = task.elapsedSec ?? 0;
			if (task.overrun) {
				estimateLabel = `${prefix} · ${range} (overrun, ${formatDuration(elapsed, "time")} elapsed)`;
			} else if (elapsed > 0 && schedule.unitMode === "time") {
				estimateLabel = `${prefix} · ${range} (${formatDuration(elapsed, "time")} elapsed)`;
			} else {
				estimateLabel = `${prefix} · ${range}`;
			}
		} else if (task.provenance === "unknown") {
			const range = formatRange(task.remLow, task.remHigh, schedule.unitMode, "?");
			estimateLabel = `unknown · ${range}`;
		} else {
			const range = formatRange(task.remLow, task.remHigh, schedule.unitMode);
			estimateLabel = `extrap · ${range}`;
		}

		const depsLabel = task.deps.length > 0 ? task.deps.join(", ") : "—";
		rows.push(`| ${taskLabel} | ${stateLabel} | ${pathLabel} | ${escapeMdCell(estimateLabel)} | ${escapeMdCell(depsLabel)} |`);
	}

	return rows.join("\n");
}

// =============================================================================
// CLI
// =============================================================================

function printUsage(): void {
	console.log(`Usage: bun skills/eta/scripts/eta.ts <command> [options]

Commands:
  start <id> <title> [--size S|M|L|XL] [--tag <cat>] [--log <path>] [--now <iso|ms>]
  done <id> [--title <title>] [--size S|M|L|XL] [--tag <cat>] [--note <str>] [--log <path>] [--now <iso|ms>]
  record <id> <title> --duration <dur> --evidence <src> [--size S|M|L|XL] [--tag <cat>] [--log <path>] [--now <iso|ms>]
  import-git [--since <spec>] [--limit <N=20>] [--max-gap <dur=8h>] [--size S|M|L|XL] [--tag <cat>] [--log <path>]
  log [--limit <N=20>] [--log <path>] [--json]
  render [--plan <file>] [--workers <N>] [--tz <IANA>] [--format both|svg|md|json] [--log <path>] [--now <iso|ms>] [--width <W=760>]`);
}

function readPlanInput(planFile?: string): PlanInput {
	let raw: string;
	if (planFile) {
		if (!existsSync(planFile)) throw new Error(`Plan file not found: ${planFile}`);
		raw = readFileSync(planFile, "utf8");
	} else {
		if (process.stdin.isTTY) {
			throw new Error(
				'No plan input provided. Pass --plan <file.json> or pipe JSON via stdin (e.g. \'{"tasks":[{"id":"T1","title":"...","status":"pending"}]}\').',
			);
		}
		raw = readFileSync(0, "utf8");
	}
	if (!raw.trim()) {
		throw new Error("Plan JSON input is empty. Provide a JSON object with a non-empty 'tasks' array.");
	}
	try {
		return JSON.parse(raw) as PlanInput;
	} catch (err) {
		throw new Error(`Invalid plan JSON: ${err instanceof Error ? err.message : String(err)}`);
	}
}

function runCli(argv: string[]): void {
	const [command, ...rest] = argv;
	if (!command || command === "--help" || command === "-h") {
		printUsage();
		return;
	}

	const { positionals, flags } = parseArgs(rest);
	const logPath = getStringFlag(flags, "log") ?? resolveDefaultLogPath();

	switch (command) {
		case "start": {
			const [id, ...titleParts] = positionals;
			if (!id || titleParts.length === 0) {
				throw new Error("Usage: start <id> <title> [--size S|M|L|XL] [--tag <cat>] [--log <path>] [--now <iso|ms>]");
			}
			const event = startTask(logPath, {
				id,
				title: titleParts.join(" "),
				size: assertSize(getStringFlag(flags, "size")),
				tag: getStringFlag(flags, "tag"),
				nowMs: parseNowMs(getStringFlag(flags, "now")),
			});
			console.log(`Started ${event.id} ("${event.title}") at ${new Date(event.ts).toISOString()} -> ${logPath}`);
			return;
		}
		case "done": {
			const [id] = positionals;
			if (!id) {
				throw new Error(
					"Usage: done <id> [--title <title>] [--size S|M|L|XL] [--tag <cat>] [--note <str>] [--log <path>] [--now <iso|ms>]",
				);
			}
			const event = finishTask(logPath, {
				id,
				title: getStringFlag(flags, "title"),
				size: assertSize(getStringFlag(flags, "size")),
				tag: getStringFlag(flags, "tag"),
				note: getStringFlag(flags, "note"),
				nowMs: parseNowMs(getStringFlag(flags, "now")),
			});
			console.log(
				`Done ${event.id}: ${formatDuration(event.durationSec, "time")} (${event.evidence}) -> ${logPath}`,
			);
			return;
		}
		case "record": {
			const [id, ...titleParts] = positionals;
			const durationRaw = getStringFlag(flags, "duration");
			const evidence = getStringFlag(flags, "evidence");
			if (!id || titleParts.length === 0 || !durationRaw || !evidence) {
				throw new Error(
					"Usage: record <id> <title> --duration <dur> --evidence <source> [--size S|M|L|XL] [--tag <cat>] [--log <path>] [--now <iso|ms>]",
				);
			}
			const event = recordTask(logPath, {
				id,
				title: titleParts.join(" "),
				durationSec: parseDuration(durationRaw),
				evidence,
				size: assertSize(getStringFlag(flags, "size")),
				tag: getStringFlag(flags, "tag"),
				nowMs: parseNowMs(getStringFlag(flags, "now")),
			});
			console.log(
				`Recorded ${event.id}: ${formatDuration(event.durationSec, "time")} (${event.evidence}) -> ${logPath}`,
			);
			return;
		}
		case "import-git": {
			const limitRaw = getStringFlag(flags, "limit");
			const maxGapRaw = getStringFlag(flags, "max-gap");
			const res = importGit(logPath, {
				since: getStringFlag(flags, "since"),
				limit: limitRaw !== undefined ? Number(limitRaw) : undefined,
				maxGapSec: maxGapRaw !== undefined ? parseDuration(maxGapRaw) : undefined,
				size: assertSize(getStringFlag(flags, "size")),
				tag: getStringFlag(flags, "tag"),
			});
			console.log(
				`Imported ${res.imported} commit delta(s); skipped ${res.skippedIdleGaps} idle/non-positive gap(s), ${res.skippedExisting} already logged -> ${logPath}`,
			);
			return;
		}
		case "log": {
			const limitRaw = getStringFlag(flags, "limit");
			const limit = limitRaw !== undefined ? Number(limitRaw) : 20;
			const events = readLog(logPath);
			const { activeStarts, doneById } = indexLog(events);
			const active = Array.from(activeStarts.values());
			const recentDone = Array.from(doneById.values()).slice(-limit);
			const nowMs = parseNowMs(getStringFlag(flags, "now"));

			if (flags.get("json") === true) {
				console.log(JSON.stringify({ logPath, active, done: recentDone }, null, 2));
				return;
			}
			console.log(`Log: ${logPath}`);
			console.log(`Active (${active.length}):`);
			for (const s of active) {
				const elapsed = Math.max(0, Math.round((nowMs - s.ts) / 1000));
				console.log(`  - ${s.id} ${s.title} (${formatDuration(elapsed, "time")} elapsed)`);
			}
			console.log(`Completed (${recentDone.length} shown of ${doneById.size}):`);
			for (const d of recentDone) {
				const meta = [d.size ?? "M", d.tag].filter(Boolean).join(",");
				console.log(`  - ${d.id} ${d.title} [${meta}]: ${formatDuration(d.durationSec, "time")} (${d.evidence})`);
			}
			return;
		}
		case "render": {
			const format = getStringFlag(flags, "format") ?? "both";
			if (!["both", "svg", "md", "json"].includes(format)) {
				throw new Error(`Invalid --format "${format}". Expected both, svg, md, or json.`);
			}
			const workersRaw = getStringFlag(flags, "workers");
			const workers = workersRaw !== undefined ? Number(workersRaw) : undefined;
			const widthRaw = getStringFlag(flags, "width");
			const width = widthRaw !== undefined ? Number(widthRaw) : undefined;
			const timeZone = getStringFlag(flags, "tz");
			const nowMs = parseNowMs(getStringFlag(flags, "now"));
			const plan = readPlanInput(getStringFlag(flags, "plan"));
			const events = readLog(logPath);
			const schedule = buildSchedule(plan, events, { nowMs, workers, timeZone });

			if (format === "json") {
				console.log(JSON.stringify(schedule, null, 2));
			} else if (format === "svg") {
				console.log(renderSvg(schedule, { width }));
			} else if (format === "md") {
				console.log(`${renderCompletionSummary(schedule)}\n\n${renderMarkdownTable(schedule)}`);
			} else {
				console.log(
					`\`\`\`svg\n${renderSvg(schedule, { width })}\n\`\`\`\n\n${renderCompletionSummary(schedule)}\n\n${renderMarkdownTable(schedule)}`,
				);
			}
			return;
		}
		default:
			throw new Error(`Unknown command "${command}". Run with --help for usage.`);
	}
}

if (import.meta.main) {
	try {
		runCli(process.argv.slice(2));
	} catch (err) {
		console.error(`eta error: ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	}
}
