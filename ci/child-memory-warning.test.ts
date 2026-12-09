import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import * as pluginLoader from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import type * as ChildMemoryWarning from "../agent/extensions/child-memory-warning/index.ts";
import { DarwinProcesses } from "../agent/extensions/child-memory-warning/native.ts";

const TICK_MS = 20;
const TICK_LIMIT = 500;
const darwinOnly = test.skipIf(process.platform !== "darwin");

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

let cases = 0;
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

function hog(delayMs: number): string {
	return `setTimeout(() => { globalThis.hog = Buffer.alloc(256 * 1024 * 1024, 1); }, ${delayMs}); setInterval(() => {}, 1000);`;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function kill(pid: number): void {
	if (alive(pid)) process.kill(pid, "SIGKILL");
}

function spawnHog(): number {
	const child = Bun.spawn([process.execPath, "-e", hog(0)], { stdout: "ignore", stderr: "ignore" });
	cleanups.push(() => kill(child.pid));
	return child.pid;
}

async function spawnOrphanedHog(): Promise<number> {
	const parent = Bun.spawn(["sh", "-c", '"$0" -e "$1" >/dev/null 2>&1 & echo $!; sleep 1', process.execPath, hog(1500)], {
		stdout: "pipe",
		stderr: "ignore",
	});
	const pid = Number((await new Response(parent.stdout).text()).trim());
	cleanups.push(() => kill(pid));
	expect(await parent.exited).toBe(0);
	return pid;
}

async function boot(cwd: string) {
	cases += 1;
	// Never import index.ts statically: its module-global lifetime starts one monitor per module instance.
	const extension: typeof ChildMemoryWarning = await import(`../agent/extensions/child-memory-warning/index.ts?case=${cases}`);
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
	// SAFETY: the extension calls only on, logger and sendUserMessage on its ExtensionAPI.
	const pi = {
		logger: { info: log, warn: log, error: log, debug: () => {} },
		on(name: string, handler: Handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		sendUserMessage: (text: string, options: unknown) => sent.push({ text, options }),
	} as unknown as ExtensionAPI;
	// SAFETY: the extension reads only cwd, agent, isIdle, ui.notify, setInterval and clearTimer from its context.
	const ctx = {
		cwd,
		agent: { kind: "main", id: "main-1", name: "main" },
		isIdle: () => true,
		ui: { notify: (text: string, level: unknown) => notes.push({ text, level }) },
		setInterval: (callback: () => void) => {
			// Never fake this clock: scans finish on a worker thread and child processes allocate in real time.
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
	} as unknown as ExtensionContext;
	extension.default(pi);
	const emit = async (name: string) => {
		for (const handler of handlers.get(name) ?? []) await handler({ type: name }, ctx);
	};
	cleanups.push(async () => {
		await emit("session_shutdown");
		for (const timer of timers) clearInterval(timer);
	});
	return { emit, wait, quiet, notes, sent, logs, timers, cleared: () => cleared };
}

darwinOnly(
	"an orphaned descendant over the threshold gets one UI warning and one agent message, stays alive, and the main thread never scans processes",
	async () => {
		const cwd = temp("child-memory-orphan-");
		writeThreshold(cwd, 0.1);
		const scans = (["snapshot", "process", "footprint", "command"] as const).map((method) => spyOn(DarwinProcesses.prototype, method));
		cleanups.push(() => {
			for (const scan of scans) scan.mockRestore();
		});
		const host = await boot(cwd);
		await host.emit("session_start");
		const pid = await spawnOrphanedHog();
		await host.wait("alert", () => host.sent.length > 0);
		expect(scans.map((scan) => scan.mock.calls.length)).toEqual([0, 0, 0, 0]);
		await host.quiet(30);

		expect(host.sent).toHaveLength(1);
		expect(host.sent[0]?.text).toContain(`PID ${pid}，PPID 1，孤儿：是`);
		expect(host.sent[0]?.text).toContain("阈值 > 0.1 GiB");
		expect(host.sent[0]?.text).toContain("仅告警，未结束该进程。");
		expect(host.sent[0]?.options).toEqual({ attribution: "agent" });
		expect(host.notes).toHaveLength(1);
		expect(host.notes[0]?.level).toBe("warning");
		expect(host.notes[0]?.text).toContain(`PID ${pid}`);
		expect(alive(pid)).toBe(true);
	},
	30_000,
);

darwinOnly(
	"the threshold is read once while its setting files stay unchanged, and an edited, invalid or restored value applies at the next scan",
	async () => {
		const cwd = temp("child-memory-settings-");
		writeThreshold(cwd, 64);
		const reads = spyOn(pluginLoader, "getPluginSettings");
		const posts = spyOn(Worker.prototype, "postMessage");
		const terminations = spyOn(Worker.prototype, "terminate");
		cleanups.push(() => {
			reads.mockRestore();
			posts.mockRestore();
			terminations.mockRestore();
		});
		const host = await boot(cwd);
		await host.emit("session_start");
		const first = spawnHog();
		await host.quiet(30);

		expect(reads).toHaveBeenCalledTimes(1);
		expect(posts.mock.calls.length).toBeGreaterThanOrEqual(10);
		expect(host.sent).toHaveLength(0);

		writeThreshold(cwd, 0.1);
		await host.wait("alert under the lowered threshold", () => host.sent.length === 1);
		expect(host.sent[0]?.text).toContain(`PID ${first}，`);
		expect(host.sent[0]?.text).toContain("阈值 > 0.1 GiB");

		writeThreshold(cwd, -1);
		await host.wait("config warning", () => host.notes.length === 2);
		expect(host.notes[1]?.text).toContain("child-memory-warning.thresholdGiB");
		const second = spawnHog();
		await host.quiet(30);
		const settled = reads.mock.calls.length;
		const scansBefore = posts.mock.calls.length;
		await host.quiet(30);
		expect(posts.mock.calls.length - scansBefore).toBeGreaterThanOrEqual(10);
		expect(reads.mock.calls.length).toBe(settled);
		expect(host.sent).toHaveLength(1);

		writeThreshold(cwd, 0.1);
		await host.wait("alert after the threshold is restored", () => host.sent.length === 2);
		expect(host.sent[1]?.text).toContain(`PID ${second}，`);
		await host.quiet(30);
		expect(host.sent).toHaveLength(2);
		expect(host.notes.filter((note) => note.text.includes("child-memory-warning.thresholdGiB"))).toHaveLength(1);

		await host.emit("session_shutdown");
		expect(host.cleared()).toBe(1);
		expect(terminations).toHaveBeenCalledTimes(1);
	},
	30_000,
);

test("off macOS the monitor logs that it is disabled and starts no timer", async () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { value: "linux" });
	cleanups.push(() => {
		if (platform !== undefined) Object.defineProperty(process, "platform", platform);
	});
	const host = await boot(temp("child-memory-linux-"));
	await host.emit("session_start");

	expect(host.logs).toEqual(["child-memory-warning: disabled (darwin only)"]);
	expect(host.timers).toHaveLength(0);
});
