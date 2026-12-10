import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { AgentEndEvent, AgentToolResult, ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionRuntime as RuntimeActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgTodoReminders } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import harnessRestart from "../agent/extensions/harness-restart/index.ts";
import { inertTimer, loggerOf, MAIN_AGENT, uiContext } from "./host-fixtures.ts";

const TOOL = "harness_restart";

type Logged = { readonly message: string; readonly details: unknown };
type UserMessage = {
	readonly text: Parameters<ExtensionAPI["sendUserMessage"]>[0];
	readonly options: Parameters<ExtensionAPI["sendUserMessage"]>[1];
};
type SentMessage = {
	readonly message: Parameters<ExtensionAPI["sendMessage"]>[0];
	readonly options: Parameters<ExtensionAPI["sendMessage"]>[1];
};
type Notification = { readonly message: string; readonly level: string | undefined };
type CustomEntryView = { readonly customType: string; readonly data: unknown };

type Capture = "ok" | "unreachable" | "other-session" | "ui-throws";

type RestartBehavior =
	| { readonly kind: "replaces-process" }
	| { readonly kind: "stalls" }
	| { readonly kind: "rejects"; readonly error: Error }
	| { readonly kind: "returns" };

type Host = {
	mode: ExtensionContext["mode"];
	agentKind: ExtensionContext["agent"]["kind"];
	capture: Capture;
	collabGuest: boolean;
	idle: boolean;
	pending: boolean;
	restart: RestartBehavior;
	activeTools: string[];
	userMessageFailure: Error | undefined;
	setActiveToolsFailure: Error | undefined;
};

type Incarnation = {
	readonly tool: ToolDefinition;
	readonly userMessages: UserMessage[];
	readonly sentMessages: SentMessage[];
	readonly logged: Logged[];
	readonly activations: string[][];
	emit(name: string, event: unknown): Promise<void>;
	call(params: { reason?: string }): Promise<AgentToolResult<unknown>>;
};

type Scene = {
	readonly host: Host;
	readonly manager: SessionManager;
	readonly settings: Settings;
	readonly ctx: ExtensionContext;
	readonly timers: Map<Timer, () => void>;
	readonly notifications: Notification[];
	readonly restartSnapshots: CustomEntryView[][];
	readonly registryId: string;
	current: Incarnation | undefined;
};

const scenes: Scene[] = [];

afterEach(() => {
	for (const scene of scenes.splice(0)) {
		AgentRegistry.global().unregister(scene.registryId);
	}
});

function settle(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

const never = (): Promise<never> => Promise.withResolvers<never>().promise;

function healthyHost(): Host {
	return {
		mode: "tui",
		agentKind: "main",
		capture: "ok",
		collabGuest: false,
		idle: true,
		pending: false,
		restart: { kind: "returns" },
		activeTools: ["read"],
		userMessageFailure: undefined,
		setActiveToolsFailure: undefined,
	};
}

function sessionHandle(members: { readonly sessionManager: SessionManager; readonly settings: Settings }): AgentSessionHandle {
	// SAFETY: the todo-reminder hold reads only sessionManager and settings of the registered main session.
	return members as unknown as AgentSessionHandle;
}

function customEntries(manager: SessionManager): CustomEntryView[] {
	return manager.getBranch().flatMap((entry) => (entry.type === "custom" ? [{ customType: entry.customType, data: entry.data }] : []));
}

function exposeMode(capture: Capture, mode: InteractiveMode, expanded: boolean): void {
	switch (capture) {
		case "ok":
		case "other-session":
			InteractiveMode.prototype.setToolsExpanded.call(mode, expanded);
			return;
		case "unreachable":
			return;
		case "ui-throws":
			throw new Error("ui gone");
		default: {
			const unreachable: never = capture;
			throw new Error(`Unexpected capture: ${String(unreachable)}`);
		}
	}
}

async function restartThrough(scene: Scene): Promise<void> {
	scene.restartSnapshots.push(customEntries(scene.manager));
	const behavior = scene.host.restart;
	switch (behavior.kind) {
		case "returns":
			return;
		case "rejects":
			throw behavior.error;
		case "stalls":
			return never();
		case "replaces-process":
			await scene.current?.emit("session_shutdown", { type: "session_shutdown" });
			return never();
		default: {
			const unreachable: never = behavior;
			throw new Error(`Unexpected restart behavior: ${String(unreachable)}`);
		}
	}
}

function createScene(manager: SessionManager = SessionManager.inMemory("/tmp/omp-config-harness-restart")): Scene {
	const host = healthyHost();
	const settings = Settings.isolated({});
	const timers = new Map<Timer, () => void>();
	const notifications: Notification[] = [];
	const restartSnapshots: CustomEntryView[][] = [];
	const registryId = `harness-restart-test-${crypto.randomUUID()}`;
	const mode: InteractiveMode = Object.create(InteractiveMode.prototype, {
		sessionManager: {
			value: { getSessionId: () => (host.capture === "other-session" ? "another-session" : manager.getSessionId()) },
		},
		collabGuest: { get: () => (host.collabGuest ? {} : undefined) },
		restart: { value: () => restartThrough(scene) },
	});
	const ctx = stubExtensionContext({
		get mode() {
			return host.mode;
		},
		get agent() {
			return { ...MAIN_AGENT, kind: host.agentKind };
		},
		sessionManager: manager,
		ui: uiContext({
			getToolsExpanded: () => false,
			setToolsExpanded: (expanded) => exposeMode(host.capture, mode, expanded),
			notify: (message, level) => {
				notifications.push({ message, level });
			},
		}),
		isIdle: () => host.idle,
		hasPendingMessages: () => host.pending,
		setTimeout: (callback) => {
			const timer = inertTimer();
			timers.set(timer, callback);
			return timer;
		},
		clearTimer: (timer) => {
			timers.delete(timer);
		},
	});
	AgentRegistry.global().register({
		id: registryId,
		displayName: registryId,
		kind: "main",
		session: sessionHandle({ sessionManager: manager, settings }),
		status: "idle",
	});
	const scene: Scene = { host, manager, settings, ctx, timers, notifications, restartSnapshots, registryId, current: undefined };
	scenes.push(scene);
	return scene;
}

async function load(scene: Scene): Promise<Incarnation> {
	const userMessages: UserMessage[] = [];
	const sentMessages: SentMessage[] = [];
	const logged: Logged[] = [];
	const activations: string[][] = [];
	const runtime: RuntimeActions = new ExtensionRuntime();
	runtime.appendEntry = (customType, data) => {
		scene.manager.appendCustomEntry(customType, data);
	};
	runtime.sendUserMessage = async (text, options) => {
		userMessages.push({ text, options });
		if (scene.host.userMessageFailure !== undefined) throw scene.host.userMessageFailure;
	};
	runtime.sendMessage = (message, options) => {
		sentMessages.push({ message, options });
	};
	runtime.getActiveTools = () => [...scene.host.activeTools];
	runtime.getAllTools = () => [];
	runtime.setActiveTools = async (names) => {
		if (scene.host.setActiveToolsFailure !== undefined) throw scene.host.setActiveToolsFailure;
		activations.push(names);
		scene.host.activeTools = names;
	};
	const extension = await loadExtensionFromFactory(
		(api) => {
			api.logger = loggerOf({
				warn: (message, details) => {
					logged.push({ message, details });
				},
			});
			harnessRestart(api);
		},
		scene.manager.getCwd(),
		new EventBus(),
		runtime,
		"harness-restart",
	);
	const tool = extension.tools.get(TOOL)?.definition;
	if (tool === undefined) throw new Error(`${TOOL} was not registered`);
	const incarnation: Incarnation = {
		tool,
		userMessages,
		sentMessages,
		logged,
		activations,
		emit: async (name, event) => {
			for (const handler of extension.handlers.get(name) ?? []) await handler(event, scene.ctx);
		},
		call: (params) => tool.execute("call", params, undefined, undefined, scene.ctx),
	};
	scene.current = incarnation;
	return incarnation;
}

async function fireTimers(scene: Scene): Promise<void> {
	const due = [...scene.timers];
	scene.timers.clear();
	for (const [, callback] of due) callback();
	await settle();
}

function assistant(stopReason: AssistantMessage["stopReason"], errorMessage?: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "Restart queued." }],
		api: "openai-responses",
		provider: "test",
		model: "test-model",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		errorMessage,
		timestamp: Date.now(),
	};
}

function endTurn(incarnation: Incarnation, event: Partial<Omit<AgentEndEvent, "type">> = {}): Promise<void> {
	const full: AgentEndEvent = { type: "agent_end", messages: [assistant("stop")], ...event };
	return incarnation.emit("agent_end", full);
}

const textOf = (result: AgentToolResult<unknown>): string =>
	result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

const remindersOn = (scene: Scene): boolean => cfgTodoReminders.get(scene.settings);

const sessionStart = { type: "session_start" };

async function queue(incarnation: Incarnation, reason?: string): Promise<AgentToolResult<unknown>> {
	const result = await incarnation.call(reason === undefined ? {} : { reason });
	expect(result.isError).toBeFalsy();
	expect(textOf(result)).toContain("Queued");
	return result;
}

async function arm(scene: Scene, incarnation: Incarnation, reason?: string): Promise<void> {
	await queue(incarnation, reason);
	await endTurn(incarnation);
	expect(scene.timers.size).toBe(1);
}

async function startSession(incarnation: Incarnation, event: string = "session_start"): Promise<void> {
	await incarnation.emit(
		event,
		event === "session_start" ? sessionStart : { type: event, reason: "resume", previousSessionFile: undefined },
	);
	await settle();
}

function atOf(data: unknown): number {
	if (typeof data === "object" && data !== null && "at" in data && typeof data.at === "number") return data.at;
	throw new Error(`no timestamp in ${JSON.stringify(data)}`);
}

async function restartAndReplaceProcess(scene: Scene, incarnation: Incarnation, reason?: string): Promise<void> {
	scene.host.restart = { kind: "replaces-process" };
	await arm(scene, incarnation, reason);
	await fireTimers(scene);
}

describe("harness_restart refusals", () => {
	const refusals: readonly { readonly name: string; readonly arrange: (host: Host) => void; readonly reason: string }[] = [
		{
			name: "outside the interactive TUI",
			arrange: (host) => {
				host.mode = "print";
			},
			reason: "only the main session of the interactive TUI",
		},
		{
			name: "in a subagent",
			arrange: (host) => {
				host.agentKind = "sub";
			},
			reason: "only the main session of the interactive TUI",
		},
		{
			name: "when the TUI instance is not reachable",
			arrange: (host) => {
				host.capture = "unreachable";
			},
			reason: "not reachable from this session",
		},
		{
			name: "when the TUI is attached to another session",
			arrange: (host) => {
				host.capture = "other-session";
			},
			reason: "attached to a different session",
		},
		{
			name: "for a collab guest",
			arrange: (host) => {
				host.collabGuest = true;
			},
			reason: "host-only during a collab session",
		},
	];

	for (const refusal of refusals) {
		test(`refuses ${refusal.name}, takes no hold, writes nothing, and leaves the tool usable once the condition clears`, async () => {
			const scene = createScene();
			const incarnation = await load(scene);
			refusal.arrange(scene.host);

			const refused = await incarnation.call({ reason: "reload" });

			expect(refused.isError).toBe(true);
			expect(textOf(refused)).toContain(`${TOOL}:`);
			expect(textOf(refused)).toContain(refusal.reason);
			expect(remindersOn(scene)).toBe(true);
			expect(customEntries(scene.manager)).toEqual([]);
			expect(scene.timers.size).toBe(0);

			Object.assign(scene.host, healthyHost());
			await queue(incarnation, "after the condition cleared");
		});
	}

	test("refuses a repeated call in every phase of a queued restart and never takes a second hold", async () => {
		const scene = createScene();
		const incarnation = await load(scene);
		scene.host.restart = { kind: "stalls" };
		const refusedIn = async (): Promise<string> => {
			const refused = await incarnation.call({ reason: "again" });
			expect(refused.isError).toBe(true);
			return textOf(refused);
		};

		await queue(incarnation);
		expect(await refusedIn()).toContain("already queued");

		await endTurn(incarnation);
		expect(scene.timers.size).toBe(1);
		expect(await refusedIn()).toContain("already queued");

		await fireTimers(scene);
		expect(scene.restartSnapshots).toHaveLength(1);
		expect(await refusedIn()).toContain("already queued");
		expect(scene.restartSnapshots).toHaveLength(1);

		await incarnation.emit("session_shutdown", { type: "session_shutdown" });
		expect(remindersOn(scene)).toBe(true);
	});

	test("a tool failure is returned as an error result and logged, not thrown into the host", async () => {
		const scene = createScene();
		const incarnation = await load(scene);
		scene.host.capture = "ui-throws";

		const result = await incarnation.call({ reason: "x" });

		expect(result.isError).toBe(true);
		expect(textOf(result)).toBe("ui gone");
		expect(incarnation.logged).toEqual([{ message: "harness-restart: tool failed", details: { error: "ui gone" } }]);
		expect(remindersOn(scene)).toBe(true);
	});
});

describe("harness_restart transitions", () => {
	test("queued: the call answers Queued and takes the hold, but writes no marker and asks the host for nothing", async () => {
		const scene = createScene();
		const incarnation = await load(scene);

		await queue(incarnation);

		expect(remindersOn(scene)).toBe(false);
		expect(customEntries(scene.manager)).toEqual([]);
		expect(scene.timers.size).toBe(0);
		expect(scene.restartSnapshots).toEqual([]);
		expect(scene.notifications).toEqual([]);
	});

	test("queued -> armed -> running: polls while the session is busy or has pending messages, then restarts exactly once with the marker already durable", async () => {
		const scene = createScene();
		const incarnation = await load(scene);
		scene.host.restart = { kind: "stalls" };
		await arm(scene, incarnation, "reload plugins");

		scene.host.idle = false;
		await fireTimers(scene);
		scene.host.idle = true;
		scene.host.pending = true;
		await fireTimers(scene);
		expect(scene.timers.size).toBe(1);
		expect(scene.restartSnapshots).toEqual([]);
		expect(customEntries(scene.manager)).toEqual([]);

		scene.host.pending = false;
		await fireTimers(scene);

		expect(scene.restartSnapshots).toHaveLength(1);
		expect(scene.restartSnapshots[0]?.map((entry) => entry.data)).toEqual([{ reason: "reload plugins", at: expect.any(Number) }]);
		expect(scene.timers.size).toBe(0);
		expect(scene.notifications.map((notification) => notification.level)).toEqual(["info"]);
		expect(remindersOn(scene)).toBe(false);
	});

	test("running: further turns and timers neither restart again nor release the hold", async () => {
		const scene = createScene();
		const incarnation = await load(scene);
		scene.host.restart = { kind: "stalls" };
		await arm(scene, incarnation);
		await fireTimers(scene);
		expect(scene.restartSnapshots).toHaveLength(1);

		await incarnation.emit("agent_start", { type: "agent_start" });
		await endTurn(incarnation);
		await fireTimers(scene);

		expect(scene.restartSnapshots).toHaveLength(1);
		expect(scene.timers.size).toBe(0);
		expect(remindersOn(scene)).toBe(false);
	});

	test("armed -> queued on agent_start cancels the poll timer; the next terminal agent_end re-arms and restarts once", async () => {
		const scene = createScene();
		const incarnation = await load(scene);
		scene.host.restart = { kind: "stalls" };
		await arm(scene, incarnation);

		await incarnation.emit("agent_start", { type: "agent_start" });
		expect(scene.timers.size).toBe(0);
		expect(remindersOn(scene)).toBe(false);
		await fireTimers(scene);
		expect(scene.restartSnapshots).toEqual([]);

		await endTurn(incarnation);
		expect(scene.timers.size).toBe(1);
		await fireTimers(scene);

		expect(scene.restartSnapshots).toHaveLength(1);
	});

	test("an agent_end that will continue keeps the restart queued; one that only awaits async work arms it", async () => {
		const scene = createScene();
		const incarnation = await load(scene);
		await queue(incarnation);

		await endTurn(incarnation, { willContinue: true });
		expect(scene.timers.size).toBe(0);

		await endTurn(incarnation, { willContinue: true, awaitingAsyncWork: true });
		expect(scene.timers.size).toBe(1);
	});

	test("an agent_end without a queued restart does nothing", async () => {
		const scene = createScene();
		const incarnation = await load(scene);

		await endTurn(incarnation);
		await fireTimers(scene);

		expect(scene.timers.size).toBe(0);
		expect(scene.restartSnapshots).toEqual([]);
		expect(scene.notifications).toEqual([]);
	});

	test("queued -> idle when the user interrupted the turn: nothing restarts, the user and the next turn are told, the tool works again", async () => {
		const scene = createScene();
		const incarnation = await load(scene);
		await queue(incarnation, "reload plugins");

		await endTurn(incarnation, { messages: [assistant("stop"), assistant("aborted", USER_INTERRUPT_LABEL)] });
		await fireTimers(scene);

		expect(scene.timers.size).toBe(0);
		expect(scene.restartSnapshots).toEqual([]);
		expect(customEntries(scene.manager)).toEqual([]);
		expect(scene.notifications.map((notification) => notification.level)).toEqual(["info"]);
		expect(incarnation.sentMessages).toHaveLength(1);
		const sent = incarnation.sentMessages[0];
		expect(sent?.message).toMatchObject({
			customType: expect.any(String),
			content: expect.stringContaining("cancelled"),
			display: false,
			attribution: "agent",
		});
		expect(sent?.options).toEqual({ deliverAs: "nextTurn" });
		expect(remindersOn(scene)).toBe(true);
		await queue(incarnation, "second attempt");
	});

	const notInterrupts: readonly { readonly name: string; readonly messages: AssistantMessage[] }[] = [
		{ name: "a turn that stopped normally", messages: [assistant("stop")] },
		{ name: "an abort that was not a user interrupt", messages: [assistant("aborted", "provider timeout")] },
		{ name: "a turn without an assistant message", messages: [] },
	];

	for (const { name, messages } of notInterrupts) {
		test(`arms the restart after ${name}`, async () => {
			const scene = createScene();
			const incarnation = await load(scene);
			await queue(incarnation);

			await endTurn(incarnation, { messages });

			expect(scene.timers.size).toBe(1);
			expect(incarnation.sentMessages).toEqual([]);
			expect(scene.notifications).toEqual([]);
		});
	}

	const phases: readonly { readonly name: string; readonly reach: (scene: Scene, incarnation: Incarnation) => Promise<void> }[] = [
		{ name: "queued", reach: (_scene, incarnation) => queue(incarnation).then(() => undefined) },
		{ name: "armed", reach: (scene, incarnation) => arm(scene, incarnation) },
		{
			name: "running",
			reach: async (scene, incarnation) => {
				scene.host.restart = { kind: "stalls" };
				await arm(scene, incarnation);
				await fireTimers(scene);
				expect(scene.restartSnapshots).toHaveLength(1);
			},
		},
	];

	for (const hook of ["session_switch", "session_shutdown"]) {
		for (const phase of phases) {
			test(`${hook} while ${phase.name} drops the restart: no timer, hold released, tool usable again`, async () => {
				const scene = createScene();
				const incarnation = await load(scene);
				await phase.reach(scene, incarnation);
				expect(remindersOn(scene)).toBe(false);

				await incarnation.emit(hook, { type: hook, reason: "new", previousSessionFile: undefined });
				await fireTimers(scene);

				expect(scene.timers.size).toBe(0);
				expect(remindersOn(scene)).toBe(true);
				expect(scene.restartSnapshots.length).toBe(phase.name === "running" ? 1 : 0);
				await queue(incarnation, "fresh");
			});
		}
	}
});

describe("harness_restart todo-reminder hold", () => {
	const exits: readonly { readonly name: string; readonly leave: (scene: Scene, incarnation: Incarnation) => Promise<void> }[] = [
		{
			name: "the user interrupts the turn",
			leave: (_scene, incarnation) => endTurn(incarnation, { messages: [assistant("aborted", USER_INTERRUPT_LABEL)] }),
		},
		{
			name: "the session switches while the restart is queued",
			leave: (_scene, incarnation) =>
				incarnation.emit("session_switch", { type: "session_switch", reason: "new", previousSessionFile: undefined }),
		},
		{
			name: "the session shuts down while the restart is armed",
			leave: async (_scene, incarnation) => {
				await endTurn(incarnation);
				await incarnation.emit("session_shutdown", { type: "session_shutdown" });
			},
		},
		{
			name: "the host tears the session down to replace the process",
			leave: async (scene, incarnation) => {
				scene.host.restart = { kind: "replaces-process" };
				await endTurn(incarnation);
				await fireTimers(scene);
			},
		},
		{
			name: "restart() rejects",
			leave: async (scene, incarnation) => {
				scene.host.restart = { kind: "rejects", error: new Error("exec failed") };
				await endTurn(incarnation);
				await fireTimers(scene);
			},
		},
		{
			name: "restart() returns without relaunching",
			leave: async (scene, incarnation) => {
				scene.host.restart = { kind: "returns" };
				await endTurn(incarnation);
				await fireTimers(scene);
			},
		},
		{
			name: "the TUI instance is gone when the timer fires",
			leave: async (scene, incarnation) => {
				await endTurn(incarnation);
				scene.host.capture = "unreachable";
				await fireTimers(scene);
			},
		},
		{
			name: "the TUI handle throws when the timer fires",
			leave: async (scene, incarnation) => {
				await endTurn(incarnation);
				scene.host.capture = "ui-throws";
				await fireTimers(scene);
			},
		},
	];

	for (const exit of exits) {
		test(`suppresses todo reminders from the call until ${exit.name}, then restores the default`, async () => {
			const scene = createScene();
			const incarnation = await load(scene);
			expect(remindersOn(scene)).toBe(true);
			await queue(incarnation);
			expect(remindersOn(scene)).toBe(false);

			await exit.leave(scene, incarnation);

			expect(remindersOn(scene)).toBe(true);
			expect(cfgTodoReminders.provenance(scene.settings)).not.toBe("runtime");
		});
	}

	test("a refused call while a restart is queued neither takes nor leaks a hold", async () => {
		const scene = createScene();
		const incarnation = await load(scene);
		await queue(incarnation);
		const refused = await incarnation.call({ reason: "again" });
		expect(refused.isError).toBe(true);

		await endTurn(incarnation, { messages: [assistant("aborted", USER_INTERRUPT_LABEL)] });

		expect(remindersOn(scene)).toBe(true);
	});

	test("a session that already had a runtime todo-reminder override gets it back after the hold", async () => {
		const scene = createScene();
		const incarnation = await load(scene);
		cfgTodoReminders.override(scene.settings, true);
		await queue(incarnation);
		expect(remindersOn(scene)).toBe(false);

		await endTurn(incarnation, { messages: [assistant("aborted", USER_INTERRUPT_LABEL)] });

		expect(remindersOn(scene)).toBe(true);
		expect(cfgTodoReminders.provenance(scene.settings)).toBe("runtime");
	});
});

describe("harness_restart failed restarts", () => {
	const failures: readonly {
		readonly name: string;
		readonly arrange: (host: Host) => void;
		readonly failure: string;
		readonly attempted: boolean;
	}[] = [
		{
			name: "restart() rejects",
			arrange: (host) => {
				host.restart = { kind: "rejects", error: new Error("exec failed") };
			},
			failure: "exec failed",
			attempted: true,
		},
		{
			name: "restart() returns without relaunching",
			arrange: (host) => {
				host.restart = { kind: "returns" };
			},
			failure: "InteractiveMode.restart() returned without relaunching omp.",
			attempted: true,
		},
		{
			name: "the TUI instance is gone at timer time",
			arrange: (host) => {
				host.capture = "unreachable";
			},
			failure: "it did not run: the interactive TUI instance is not reachable from this session.",
			attempted: false,
		},
		{
			name: "the TUI is attached to another session at timer time",
			arrange: (host) => {
				host.capture = "other-session";
			},
			failure: "it did not run: the interactive TUI is attached to a different session.",
			attempted: false,
		},
		{
			name: "the TUI handle throws at timer time",
			arrange: (host) => {
				host.capture = "ui-throws";
			},
			failure: "ui gone",
			attempted: false,
		},
	];

	for (const failure of failures) {
		test(`when ${failure.name}: the agent is told, the marker is consumed or never written, and the next start announces nothing`, async () => {
			const scene = createScene();
			const incarnation = await load(scene);
			await arm(scene, incarnation, "reload plugins");
			failure.arrange(scene.host);

			await fireTimers(scene);

			expect(incarnation.userMessages).toEqual([
				{ text: `The queued harness restart failed: ${failure.failure}`, options: { attribution: "agent" } },
			]);
			expect(incarnation.logged).toEqual([{ message: "harness-restart: queued restart failed", details: { error: failure.failure } }]);
			expect(scene.restartSnapshots).toHaveLength(failure.attempted ? 1 : 0);
			expect(scene.timers.size).toBe(0);
			const entries = customEntries(scene.manager);
			if (failure.attempted) {
				expect(entries.map((entry) => entry.data)).toEqual([
					{ reason: "reload plugins", at: expect.any(Number) },
					{ consumed: true, at: expect.any(Number) },
				]);
			} else {
				expect(entries).toEqual([]);
			}

			Object.assign(scene.host, healthyHost());
			const next = await load(scene);
			await startSession(next);
			expect(next.userMessages).toEqual([]);
			await queue(next, "idle again");
		});
	}

	test("a failure notice the host refuses is logged and does not escape", async () => {
		const scene = createScene();
		const incarnation = await load(scene);
		await arm(scene, incarnation);
		scene.host.restart = { kind: "returns" };
		scene.host.userMessageFailure = new Error("session closed");

		await fireTimers(scene);

		expect(incarnation.logged.map((entry) => entry.message)).toEqual([
			"harness-restart: queued restart failed",
			"harness-restart: failure notice not delivered",
		]);
		expect(incarnation.logged[1]?.details).toEqual({ error: "session closed" });
		await queue(incarnation, "idle again");
	});
});

describe("harness_restart marker and announcement", () => {
	test("the marker is durable before restart() runs; the next session start announces it once and consumes it; later starts stay silent", async () => {
		const scene = createScene();
		const first = await load(scene);

		await restartAndReplaceProcess(scene, first, "plugins changed");

		expect(scene.restartSnapshots).toHaveLength(1);
		expect(scene.restartSnapshots[0]?.map((entry) => entry.data)).toEqual([{ reason: "plugins changed", at: expect.any(Number) }]);
		expect(first.userMessages).toEqual([]);
		expect(customEntries(scene.manager).map((entry) => entry.data)).toEqual([{ reason: "plugins changed", at: expect.any(Number) }]);
		expect(remindersOn(scene)).toBe(true);

		const second = await load(scene);
		await startSession(second);

		const at = atOf(scene.restartSnapshots[0]?.[0]?.data);
		expect(second.userMessages).toEqual([
			{
				text: `Harness restart completed (${new Date(at).toISOString()}). Reason was: plugins changed. Continue what you were doing.`,
				options: { attribution: "agent" },
			},
		]);
		expect(customEntries(scene.manager).map((entry) => entry.data)).toEqual([
			{ reason: "plugins changed", at },
			{ consumed: true, at: expect.any(Number) },
		]);

		await startSession(second);
		const third = await load(scene);
		await startSession(third);
		expect(second.userMessages).toHaveLength(1);
		expect(third.userMessages).toEqual([]);
		expect(customEntries(scene.manager)).toHaveLength(2);
	});

	test("a session switch into a session that carries the marker announces it once", async () => {
		const scene = createScene();
		await restartAndReplaceProcess(scene, await load(scene), "switch target");

		const next = await load(scene);
		await startSession(next, "session_switch");
		await startSession(next, "session_switch");

		expect(next.userMessages).toHaveLength(1);
		expect(next.userMessages[0]?.text).toContain("Reason was: switch target.");
	});

	test("the reason is trimmed, and a call without one is announced as having none", async () => {
		const trimmed = createScene();
		await restartAndReplaceProcess(trimmed, await load(trimmed), "  needs reload \n");
		const afterTrimmed = await load(trimmed);
		await startSession(afterTrimmed);
		expect(afterTrimmed.userMessages[0]?.text).toContain("Reason was: needs reload.");

		const bare = createScene();
		await restartAndReplaceProcess(bare, await load(bare), undefined);
		const afterBare = await load(bare);
		await startSession(afterBare);
		expect(afterBare.userMessages[0]?.text).toContain("No reason was recorded.");
		expect(afterBare.userMessages[0]?.text).not.toContain("Reason was");
	});

	test("an announcement the host refuses is logged and the marker stays pending, so the next start delivers it once", async () => {
		const scene = createScene();
		await restartAndReplaceProcess(scene, await load(scene), "retry me");

		scene.host.userMessageFailure = new Error("not admitted");
		const failing = await load(scene);
		await startSession(failing);
		expect(failing.userMessages).toHaveLength(1);
		expect(failing.logged).toEqual([{ message: "harness-restart: completion notice failed", details: { error: "not admitted" } }]);
		expect(customEntries(scene.manager)).toHaveLength(1);

		scene.host.userMessageFailure = undefined;
		const retrying = await load(scene);
		await startSession(retrying);
		await startSession(retrying);
		expect(retrying.userMessages).toHaveLength(1);
		expect(retrying.userMessages[0]?.text).toContain("Reason was: retry me.");
		expect(customEntries(scene.manager)).toHaveLength(2);

		const after = await load(scene);
		await startSession(after);
		expect(after.userMessages).toEqual([]);
	});

	test("a subagent session start neither announces nor consumes the marker; a main one outside the TUI announces but does not touch the tool set", async () => {
		const scene = createScene();
		await restartAndReplaceProcess(scene, await load(scene), "main only");

		scene.host.agentKind = "sub";
		const subagent = await load(scene);
		await startSession(subagent);
		expect(subagent.userMessages).toEqual([]);
		expect(customEntries(scene.manager)).toHaveLength(1);

		scene.host.agentKind = "main";
		scene.host.mode = "print";
		const printing = await load(scene);
		await startSession(printing);
		expect(printing.userMessages).toHaveLength(1);
		expect(printing.activations).toEqual([]);
		expect(customEntries(scene.manager)).toHaveLength(2);
	});

	test("a fresh session announces nothing", async () => {
		const scene = createScene();
		const incarnation = await load(scene);

		await startSession(incarnation);

		expect(incarnation.userMessages).toEqual([]);
		expect(customEntries(scene.manager)).toEqual([]);
	});

	const boundaries: readonly { readonly name: string; readonly append: (manager: SessionManager) => void }[] = [
		{ name: "a /clear boundary", append: (manager) => void manager.appendResetBoundary() },
		{
			name: "a compaction",
			append: (manager) => {
				const first = manager.getBranch()[0];
				if (first === undefined) throw new Error("no marker entry");
				manager.appendCompaction("summary", undefined, first.id, 100);
			},
		},
	];

	for (const boundary of boundaries) {
		test(`${boundary.name} after the restart and before the announcement retires the marker`, async () => {
			const scene = createScene();
			await restartAndReplaceProcess(scene, await load(scene), "stale");
			boundary.append(scene.manager);

			const next = await load(scene);
			await startSession(next);

			expect(next.userMessages).toEqual([]);
		});
	}

	test("a marker entry with malformed data is ignored", async () => {
		const donor = createScene();
		await restartAndReplaceProcess(donor, await load(donor), "donor");
		const type = customEntries(donor.manager)[0]?.customType;
		if (type === undefined) throw new Error("no marker type observed");

		const scene = createScene();
		scene.manager.appendCustomEntry(type, { reason: 7, at: "yesterday" });
		const incarnation = await load(scene);
		await startSession(incarnation);

		expect(incarnation.userMessages).toEqual([]);
		expect(customEntries(scene.manager)).toHaveLength(1);
	});

	test("the marker is a session entry on disk: a restart writes it, the next process announces it once, the third finds it consumed", async () => {
		const root = mkdtempSync("/tmp/omp-harness-restart-");
		const sessionDir = join(root, "sessions");
		let manager = SessionManager.create(root, sessionDir);
		try {
			const first = createScene(manager);
			await restartAndReplaceProcess(first, await load(first), "disk round trip");
			await manager.ensureOnDisk();
			await manager.flush();
			const file = manager.getSessionFile();
			if (file === undefined) throw new Error("the session has no file");
			expect(customLinesOf(file).map((entry) => entry.data)).toEqual([{ reason: "disk round trip", at: expect.any(Number) }]);
			await manager.close();

			manager = await SessionManager.open(file, sessionDir);
			const second = createScene(manager);
			const announcing = await load(second);
			await startSession(announcing);
			await manager.flush();
			expect(announcing.userMessages).toHaveLength(1);
			expect(announcing.userMessages[0]?.text).toContain("Reason was: disk round trip.");
			expect(customLinesOf(file).map((entry) => entry.data)).toEqual([
				{ reason: "disk round trip", at: expect.any(Number) },
				{ consumed: true, at: expect.any(Number) },
			]);
			await manager.close();

			manager = await SessionManager.open(file, sessionDir);
			const third = createScene(manager);
			const silent = await load(third);
			await startSession(silent);
			expect(silent.userMessages).toEqual([]);
		} finally {
			await manager.close();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

function customLinesOf(file: string): CustomEntryView[] {
	const views: CustomEntryView[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (line === "") continue;
		const parsed: unknown = JSON.parse(line);
		if (typeof parsed !== "object" || parsed === null) continue;
		if (!("type" in parsed) || parsed.type !== "custom") continue;
		if (!("customType" in parsed) || typeof parsed.customType !== "string") continue;
		views.push({ customType: parsed.customType, data: "data" in parsed ? parsed.data : undefined });
	}
	return views;
}

describe("harness_restart activation", () => {
	test("registers the tool inactive and essential, and activates it once for a main TUI session", async () => {
		const scene = createScene();
		const incarnation = await load(scene);

		expect(incarnation.tool).toMatchObject({ name: TOOL, defaultInactive: true, loadMode: "essential", approval: "exec" });

		await startSession(incarnation);
		await startSession(incarnation);

		expect(incarnation.activations).toEqual([["harness_restart", "read"]]);
		expect(scene.host.activeTools).toEqual(["harness_restart", "read"]);
	});

	test("does not activate the tool for a subagent or outside the TUI", async () => {
		for (const arrange of [
			(host: Host) => {
				host.agentKind = "sub";
			},
			(host: Host) => {
				host.mode = "rpc";
			},
		]) {
			const scene = createScene();
			arrange(scene.host);
			const incarnation = await load(scene);

			await startSession(incarnation);

			expect(incarnation.activations).toEqual([]);
			expect(scene.host.activeTools).toEqual(["read"]);
		}
	});

	test("a session_start hook failure is logged and does not escape", async () => {
		const scene = createScene();
		const incarnation = await load(scene);
		scene.host.setActiveToolsFailure = new Error("registry closed");

		await startSession(incarnation);

		expect(incarnation.logged).toEqual([{ message: "harness-restart: session_start hook failed", details: { error: "registry closed" } }]);
	});
});
