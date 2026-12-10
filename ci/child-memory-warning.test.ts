import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { stubExtensionApi, stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import type * as ChildMemoryWarning from "../agent/extensions/child-memory-warning/index.ts";
import { DarwinProcesses } from "../agent/extensions/child-memory-warning/native.ts";
import { loggerOf, uiContext } from "./host-fixtures.ts";

const TICK_MS = 20;
const TICK_LIMIT = 500;
const TINY_GIB = 0.0001;
const darwinOnly = test.skipIf(process.platform !== "darwin");
const offMacOnly = test.skipIf(process.platform === "darwin");

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface Note {
	readonly text: string;
	readonly level: unknown;
}

interface Sent {
	readonly text: string;
	readonly options: unknown;
}

interface Waiter {
	readonly label: string;
	readonly done: () => boolean;
	readonly deadline: number;
	readonly resolve: () => void;
	readonly reject: (error: Error) => void;
}

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function temp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function writeThreshold(cwd: string, value: number): void {
	mkdirSync(join(cwd, ".omp"), { recursive: true });
	writeFileSync(
		join(cwd, ".omp", "plugin-overrides.json"),
		JSON.stringify({ settings: { "omp-config": { "child-memory-warning.thresholdGiB": value } } }),
	);
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function spawnSleep(): number {
	const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
	cleanups.push(() => child.kill("SIGKILL"));
	return child.pid;
}

async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = "";
	while (!text.includes("\n")) {
		const chunk = await reader.read();
		if (chunk.done) break;
		text += decoder.decode(chunk.value, { stream: true });
	}
	reader.releaseLock();
	return text.trim();
}

async function spawnHeldOrphan(release: string): Promise<{ readonly pid: number; readonly parent: Bun.Subprocess }> {
	const parent = Bun.spawn(["sh", "-c", 'sleep 30 >/dev/null 2>&1 & echo $!; while [ ! -e "$0" ]; do sleep 0.02; done', release], {
		stdout: "pipe",
		stderr: "ignore",
	});
	const pid = Number(await firstLine(parent.stdout));
	cleanups.push(() => {
		parent.kill("SIGKILL");
		if (alive(pid)) process.kill(pid, "SIGKILL");
	});
	return { pid, parent };
}

function agentAlerts(sent: readonly Sent[], pid: number): Sent[] {
	return sent.filter((entry) => entry.text.startsWith(`子进程内存超限：PID ${pid}，`));
}

function uiAlerts(notes: readonly Note[], pid: number): Note[] {
	return notes.filter((note) => new RegExp(`(?<!P)PID ${pid}[,，]`).test(note.text));
}

async function boot(cwd: string) {
	const extension: typeof ChildMemoryWarning = await import(
		`../agent/extensions/child-memory-warning/index.ts?case=${crypto.randomUUID()}`
	);
	const handlers = new Map<string, Handler[]>();
	const notes: Note[] = [];
	const sent: Sent[] = [];
	const logs: string[] = [];
	const timers: Timer[] = [];
	const waiters: Waiter[] = [];
	let ticks = 0;
	let cleared = 0;
	const settle = () => {
		for (const waiter of [...waiters]) {
			if (waiter.done()) {
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.resolve();
			} else if (ticks >= waiter.deadline) {
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.reject(new Error(`no ${waiter.label} within ${TICK_LIMIT} monitor ticks`));
			}
		}
	};
	const wait = (label: string, done: () => boolean): Promise<void> => {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		waiters.push({ label, done, deadline: ticks + TICK_LIMIT, resolve, reject });
		settle();
		return promise;
	};
	const quiet = (count: number): Promise<void> => {
		const mark = ticks;
		return wait(`${count} more ticks`, () => ticks >= mark + count);
	};
	const log = (message: string) => logs.push(message);
	const pi = stubExtensionApi({
		logger: loggerOf({ info: log, warn: log, error: log }),
		on<F extends Handler>(name: string, handler: F) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		async sendUserMessage(content, options) {
			const text = typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join("");
			sent.push({ text, options });
		},
	});
	const ctx = stubExtensionContext({
		cwd,
		agent: { kind: "main", id: "main-1", name: "main", depth: 0 },
		isIdle: () => true,
		ui: uiContext({ notify: (text, level) => notes.push({ text, level }) }),
		setInterval: (callback: () => void) => {
			const timer = setInterval(() => {
				ticks += 1;
				callback();
				settle();
			}, TICK_MS);
			timers.push(timer);
			return timer;
		},
		clearTimer: (timer: Timer) => {
			cleared += 1;
			clearInterval(timer);
		},
	});
	extension.default(pi);
	const emit = async (name: string) => {
		for (const handler of handlers.get(name) ?? []) await handler({ type: name }, ctx);
	};
	cleanups.push(async () => {
		await emit("session_shutdown");
		for (const timer of timers) clearInterval(timer);
	});
	return { emit, wait, quiet, notes, sent, logs, timers, ticks: () => ticks, cleared: () => cleared };
}

darwinOnly(
	"the macOS process source reads a spawned child's parent, group, start time, footprint and argv, and drops it once it exits",
	async () => {
		const source = new DarwinProcesses();
		const spawnedAt = Date.now();
		const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
		try {
			const own = source.process(process.pid);
			const record = source.process(child.pid);
			if (own === null || record === null) throw new Error("the process source cannot read this process or its child");
			expect(record).toEqual({ pid: child.pid, parentPid: process.pid, groupId: own.groupId, startedAt: record.startedAt });
			expect(record.startedAt).toBeGreaterThanOrEqual(own.startedAt);
			expect(Math.abs(record.startedAt / 1000 - spawnedAt)).toBeLessThan(5_000);
			const snapshot = source.snapshot();
			if (snapshot.kind !== "available") throw new Error(snapshot.reason);
			expect(snapshot.snapshot.processes.get(child.pid)).toEqual(record);
			expect(snapshot.snapshot.processes.get(process.pid)).toEqual(own);
			expect(source.footprint(child.pid)).toBeGreaterThan(0);
			expect(source.command(child.pid)).toBe("sleep 30");
			child.kill("SIGKILL");
			await child.exited;
			expect(source.process(child.pid)).toBeNull();
		} finally {
			child.kill("SIGKILL");
			source.close();
		}
	},
);

darwinOnly(
	"through the real worker, each descendant over the threshold, including one orphaned to PID 1, gets one UI warning and one agent message and stays alive; an invalid threshold pauses alerts with one warning while ownership is still tracked",
	async () => {
		const cwd = temp("child-memory-warning-");
		const probe = new DarwinProcesses();
		cleanups.push(() => probe.close());
		writeThreshold(cwd, 64);
		const host = await boot(cwd);
		await host.emit("session_start");
		const direct = spawnSleep();
		const release = join(cwd, "release");
		const orphan = await spawnHeldOrphan(release);
		await host.quiet(25);
		expect(host.sent).toEqual([]);

		writeFileSync(release, "");
		expect(await orphan.parent.exited).toBe(0);
		await host.wait("orphan reparented to PID 1", () => probe.process(orphan.pid)?.parentPid === 1);
		writeThreshold(cwd, TINY_GIB);
		await host.wait(
			"alerts for both descendants",
			() => agentAlerts(host.sent, direct).length > 0 && agentAlerts(host.sent, orphan.pid).length > 0,
		);
		expect(agentAlerts(host.sent, direct)[0]?.text).toContain(`PID ${direct}，PPID ${process.pid}，孤儿：否`);
		expect(agentAlerts(host.sent, orphan.pid)[0]?.text).toContain(`PID ${orphan.pid}，PPID 1，孤儿：是`);
		for (const pid of [direct, orphan.pid]) {
			const [message] = agentAlerts(host.sent, pid);
			expect(message?.text).toContain(`阈值 > ${TINY_GIB} GiB`);
			expect(message?.text).toContain("命令：sleep 30");
			expect(message?.text).toContain("仅告警，未结束该进程。");
			expect(message?.options).toEqual({ attribution: "agent" });
			expect(uiAlerts(host.notes, pid).map((note) => note.level)).toEqual(["warning"]);
		}

		writeThreshold(cwd, -1);
		await host.wait("config warning", () => host.notes.some((note) => note.text.includes("child-memory-warning.thresholdGiB")));
		const late = spawnSleep();
		await host.quiet(25);
		expect(agentAlerts(host.sent, late)).toEqual([]);

		writeThreshold(cwd, TINY_GIB);
		await host.wait("alert after the threshold is restored", () => agentAlerts(host.sent, late).length > 0);
		await host.quiet(25);
		for (const pid of [direct, orphan.pid, late]) {
			expect(agentAlerts(host.sent, pid)).toHaveLength(1);
			expect(uiAlerts(host.notes, pid)).toHaveLength(1);
			expect(alive(pid)).toBe(true);
		}
		expect(host.notes.filter((note) => note.text.includes("child-memory-warning.thresholdGiB"))).toHaveLength(1);
		expect(host.logs.filter((line) => line.includes("child-memory-warning.thresholdGiB"))).toHaveLength(1);

		await host.emit("session_shutdown");
		expect(host.cleared()).toBe(1);
		const ticks = host.ticks();
		await Bun.sleep(5 * TICK_MS);
		expect(host.ticks()).toBe(ticks);
	},
	30_000,
);

offMacOnly("off macOS the monitor logs that it is disabled and starts no timer", async () => {
	const host = await boot(temp("child-memory-warning-off-mac-"));
	await host.emit("session_start");

	expect(host.logs).toEqual(["child-memory-warning: disabled (darwin only)"]);
	expect(host.timers).toHaveLength(0);
});
