import { describe, expect, test } from "bun:test";
import type { Alert } from "../agent/extensions/child-memory-warning/protocol.ts";
import { type ProcessRecord, type ProcessSource, ProcessTracker } from "../agent/extensions/child-memory-warning/tracker.ts";

const MIB = 1024 ** 2;
const THRESHOLD = 100 * MIB;
const SMALL = 10 * MIB;
const LARGE = 500 * MIB;

const ROOT: ProcessRecord = { pid: 100, parentPid: 50, groupId: 100, startedAt: 1_000 };

interface Running {
	readonly record: ProcessRecord;
	readonly bytes: number | null;
	readonly command: string;
}

interface Step {
	readonly running: readonly Running[];
	readonly unreadable?: readonly number[];
	readonly afterFootprint?: { readonly pid: number; readonly becomes: Running | null };
}

function proc(pid: number, parentPid: number, startedAt: number, bytes: number | null, groupId: number = ROOT.groupId): Running {
	return { record: { pid, parentPid, groupId, startedAt }, bytes, command: `cmd ${pid}@${startedAt}` };
}

const SHELL = proc(50, 1, 500, SMALL, 50);
const OMP = { record: ROOT, bytes: LARGE, command: "omp" };
const JOB_SIBLING = proc(60, 50, 1_500, LARGE, ROOT.groupId);
const UNRELATED = proc(900, 1, 1_200, LARGE, 900);

function world(...processes: readonly Running[]): readonly Running[] {
	return [SHELL, OMP, JOB_SIBLING, UNRELATED, ...processes];
}

function source(step: Step): ProcessSource {
	const running = new Map(step.running.map((entry) => [entry.record.pid, entry]));
	const unreadable = new Set(step.unreadable ?? []);
	return {
		snapshot: () => ({
			kind: "available",
			snapshot: {
				processes: new Map([...running].filter(([pid]) => !unreadable.has(pid)).map(([pid, entry]) => [pid, entry.record])),
				pids: new Set(running.keys()),
			},
		}),
		process: (pid) => running.get(pid)?.record ?? null,
		footprint: (pid) => {
			const bytes = running.get(pid)?.bytes ?? null;
			const change = step.afterFootprint;
			if (change?.pid === pid) {
				if (change.becomes === null) running.delete(pid);
				else running.set(pid, change.becomes);
			}
			return bytes;
		},
		command: (pid) => running.get(pid)?.command ?? "(command unavailable)",
		close: () => {},
	};
}

function scan(tracker: ProcessTracker, step: Step, thresholdBytes: number | null = THRESHOLD): Alert[] {
	const reply = tracker.scan(source(step), { kind: "scan", id: 1, thresholdBytes });
	if (reply.kind !== "scanned") throw new Error(`expected a scanned reply, got ${reply.kind}: ${reply.reason}`);
	return [...reply.alerts].sort((a, b) => a.pid - b.pid);
}

function alertFor(entry: Running): Alert {
	return { pid: entry.record.pid, parentPid: entry.record.parentPid, bytes: entry.bytes ?? 0, command: entry.command };
}

describe("child-memory-warning scan decision", () => {
	test("children and grandchildren over the threshold are alerted; omp itself, its job siblings, unrelated processes and pre-omp PID holders never are", () => {
		const tracker = new ProcessTracker(ROOT);
		const child = proc(200, 100, 2_000, LARGE);
		const grandchild = proc(300, 200, 3_000, LARGE);
		const olderThanOmp = proc(400, 100, 900, LARGE);
		expect(scan(tracker, { running: world(child, grandchild, olderThanOmp) })).toEqual([alertFor(child), alertFor(grandchild)]);
	});

	test("an owned descendant stays owned after its parent exits and it is reparented to PID 1, and its alert names PPID 1", () => {
		const tracker = new ProcessTracker(ROOT);
		const child = proc(200, 100, 2_000, SMALL);
		expect(scan(tracker, { running: world(child, proc(300, 200, 3_000, SMALL)) })).toEqual([]);
		const orphan = proc(300, 1, 3_000, LARGE);
		const strangerInOmpGroup = proc(310, 1, 3_100, LARGE);
		expect(scan(tracker, { running: world(orphan, strangerInOmpGroup) })).toEqual([alertFor(orphan)]);
	});

	test("an owned process whose record is unreadable during one scan keeps its ownership", () => {
		const tracker = new ProcessTracker(ROOT);
		expect(scan(tracker, { running: world(proc(200, 100, 2_000, SMALL), proc(300, 200, 3_000, SMALL)) })).toEqual([]);
		expect(scan(tracker, { running: world(proc(300, 1, 3_000, LARGE)), unreadable: [300] })).toEqual([]);
		const orphan = proc(300, 1, 3_000, LARGE);
		expect(scan(tracker, { running: world(orphan) })).toEqual([alertFor(orphan)]);
	});

	test("members of an owned process group are claimed even when no scan saw their parent, while the group leader lives or after it exits", () => {
		const tracker = new ProcessTracker(ROOT);
		const leader = proc(400, 100, 4_000, SMALL, 400);
		expect(scan(tracker, { running: world(leader) })).toEqual([]);
		const member = proc(410, 1, 4_100, LARGE, 400);
		const olderMember = proc(405, 1, 3_999, LARGE, 400);
		expect(scan(tracker, { running: world(leader, member, olderMember) })).toEqual([alertFor(member)]);
		const laterMember = proc(420, 1, 4_200, LARGE, 400);
		expect(scan(tracker, { running: world(member, laterMember) })).toEqual([alertFor(laterMember)]);
	});

	test("a group leader PID reused by an unrelated process ends the claim on that group number", () => {
		const tracker = new ProcessTracker(ROOT);
		const leader = proc(400, 100, 4_000, SMALL, 400);
		const member = proc(410, 1, 4_100, SMALL, 400);
		expect(scan(tracker, { running: world(leader, member) })).toEqual([]);
		const reusedLeader = proc(400, 1, 9_000, LARGE, 400);
		const strangerMember = proc(430, 1, 9_100, LARGE, 400);
		expect(scan(tracker, { running: world(member, reusedLeader, strangerMember) })).toEqual([]);
		const grown = proc(410, 1, 4_100, LARGE, 400);
		expect(scan(tracker, { running: world(grown, reusedLeader, strangerMember) })).toEqual([alertFor(grown)]);
	});

	test("each process is alerted exactly once across repeated scans over the threshold", () => {
		const tracker = new ProcessTracker(ROOT);
		const child = proc(200, 100, 2_000, LARGE);
		const step = { running: world(child) };
		expect([scan(tracker, step), scan(tracker, step), scan(tracker, step)]).toEqual([[alertFor(child)], [], []]);
	});

	test("a footprint equal to the threshold is not an alert; growth past it alerts once", () => {
		const tracker = new ProcessTracker(ROOT);
		expect(scan(tracker, { running: world(proc(200, 100, 2_000, THRESHOLD)) })).toEqual([]);
		const grown = proc(200, 100, 2_000, THRESHOLD + 1);
		expect(scan(tracker, { running: world(grown) })).toEqual([alertFor(grown)]);
		expect(scan(tracker, { running: world(proc(200, 100, 2_000, LARGE)) })).toEqual([]);
	});

	test("an unreadable footprint is no alert and does not use up the process's one alert", () => {
		const tracker = new ProcessTracker(ROOT);
		expect(scan(tracker, { running: world(proc(200, 100, 2_000, null)) })).toEqual([]);
		const readable = proc(200, 100, 2_000, LARGE);
		expect(scan(tracker, { running: world(readable) })).toEqual([alertFor(readable)]);
	});

	test("a paused threshold raises no alert but keeps tracking ownership, so a descendant orphaned during the pause is alerted once alerts resume", () => {
		const tracker = new ProcessTracker(ROOT);
		expect(scan(tracker, { running: world(proc(200, 100, 2_000, LARGE), proc(300, 200, 3_000, LARGE)) }, null)).toEqual([]);
		const orphan = proc(300, 1, 3_000, LARGE);
		expect(scan(tracker, { running: world(orphan) }, null)).toEqual([]);
		expect(scan(tracker, { running: world(orphan) })).toEqual([alertFor(orphan)]);
	});

	test("a reused PID is a new process: a new child on it is alerted again, an unrelated holder of it is not owned", () => {
		const tracker = new ProcessTracker(ROOT);
		const first = proc(200, 100, 2_000, LARGE);
		expect(scan(tracker, { running: world(first) })).toEqual([alertFor(first)]);
		const second = proc(200, 100, 2_500, LARGE + MIB);
		expect(scan(tracker, { running: world(second) })).toEqual([alertFor(second)]);
		expect(scan(tracker, { running: world(proc(200, 1, 3_000, LARGE, 900)) })).toEqual([]);
	});

	test("a process that exits after its footprint was read is not alerted", () => {
		const tracker = new ProcessTracker(ROOT);
		const child = proc(200, 100, 2_000, LARGE);
		expect(scan(tracker, { running: world(child), afterFootprint: { pid: 200, becomes: null } })).toEqual([]);
		expect(scan(tracker, { running: world() })).toEqual([]);
	});

	test("a PID reused after its footprint was read is not alerted for the old reading; the new process is judged on its own", () => {
		const tracker = new ProcessTracker(ROOT);
		const reuser = proc(200, 100, 2_600, LARGE + 2 * MIB);
		expect(scan(tracker, { running: world(proc(200, 100, 2_000, LARGE)), afterFootprint: { pid: 200, becomes: reuser } })).toEqual([]);
		expect(scan(tracker, { running: world(reuser) })).toEqual([alertFor(reuser)]);
	});

	test("an unavailable snapshot is reported with its reason and costs no ownership", () => {
		const tracker = new ProcessTracker(ROOT);
		expect(scan(tracker, { running: world(proc(200, 100, 2_000, SMALL), proc(300, 200, 3_000, SMALL)) })).toEqual([]);
		const unavailable: ProcessSource = {
			...source({ running: [] }),
			snapshot: () => ({ kind: "unavailable", reason: "proc_listallpids sizing failed" }),
		};
		expect(tracker.scan(unavailable, { kind: "scan", id: 9, thresholdBytes: THRESHOLD })).toEqual({
			kind: "unavailable",
			id: 9,
			reason: "proc_listallpids sizing failed",
		});
		const orphan = proc(300, 1, 3_000, LARGE);
		expect(scan(tracker, { running: world(orphan) })).toEqual([alertFor(orphan)]);
	});
});
