import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext, ToolCallEventResult, ToolResultEventResult } from "@oh-my-pi/pi-coding-agent";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { stubExtensionApi, stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import waitGuard from "../agent/extensions/wait-guard/index.ts";
import { formatWaitDuration, renderWaitGuardMessage, WAIT_GUARD_MESSAGE_TYPE } from "../agent/extensions/wait-guard/message.ts";
import { classifyWaitOutcome } from "../agent/extensions/wait-guard/state.ts";
import { loggerOf, uiContext } from "./host-fixtures.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface ScheduledTimer {
	readonly id: number;
	readonly delayMs: number;
	readonly callback: () => void;
	cleared: boolean;
	fired: boolean;
}

interface SentMessage {
	readonly message: {
		readonly customType: string;
		readonly content: string;
		readonly display: boolean;
		readonly details?: unknown;
		readonly attribution?: string;
	};
	readonly options: unknown;
}

const cleanups: (() => void)[] = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function writeOverrides(cwd: string, settings: Record<string, unknown>): void {
	mkdirSync(join(cwd, ".omp"), { recursive: true });
	writeFileSync(join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-config": settings } }));
}

function createHarness(cwd: string, options: { readonly agentKind?: "main" | "sub"; readonly activeTools?: readonly string[] } = {}) {
	const handlers = new Map<string, Handler[]>();
	const renderers = new Map<string, unknown>();
	const sent: SentMessage[] = [];
	const logs: string[] = [];
	const notes: { readonly text: string; readonly level: unknown }[] = [];
	const timers: ScheduledTimer[] = [];
	let nextTimerId = 1;
	const activeTools = [...(options.activeTools ?? ["read", "bash", "write", "wait", "todo"])];
	const log = (line: string) => logs.push(line);

	const pi = stubExtensionApi({
		events: new EventBus(),
		logger: loggerOf({ info: log, warn: log, error: log }),
		on<F extends Handler>(name: string, handler: F) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerMessageRenderer(type, renderer) {
			renderers.set(type, renderer);
		},
		sendMessage(message, opts) {
			sent.push({
				message: message as SentMessage["message"],
				options: opts,
			});
		},
		getActiveTools: () => activeTools,
	});

	const sessionManager = {} as ExtensionContext["sessionManager"];

	const ctx = stubExtensionContext({
		cwd,
		hasUI: true,
		agent: { kind: options.agentKind ?? "main", id: "agent-1", name: "agent-1", depth: options.agentKind === "sub" ? 1 : 0 },
		sessionManager,
		ui: uiContext({ notify: (text, level) => notes.push({ text, level }) }),
		setTimeout: (callback: () => void, ms?: number) => {
			const entry: ScheduledTimer = {
				id: nextTimerId++,
				delayMs: ms ?? 0,
				callback,
				cleared: false,
				fired: false,
			};
			timers.push(entry);
			return entry as unknown as Timer;
		},
		clearTimer: (timer: Timer) => {
			const entry = timer as unknown as ScheduledTimer;
			entry.cleared = true;
		},
	});

	waitGuard(pi);

	const emit = async (name: string, event: Record<string, unknown> = {}): Promise<unknown> => {
		let last: unknown;
		for (const handler of handlers.get(name) ?? []) {
			const out = await handler({ type: name, ...event }, ctx);
			if (out !== undefined) last = out;
		}
		return last;
	};

	const activeTimers = () => timers.filter((timer) => !timer.cleared && !timer.fired);
	const fireLatestTimer = () => {
		const pending = activeTimers().at(-1);
		if (pending === undefined) throw new Error("no active timer to fire");
		pending.fired = true;
		pending.callback();
	};

	return { emit, sent, logs, notes, timers, activeTimers, fireLatestTimer, renderers, activeTools };
}

function runningWaitResult(toolCallId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		toolName: "wait",
		toolCallId,
		input: {},
		content: [{ type: "text", text: "## Still Running (1)\n- `bg-1` [bash] — sleep 60\n\nNo job finished within 4m." }],
		details: { op: "wait", jobs: [{ id: "bg-1", type: "bash", status: "running", label: "sleep 60", durationMs: 240_000 }], ...extra },
		isError: false,
	};
}

function interruptedWaitResult(toolCallId: string): Record<string, unknown> {
	return {
		toolName: "wait",
		toolCallId,
		input: {},
		content: [{ type: "text", text: "Wait interrupted by message." }],
		details: { op: "wait", jobs: [], interrupted: true },
		isError: false,
	};
}

function completedWaitResult(toolCallId: string): Record<string, unknown> {
	return {
		toolName: "wait",
		toolCallId,
		input: {},
		content: [{ type: "text", text: "## Completed (1)\n### bg-1 [bash] — completed" }],
		details: { op: "wait", jobs: [{ id: "bg-1", type: "bash", status: "completed", label: "sleep 1", durationMs: 1_000 }] },
		isError: false,
	};
}

describe("wait-guard helpers", () => {
	test("classifyWaitOutcome separates unsettled, interrupted, and settled wait results", () => {
		expect(classifyWaitOutcome({ op: "wait", jobs: [], interrupted: true }, "Wait interrupted by message.", false)).toBe("interrupted");
		expect(classifyWaitOutcome({ op: "wait", jobs: [{ status: "running" }], hasNewOutput: true }, "## Still Running (1)", false)).toBe(
			"unsettled",
		);
		expect(classifyWaitOutcome({ op: "wait", jobs: [] }, "No reply within 4m. Call `wait` again.", false)).toBe("unsettled");
		expect(classifyWaitOutcome({ op: "wait", jobs: [] }, "No message from `Parent` within 5.0s.", false)).toBe("unsettled");
		expect(classifyWaitOutcome({ op: "wait", jobs: [] }, "No service finished within 4m.", false)).toBe("unsettled");
		expect(classifyWaitOutcome({ op: "wait", jobs: [{ status: "completed" }, { status: "running" }] }, "## Completed (1)", false)).toBe(
			"settled",
		);
		expect(classifyWaitOutcome({ op: "wait", jobs: [] }, "Nothing to wait for: no background job.", false)).toBe("settled");
		expect(classifyWaitOutcome({ op: "wait", jobs: [{ status: "running" }] }, "error", true)).toBe("settled");
	});

	test("formatWaitDuration renders seconds, minutes, and hours cleanly", () => {
		expect(formatWaitDuration(45_000)).toBe("45s");
		expect(formatWaitDuration(180_000)).toBe("3m");
		expect(formatWaitDuration(245_000)).toBe("4m5s");
		expect(formatWaitDuration(3_600_000)).toBe("1h");
		expect(formatWaitDuration(5_400_000)).toBe("1h30m");
	});

	test("renderWaitGuardMessage renders a warning section for valid details and ignores unrelated details", () => {
		const rendered = renderWaitGuardMessage({
			role: "custom",
			customType: WAIT_GUARD_MESSAGE_TYPE,
			content: "text",
			display: true,
			details: {
				waitedMs: 300_000,
				maxMs: 300_000,
				streakCalls: 2,
				trip: 3,
				episodeWaitedMs: 900_000,
				episodeElapsedMs: 960_000,
				instruction: "check now",
				delivery: "interrupt",
			},
			timestamp: Date.now(),
		});
		expect(rendered).toBeDefined();
		expect(
			renderWaitGuardMessage({
				role: "custom",
				customType: WAIT_GUARD_MESSAGE_TYPE,
				content: "text",
				display: true,
				details: { unrelated: true },
				timestamp: Date.now(),
			}),
		).toBeUndefined();
	});
});

describe("wait-guard lifecycle and enforcement", () => {
	test("interrupts on the very first wait call when maxSeconds elapses, blocks follow-up waits until inspection completes, and ignores bookkeeping tools", async () => {
		const cwd = tempDir("wait-guard-first-");
		writeOverrides(cwd, {
			"wait-guard.enabled": true,
			"wait-guard.maxSeconds": 120,
			"wait-guard.instruction": "立刻检查性能、网络或卡死故障。",
		});
		const host = createHarness(cwd, { agentKind: "main" });
		await host.emit("session_start");

		expect(await host.emit("tool_call", { toolName: "wait", toolCallId: "w1", input: {} })).toBeUndefined();
		await host.emit("tool_execution_start", { toolName: "wait", toolCallId: "w1", args: {} });
		expect(host.activeTimers()).toHaveLength(1);
		expect(host.activeTimers()[0]?.delayMs).toBe(120_000);

		host.fireLatestTimer();
		expect(host.sent).toHaveLength(1);
		expect(host.sent[0]?.message.customType).toBe(WAIT_GUARD_MESSAGE_TYPE);
		expect(host.sent[0]?.message.display).toBe(true);
		expect(host.sent[0]?.message.attribution).toBe("agent");
		expect(host.sent[0]?.options).toEqual({ deliverAs: "aside" });
		expect(host.sent[0]?.message.content).toContain("第 1 次 wait 调用即达到上限");
		expect(host.sent[0]?.message.content).toContain("性能过慢、网络异常、进程或子代理卡死都属于故障");
		expect(host.sent[0]?.message.content).toContain("立刻检查性能、网络或卡死故障。");

		expect(await host.emit("tool_result", interruptedWaitResult("w1"))).toBeUndefined();
		await host.emit("tool_execution_end", { toolName: "wait", toolCallId: "w1", result: {}, isError: false });

		const blocked1 = (await host.emit("tool_call", { toolName: "wait", toolCallId: "w2", input: {} })) as ToolCallEventResult;
		expect(blocked1.block).toBe(true);
		expect(blocked1.reason).toContain("性能过慢、网络异常、卡死都是故障");

		await host.emit("tool_call", { toolName: "todo", toolCallId: "t1", input: {} });
		await host.emit("tool_result", { toolName: "todo", toolCallId: "t1", input: {}, content: [], details: {}, isError: false });
		const blockedAfterTodo = (await host.emit("tool_call", { toolName: "wait", toolCallId: "w3", input: {} })) as ToolCallEventResult;
		expect(blockedAfterTodo.block).toBe(true);

		expect(await host.emit("tool_call", { toolName: "read", toolCallId: "r1", input: { path: "proc://" } })).toBeUndefined();
		const blockedInSameBatch = (await host.emit("tool_call", { toolName: "wait", toolCallId: "w4", input: {} })) as ToolCallEventResult;
		expect(blockedInSameBatch.block).toBe(true);

		await host.emit("tool_result", {
			toolName: "read",
			toolCallId: "r1",
			input: { path: "proc://" },
			content: [],
			details: {},
			isError: false,
		});
		expect(await host.emit("tool_call", { toolName: "wait", toolCallId: "w5", input: {} })).toBeUndefined();
		await host.emit("tool_execution_start", { toolName: "wait", toolCallId: "w5", args: {} });
		expect(host.activeTimers()[0]?.delayMs).toBe(120_000);
	});

	test("accumulates consecutive unsettled waits (including hasNewOutput tails) and enforces limit across calls", async () => {
		const cwd = tempDir("wait-guard-streak-");
		writeOverrides(cwd, { "wait-guard.enabled": true, "wait-guard.maxSeconds": 10 });
		const host = createHarness(cwd, { agentKind: "sub" });
		await host.emit("session_start");

		const realNow = Date.now;
		let now = 1_000_000;
		Date.now = () => now;
		try {
			await host.emit("tool_call", { toolName: "wait", toolCallId: "w1", input: {} });
			await host.emit("tool_execution_start", { toolName: "wait", toolCallId: "w1", args: {} });
			expect(host.activeTimers()[0]?.delayMs).toBe(10_000);

			now += 4_000;
			expect(await host.emit("tool_result", runningWaitResult("w1", { hasNewOutput: true }))).toBeUndefined();
			await host.emit("tool_execution_end", { toolName: "wait", toolCallId: "w1", result: {}, isError: false });
			expect(host.activeTimers()).toHaveLength(0);

			await host.emit("tool_call", { toolName: "wait", toolCallId: "w2", input: {} });
			await host.emit("tool_execution_start", { toolName: "wait", toolCallId: "w2", args: {} });
			expect(host.activeTimers()[0]?.delayMs).toBe(6_000);

			now += 3_000;
			expect(await host.emit("tool_result", runningWaitResult("w2"))).toBeUndefined();
			await host.emit("tool_execution_end", { toolName: "wait", toolCallId: "w2", result: {}, isError: false });

			await host.emit("tool_call", { toolName: "wait", toolCallId: "w3", input: {} });
			await host.emit("tool_execution_start", { toolName: "wait", toolCallId: "w3", args: {} });
			expect(host.activeTimers()[0]?.delayMs).toBe(3_000);

			now += 3_000;
			host.fireLatestTimer();
			expect(host.sent).toHaveLength(1);
			expect(host.sent[0]?.message.content).toContain("已连续 3 次调用 wait 累计达到上限");
		} finally {
			Date.now = realNow;
		}
	});

	test("keeps counting one wait across inspections and escalates each later trip until a settled result or human input", async () => {
		const cwd = tempDir("wait-guard-episode-");
		writeOverrides(cwd, { "wait-guard.enabled": true, "wait-guard.maxSeconds": 10 });
		const host = createHarness(cwd, { agentKind: "main" });
		await host.emit("session_start");

		const realNow = Date.now;
		let now = 5_000_000;
		Date.now = () => now;
		const inspect = async (id: string) => {
			await host.emit("tool_call", { toolName: "read", toolCallId: id, input: { path: "proc://" } });
			await host.emit("tool_result", {
				toolName: "read",
				toolCallId: id,
				input: { path: "proc://" },
				content: [],
				details: {},
				isError: false,
			});
		};
		const tripOnce = async (id: string) => {
			expect(await host.emit("tool_call", { toolName: "wait", toolCallId: id, input: {} })).toBeUndefined();
			await host.emit("tool_execution_start", { toolName: "wait", toolCallId: id, args: {} });
			expect(host.activeTimers().at(-1)?.delayMs).toBe(10_000);
			now += 10_000;
			host.fireLatestTimer();
			await host.emit("tool_result", interruptedWaitResult(id));
			await host.emit("tool_execution_end", { toolName: "wait", toolCallId: id, result: {}, isError: false });
			return host.sent.at(-1);
		};
		try {
			const first = await tripOnce("w1");
			expect(first?.message.content).toContain("第 1 次 wait 调用即达到上限");
			expect(first?.message.content).not.toContain("同一段等待");
			expect(first?.message.details).toMatchObject({ trip: 1, episodeWaitedMs: 10_000, episodeElapsedMs: 10_000 });

			now += 2_000;
			await inspect("r1");
			const second = await tripOnce("w2");
			expect(second?.message.content).toContain(
				"这是同一段等待中第 2 次触发 wait-guard：自这段等待的第一次 wait 起已过 22s，其中 wait 累计 20s",
			);
			expect(second?.message.content).toContain("前 1 次触发之后的检查都没有让这段等待结束");
			expect(second?.message.content).toContain("在下一次工具调用前的正文里告诉用户");
			expect(second?.message.details).toMatchObject({ trip: 2, episodeWaitedMs: 20_000, episodeElapsedMs: 22_000 });

			const blocked = (await host.emit("tool_call", { toolName: "wait", toolCallId: "w2b", input: {} })) as ToolCallEventResult;
			expect(blocked.block).toBe(true);
			expect(blocked.reason).toContain("这是同一段等待中第 2 次触发");

			now += 1_000;
			await inspect("r2");
			const third = await tripOnce("w3");
			expect(third?.message.content).toContain("第 3 次触发 wait-guard：自这段等待的第一次 wait 起已过 33s，其中 wait 累计 30s");
			expect(third?.message.details).toMatchObject({ trip: 3, episodeWaitedMs: 30_000, episodeElapsedMs: 33_000 });

			await inspect("r3");
			await host.emit("tool_call", { toolName: "wait", toolCallId: "w4", input: {} });
			await host.emit("tool_execution_start", { toolName: "wait", toolCallId: "w4", args: {} });
			now += 3_000;
			await host.emit("tool_result", completedWaitResult("w4"));
			await host.emit("tool_execution_end", { toolName: "wait", toolCallId: "w4", result: {}, isError: false });
			const afterSettled = await tripOnce("w5");
			expect(afterSettled?.message.content).toContain("第 1 次 wait 调用即达到上限");
			expect(afterSettled?.message.details).toMatchObject({ trip: 1, episodeWaitedMs: 10_000 });

			await inspect("r4");
			expect((await tripOnce("w6"))?.message.details).toMatchObject({ trip: 2 });
			await host.emit("input", { text: "status?", source: "interactive" });
			expect((await tripOnce("w7"))?.message.details).toMatchObject({ trip: 1, episodeWaitedMs: 10_000 });
		} finally {
			Date.now = realNow;
		}
	});

	test("delivers additionalContext and enters must-inspect when wait returns naturally at or past maxSeconds before timer fires", async () => {
		const cwd = tempDir("wait-guard-natural-");
		writeOverrides(cwd, { "wait-guard.enabled": true, "wait-guard.maxSeconds": 5 });
		const host = createHarness(cwd, { agentKind: "sub" });
		await host.emit("session_start");

		const realNow = Date.now;
		let now = 2_000_000;
		Date.now = () => now;
		try {
			await host.emit("tool_call", { toolName: "wait", toolCallId: "w1", input: {} });
			await host.emit("tool_execution_start", { toolName: "wait", toolCallId: "w1", args: {} });
			now += 5_100;
			const result = (await host.emit("tool_result", runningWaitResult("w1"))) as ToolResultEventResult;
			expect(result?.additionalContext).toContain("<wait-guard>");
			expect(result?.additionalContext).toContain("性能过慢、网络异常");
			expect(host.sent).toHaveLength(0);
			expect(host.activeTimers()).toHaveLength(0);

			const blocked = (await host.emit("tool_call", { toolName: "wait", toolCallId: "w2", input: {} })) as ToolCallEventResult;
			expect(blocked.block).toBe(true);
		} finally {
			Date.now = realNow;
		}
	});

	test("re-arms in-flight wait when a sibling non-wait tool finishes in the same batch, and resets on settled wait or human input", async () => {
		const cwd = tempDir("wait-guard-sibling-");
		writeOverrides(cwd, { "wait-guard.enabled": true, "wait-guard.maxSeconds": 20 });
		const host = createHarness(cwd);
		await host.emit("session_start");

		const realNow = Date.now;
		let now = 3_000_000;
		Date.now = () => now;
		try {
			await host.emit("tool_call", { toolName: "wait", toolCallId: "w1", input: {} });
			await host.emit("tool_execution_start", { toolName: "wait", toolCallId: "w1", args: {} });
			now += 15_000;
			await host.emit("tool_result", { toolName: "bash", toolCallId: "b1", input: {}, content: [], details: {}, isError: false });
			expect(host.activeTimers()).toHaveLength(1);
			expect(host.activeTimers()[0]?.delayMs).toBe(20_000);

			host.fireLatestTimer();
			expect(host.sent).toHaveLength(1);
			await host.emit("tool_result", completedWaitResult("w1"));
			expect(await host.emit("tool_call", { toolName: "wait", toolCallId: "w2", input: {} })).toBeUndefined();

			await host.emit("tool_execution_start", { toolName: "wait", toolCallId: "w2", args: {} });
			host.fireLatestTimer();
			await host.emit("tool_result", interruptedWaitResult("w2"));
			expect(((await host.emit("tool_call", { toolName: "wait", toolCallId: "w3", input: {} })) as ToolCallEventResult).block).toBe(true);

			await host.emit("input", { text: "check manually", source: "interactive" });
			expect(await host.emit("tool_call", { toolName: "wait", toolCallId: "w4", input: {} })).toBeUndefined();
		} finally {
			Date.now = realNow;
		}
	});

	test("respects enabled=false, warns once on invalid settings, and avoids deadlocking sessions with no other inspection tool", async () => {
		const cwd = tempDir("wait-guard-config-");
		writeOverrides(cwd, { "wait-guard.enabled": false, "wait-guard.maxSeconds": 5 });
		const disabled = createHarness(cwd);
		await disabled.emit("session_start");
		await disabled.emit("tool_call", { toolName: "wait", toolCallId: "w1", input: {} });
		await disabled.emit("tool_execution_start", { toolName: "wait", toolCallId: "w1", args: {} });
		expect(disabled.activeTimers()).toHaveLength(0);

		writeOverrides(cwd, { "wait-guard.enabled": true, "wait-guard.maxSeconds": 0 });
		const invalid = createHarness(cwd);
		await invalid.emit("session_start");
		await invalid.emit("tool_call", { toolName: "wait", toolCallId: "w2", input: {} });
		expect(invalid.notes.filter((note) => note.text.includes("wait-guard"))).toHaveLength(1);
		expect(invalid.activeTimers()).toHaveLength(0);

		writeOverrides(cwd, { "wait-guard.enabled": true, "wait-guard.maxSeconds": 10 });
		const waitOnly = createHarness(cwd, { activeTools: ["wait", "todo", "yield"] });
		await waitOnly.emit("session_start");
		await waitOnly.emit("tool_call", { toolName: "wait", toolCallId: "w1", input: {} });
		await waitOnly.emit("tool_execution_start", { toolName: "wait", toolCallId: "w1", args: {} });
		waitOnly.fireLatestTimer();
		await waitOnly.emit("tool_result", interruptedWaitResult("w1"));
		expect(await waitOnly.emit("tool_call", { toolName: "wait", toolCallId: "w2", input: {} })).toBeUndefined();
		await waitOnly.emit("tool_execution_start", { toolName: "wait", toolCallId: "w2", args: {} });
		expect(waitOnly.activeTimers()[0]?.delayMs).toBe(10_000);
	});

	test("carries elapsed wait across external non-guard interrupts and clears active timer on compaction or shutdown", async () => {
		const cwd = tempDir("wait-guard-ext-interrupt-");
		writeOverrides(cwd, { "wait-guard.enabled": true, "wait-guard.maxSeconds": 10 });
		const host = createHarness(cwd, { agentKind: "sub" });
		await host.emit("session_start");

		const realNow = Date.now;
		let now = 4_000_000;
		Date.now = () => now;
		try {
			await host.emit("tool_call", { toolName: "wait", toolCallId: "w1", input: {} });
			await host.emit("tool_execution_start", { toolName: "wait", toolCallId: "w1", args: {} });
			now += 6_000;
			await host.emit("tool_result", interruptedWaitResult("w1"));
			await host.emit("tool_execution_end", { toolName: "wait", toolCallId: "w1", result: {}, isError: false });

			await host.emit("tool_call", { toolName: "wait", toolCallId: "w2", input: {} });
			await host.emit("tool_execution_start", { toolName: "wait", toolCallId: "w2", args: {} });
			expect(host.activeTimers()[0]?.delayMs).toBe(4_000);

			await host.emit("session_before_compact");
			expect(host.activeTimers()).toHaveLength(0);

			await host.emit("tool_call", { toolName: "wait", toolCallId: "w3", input: {} });
			await host.emit("tool_execution_start", { toolName: "wait", toolCallId: "w3", args: {} });
			expect(host.activeTimers()[0]?.delayMs).toBe(10_000);

			await host.emit("session_shutdown");
			expect(host.activeTimers()).toHaveLength(0);
		} finally {
			Date.now = realNow;
		}
	});
});
