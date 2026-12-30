import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentBeforeModelCall, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { AgentEndEvent, ExtensionAPI, ToolInfo } from "@oh-my-pi/pi-coding-agent";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionRuntime as RuntimeActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { ReadonlySessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionWorktreeBranch } from "@oh-my-pi/pi-coding-agent/session/session-worktree";
import { cfgWorktreeCleanSource } from "@oh-my-pi/pi-coding-agent/task/settings";
import { cfgTodoReminders } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { errorText } from "../agent/extensions/_shared/errors.ts";
import { stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import type { CheckCard, WtCard } from "../agent/extensions/wt-tool/card.ts";
import wtTool from "../agent/extensions/wt-tool/index.ts";
import { inertTimer, loggerOf, MAIN_AGENT, sessionHandle, sessionManagerOf, uiContext } from "./host-fixtures.ts";
import { execIn, git, jobSnapshot, sessionModesOf } from "./wt-test-host.ts";

type ToolName = "wt" | "wt_remove";
type SendMessage = ExtensionAPI["sendMessage"];
type Sent = { readonly message: Exclude<Parameters<SendMessage>[0], string>; readonly options: Parameters<SendMessage>[1] };
type Logged = { readonly level: "info" | "warn"; readonly message: string; readonly details: unknown };
type Repo = { readonly root: string; readonly mainDir: string };
type Checkout = { readonly path: string; readonly branch: string | null };
type ToolResult = AgentToolResult<WtCard>;
type SessionState = { cwd: string; sessionId: string };
type Host = {
	readonly world: World;
	readonly settings: Settings;
	readonly session: SessionState;
	readonly sessionManager: ReadonlySessionManager;
	readonly logged: Logged[];
	readonly messages: Sent[];
	readonly notices: string[];
	readonly activations: string[][];
	call(name: ToolName, params?: Record<string, unknown>): Promise<ToolResult>;
	emit(name: string, event: unknown): Promise<void>;
	startTurn(): Promise<void>;
	endTurn(event?: Partial<AgentEndEvent>): Promise<void>;
	shutdown(): Promise<void>;
	tick(): void;
	timerCount(): number;
	timerCallbacks(): (() => void)[];
	nextMessage(): Promise<Sent>;
	runQueued(): Promise<Sent>;
	gates: Set<AgentBeforeModelCall>;
	stopsBeforeModelCall(): Promise<boolean>;
	cwd(): string;
};

type World = {
	idle: boolean;
	pendingMessages: boolean;
	mode: "tui" | "print";
	agentKind: "main" | "sub";
	vibe: boolean;
	collabGuest: boolean;
	ui: "forwarded" | "dropped" | "other-session";
	jobs: readonly { readonly id: string; readonly label: string }[];
	movesFollow: boolean;
	onMove: (target: string) => void;
	createWorktree: (branch: string | undefined) => void;
	moves: string[];
	worktreeCalls: (string | undefined)[];
};

const WAITING = "wt_remove: waiting for in-memory sessions working in the worktree";
const TEST_TIMEOUT_MS = 30_000;

let template: string;
const repos: Repo[] = [];
const hosts: Host[] = [];
const cleanups: (() => void | Promise<void>)[] = [];

const real = (dir: string): string => {
	try {
		return realpathSync(dir);
	} catch {
		return dir;
	}
};

function checkouts(dir: string): Checkout[] {
	return git(dir, "worktree", "list", "--porcelain")
		.trim()
		.split("\n\n")
		.map((block) => {
			const lines = block.split("\n");
			const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length) ?? "";
			const branch = lines.find((line) => line.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length) ?? null;
			return { path: real(path), branch };
		});
}

const branches = (dir: string): string[] =>
	git(dir, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter(Boolean).sort();

beforeAll(() => {
	const mainDir = mkdtempSync("/tmp/omp-wt-template-");
	template = mainDir;
	git(mainDir, "init", "-q", "-b", "main");
	git(mainDir, "config", "user.name", "wt-tool test");
	git(mainDir, "config", "user.email", "wt-tool@example.invalid");
	git(mainDir, "config", "commit.gpgsign", "false");
	git(mainDir, "config", "gc.auto", "0");
	git(mainDir, "config", "maintenance.auto", "false");
	for (const file of ["tracked.txt", "other.txt", "move-me.txt"]) writeFileSync(join(mainDir, file), "base\n");
	writeFileSync(join(mainDir, ".gitignore"), "*.log\n");
	git(mainDir, "add", "tracked.txt", "other.txt", "move-me.txt", ".gitignore");
	git(mainDir, "commit", "-q", "-m", "base");
});

afterAll(async () => {
	for (const host of hosts.splice(0)) await host.shutdown();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	for (const repo of repos.splice(0)) rmSync(repo.root, { recursive: true, force: true });
	rmSync(template, { recursive: true, force: true });
});

function makeWorkspace(): Repo {
	const root = realpathSync(mkdtempSync("/tmp/omp-wt-tool-"));
	const mainDir = join(root, "main");
	mkdirSync(mainDir);
	mkdirSync(join(root, "worktrees"));
	const repo = { root, mainDir };
	repos.push(repo);
	return repo;
}

function makeRepo(): Repo {
	const repo = makeWorkspace();
	cpSync(template, repo.mainDir, { recursive: true });
	return repo;
}

function addCheckout(repo: Repo, branch: string): string {
	const dir = join(repo.root, "worktrees", branch.replaceAll("/", "-"));
	git(repo.mainDir, "worktree", "add", "-q", "-b", branch, dir);
	return real(dir);
}

function commitIn(dir: string, file: string, message: string): void {
	writeFileSync(join(dir, file), `${message}\n`);
	git(dir, "add", file);
	git(dir, "commit", "-q", "-m", message);
}

function subagent(root: string, id: string, status: "idle" | "running", cwd: string): void {
	const session = sessionHandle({ sessionManager: sessionManagerOf(cwd), dispose: async () => {} });
	AgentRegistry.global().register({ id, displayName: id, kind: "sub", session, sessionFile: join(root, `${id}.jsonl`), status });
	if (status === "idle") AgentLifecycleManager.global().adopt(id, { idleTtlMs: 0 });
	cleanups.push(async () => {
		await AgentLifecycleManager.global().release(id);
	});
}

function helperSession(id: string, cwd: string): void {
	const session = sessionHandle({ sessionManager: sessionManagerOf(cwd) });
	AgentRegistry.global().register({ id, displayName: id, kind: "sub", session, sessionFile: null, status: "running" });
	cleanups.push(() => {
		AgentRegistry.global().unregister(id);
	});
}

function toolInfo(parameters: ToolInfo["parameters"], name: string, source: "builtin" | "extension"): ToolInfo {
	return { name, description: name, parameters, sourceInfo: { path: `<${name}>`, source, scope: "temporary", origin: "top-level" } };
}

async function startHost(
	repo: Repo,
	cwd: string,
	options: { readonly active?: readonly string[]; readonly failActivation?: boolean } = {},
): Promise<Host> {
	const timers = new Map<Timer, () => void>();
	const logged: Logged[] = [];
	const messages: Sent[] = [];
	const notices: string[] = [];
	const activations: string[][] = [];
	const wakers: (() => void)[] = [];
	let consumed = 0;
	let active = [...(options.active ?? [])];
	const settings = Settings.isolated({});
	const world: World = {
		idle: true,
		pendingMessages: false,
		mode: "tui",
		agentKind: "main",
		vibe: false,
		collabGuest: false,
		ui: "forwarded",
		jobs: [],
		movesFollow: true,
		onMove: () => {},
		createWorktree: () => {},
		moves: [],
		worktreeCalls: [],
	};
	const session: SessionState = { cwd, sessionId: crypto.randomUUID() };
	const sessionManager = sessionManagerOf(cwd, {
		getCwd: () => session.cwd,
		getSessionId: () => session.sessionId,
		getSessionFile: () => undefined,
	});
	const gates = new Set<AgentBeforeModelCall>();
	const mode: InteractiveMode = Object.create(InteractiveMode.prototype);
	Object.defineProperties(mode, {
		session: {
			value: {
				agent: {
					addBeforeModelCall: (gate: AgentBeforeModelCall) => {
						gates.add(gate);
						return () => gates.delete(gate);
					},
				},
			},
		},
		sessionManager: { value: sessionManager },
		settings: { value: settings },
		collabGuest: { get: () => world.collabGuest },
		composer: { value: { addToHistory: () => {} } },
		showError: { value: () => {}, writable: true, configurable: true },
		showWarning: { value: () => {}, writable: true, configurable: true },
		showStatus: { value: () => {}, writable: true, configurable: true },
		present: { value: () => {}, writable: true, configurable: true },
		handleMoveCommand: {
			value: async (target?: string) => {
				world.moves.push(target ?? "");
				world.onMove(target ?? "");
				if (world.movesFollow && target !== undefined) session.cwd = target;
			},
		},
		handleWorktreeCommand: {
			value: async (branch?: string) => {
				world.worktreeCalls.push(branch);
				world.createWorktree(branch);
			},
		},
	});
	const otherMode: InteractiveMode = Object.create(InteractiveMode.prototype);
	Object.defineProperties(otherMode, { sessionManager: { value: { getSessionId: () => "another-session" } } });
	world.createWorktree = (branch) => {
		const name = branch?.trim() || defaultSessionWorktreeBranch();
		const dir = join(repo.root, "worktrees", name.replaceAll("/", "-"));
		try {
			git(session.cwd, "worktree", "add", "-q", "-b", name, dir);
			session.cwd = real(dir);
		} catch (error) {
			mode.showError(`Worktree creation failed: ${errorText(error)}`);
		}
	};
	const log = (level: Logged["level"]) => (message: string, details?: Record<string, unknown>) => {
		logged.push({ level, message, details });
	};
	const runtime: RuntimeActions = new ExtensionRuntime();
	runtime.sendMessage = (message, sendOptions) => {
		if (typeof message === "string") throw new Error("expected a structured worktree outcome");
		messages.push({ message, options: sendOptions });
		for (const wake of wakers.splice(0)) wake();
	};
	runtime.getActiveTools = () => active;
	runtime.setActiveTools = async (names) => {
		activations.push([...names]);
		if (options.failActivation) throw new Error("the host refused the tool change");
		active = [...names];
	};
	const extension = await loadExtensionFromFactory(
		(api) => {
			api.exec = (command, args, execOptions) => execIn(command, args, execOptions?.cwd ?? cwd);
			api.logger = loggerOf({ info: log("info"), warn: log("warn") });
			wtTool(api);
		},
		cwd,
		new EventBus(),
		runtime,
		"wt-tool",
	);
	const parameters = extension.tools.get("wt")?.definition.parameters;
	if (parameters === undefined) throw new Error("wt was not registered");
	runtime.getAllTools = () => [
		toolInfo(parameters, "read", "builtin"),
		toolInfo(parameters, "bash", "builtin"),
		toolInfo(parameters, "wt", "extension"),
		toolInfo(parameters, "wt_remove", "extension"),
	];
	const ctx = stubExtensionContext({
		get mode() {
			return world.mode;
		},
		get agent() {
			return { ...MAIN_AGENT, kind: world.agentKind };
		},
		sessionManager,
		sessionModes: sessionModesOf(() => world.vibe),
		ui: uiContext({
			getToolsExpanded: () => false,
			setToolsExpanded: (expanded) => {
				if (world.ui === "forwarded") InteractiveMode.prototype.setToolsExpanded.call(mode, expanded);
				if (world.ui === "other-session") InteractiveMode.prototype.setToolsExpanded.call(otherMode, expanded);
			},
			notify: (message) => {
				notices.push(message);
			},
		}),
		getAsyncJobSnapshot: () => jobSnapshot(world.jobs),
		isIdle: () => world.idle,
		hasPendingMessages: () => world.pendingMessages,
		setInterval: (callback) => {
			const timer = inertTimer();
			timers.set(timer, callback);
			return timer;
		},
		clearTimer: (timer) => {
			timers.delete(timer);
		},
	});
	const mainId = `wt-tool-main-${session.sessionId}`;
	AgentRegistry.global().register({
		id: mainId,
		displayName: mainId,
		kind: "main",
		session: sessionHandle({ sessionManager, settings }),
		sessionFile: null,
		status: "running",
	});
	const emit = async (name: string, event: unknown): Promise<void> => {
		for (const handler of extension.handlers.get(name) ?? []) await handler(event, ctx);
	};
	const host: Host = {
		world,
		settings,
		session,
		sessionManager,
		logged,
		messages,
		notices,
		activations,
		call: async (name: ToolName, params: Record<string, unknown> = {}): Promise<ToolResult> => {
			const tool = extension.tools.get(name)?.definition;
			if (tool === undefined) throw new Error(`${name} was not registered`);
			// SAFETY: wt and wt_remove return AgentToolResult<WtCard> from execute.
			return (await tool.execute("call", params, undefined, undefined, ctx)) as ToolResult;
		},
		emit,
		startTurn: () => emit("agent_start", { type: "agent_start" }),
		endTurn: (event: Partial<AgentEndEvent> = {}) => emit("agent_end", { type: "agent_end", messages: [], ...event }),
		shutdown: async () => {
			await emit("session_shutdown", { type: "session_shutdown" });
			AgentRegistry.global().unregister(mainId);
		},
		tick: () => {
			for (const callback of [...timers.values()]) callback();
		},
		timerCount: () => timers.size,
		timerCallbacks: () => [...timers.values()],
		nextMessage: async (): Promise<Sent> => {
			while (messages.length <= consumed) {
				const gate = Promise.withResolvers<void>();
				wakers.push(gate.resolve);
				await gate.promise;
			}
			const sent = messages[consumed];
			consumed += 1;
			if (sent === undefined) throw new Error("wt-tool sent no message");
			return sent;
		},
		runQueued: async (): Promise<Sent> => {
			await host.endTurn();
			host.tick();
			return host.nextMessage();
		},
		gates,
		stopsBeforeModelCall: async () => {
			const results = await Promise.all([...gates].map((gate) => gate({ messages: [] })));
			return results.some((result) => result?.stop === true);
		},
		cwd: () => sessionManager.getCwd(),
	};
	hosts.push(host);
	return host;
}

const textOf = (result: ToolResult): string => result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

function checkOf(result: ToolResult): CheckCard {
	const details = result.details;
	if (details?.kind !== "check" && details?.kind !== "confirm-mismatch") throw new Error(`expected a check card, got ${details?.kind}`);
	return details.check;
}

function inWorktreeOf(result: ToolResult): Extract<WtCard, { kind: "in-worktree" }> {
	const details = result.details;
	if (details?.kind !== "in-worktree") throw new Error(`expected an in-worktree card, got ${details?.kind}`);
	return details;
}

function outcomeFields(sent: Sent): Record<string, unknown> {
	const details: unknown = sent.message.details;
	if (typeof details !== "object" || details === null) throw new Error("the message carries no details");
	return Object.fromEntries(Object.entries(details));
}

function assistant(stopReason: AssistantMessage["stopReason"], errorMessage?: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-responses",
		provider: "test",
		model: "test-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		...(errorMessage === undefined ? {} : { errorMessage }),
		timestamp: Date.now(),
	};
}

async function queueRemoval(host: Host): Promise<CheckCard> {
	const check = checkOf(await host.call("wt_remove"));
	const queued = await host.call("wt_remove", { confirm: check.confirm });
	expect(queued.details).toMatchObject({ kind: "queued-remove", worktree: check.worktree });
	return check;
}

const statusOf = (id: string): string | undefined => AgentRegistry.global().get(id)?.status;

function heal(host: Host): void {
	Object.assign(host.world, { mode: "tui", agentKind: "main", vibe: false, collabGuest: false, ui: "forwarded" });
}

describe("wt creates a worktree for the session", () => {
	test.concurrent(
		"the queued request waits for the turn to end, passes the trimmed branch to /wt and reports the worktree git created",
		async () => {
			const repo = makeRepo();
			const host = await startHost(repo, repo.mainDir);
			const queued = await host.call("wt", { branch: "  feat-x  " });
			expect(queued.isError).toBeUndefined();
			expect(queued.details).toEqual({ kind: "queued-create", branch: "feat-x" });
			expect(textOf(queued)).toStartWith("Switching to a new worktree on branch `feat-x`: this turn stops here");
			expect(host.world.worktreeCalls).toEqual([]);
			expect(checkouts(repo.mainDir)).toHaveLength(1);

			const sent = await host.runQueued();
			const created = real(join(repo.root, "worktrees", "feat-x"));
			expect(host.world.worktreeCalls).toEqual(["feat-x"]);
			expect(checkouts(repo.mainDir)).toEqual([
				{ path: repo.mainDir, branch: "main" },
				{ path: created, branch: "feat-x" },
			]);
			expect(existsSync(join(created, "tracked.txt"))).toBe(true);
			expect(sent.options).toEqual({ triggerTurn: true });
			expect(sent.message).toMatchObject({
				customType: "wt-tool",
				display: true,
				attribution: "agent",
				details: { kind: "created", from: repo.mainDir, to: created, branch: "feat-x", output: [] },
			});
			expect(sent.message.content).toStartWith(`New worktree created; this session moved from \`${repo.mainDir}\` to \`${created}\`.`);
			expect(host.cwd()).toBe(created);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"the reported branch is the one git has in the new worktree, not the one requested",
		async () => {
			const repo = makeRepo();
			const host = await startHost(repo, repo.mainDir);
			host.world.createWorktree = () => {
				const dir = join(repo.root, "worktrees", "other");
				git(repo.mainDir, "worktree", "add", "-q", "-b", "other", dir);
				host.session.cwd = real(dir);
			};
			await host.call("wt", { branch: "feat-x" });
			const sent = await host.runQueued();
			expect(sent.message.details).toMatchObject({ kind: "created", to: real(join(repo.root, "worktrees", "other")), branch: "other" });
			expect(branches(repo.mainDir)).toEqual(["main", "other"]);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent.each([
		["omitted", {}],
		["blank", { branch: "   \t" }],
	])(
		"a %s branch asks /wt for its default name",
		async (_name, params) => {
			const repo = makeRepo();
			const host = await startHost(repo, repo.mainDir);
			const queued = await host.call("wt", params);
			expect(queued.details).toEqual({ kind: "queued-create", branch: null });
			expect(textOf(queued)).not.toContain("on branch");

			const sent = await host.runQueued();
			const [, added] = checkouts(repo.mainDir);
			expect(host.world.worktreeCalls).toEqual([undefined]);
			expect(added?.branch).toBeTruthy();
			expect(sent.message.details).toMatchObject({ kind: "created", from: repo.mainDir, branch: added?.branch });
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"a refused creation is reported as not created, with the error the host showed, and nothing moves",
		async () => {
			const repo = makeRepo();
			const host = await startHost(repo, repo.mainDir);
			await host.call("wt", { branch: "main" });
			const sent = await host.runQueued();
			const output = outcomeFields(sent).output;
			expect(sent.message.details).toMatchObject({ kind: "not-created", cwd: repo.mainDir });
			expect(output).toEqual([expect.stringMatching(/^Error: Worktree creation failed: .*already exists/s)]);
			expect(sent.message.content).toStartWith(`No worktree was created; the session is still in \`${repo.mainDir}\`.`);
			expect(host.cwd()).toBe(repo.mainDir);
			expect(checkouts(repo.mainDir)).toEqual([{ path: repo.mainDir, branch: "main" }]);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"a /wt handler that throws is reported as not created with its message",
		async () => {
			const repo = makeRepo();
			const host = await startHost(repo, repo.mainDir);
			host.world.createWorktree = () => {
				throw new Error("disk is full");
			};
			await host.call("wt");
			const sent = await host.runQueued();
			expect(sent.message.details).toEqual({ kind: "not-created", cwd: repo.mainDir, output: ["Error: disk is full"] });
			expect(host.cwd()).toBe(repo.mainDir);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"an unexpected failure while queuing is a tool error and leaves nothing queued",
		async () => {
			const repo = makeRepo();
			const host = await startHost(repo, repo.mainDir);
			const getCwd = host.sessionManager.getCwd;
			host.sessionManager.getCwd = () => {
				throw new Error("cwd unavailable");
			};
			const failed = await host.call("wt", { branch: "x" });
			host.sessionManager.getCwd = getCwd;
			expect(failed.isError).toBe(true);
			expect(failed.details).toEqual({ kind: "error", error: "cwd unavailable" });
			expect(textOf(failed)).toBe("wt: cwd unavailable");
			expect(host.logged).toContainEqual({ level: "warn", message: "wt: tool failed", details: { error: "cwd unavailable" } });
			expect((await host.call("wt")).details).toEqual({ kind: "queued-create", branch: null });
		},
		TEST_TIMEOUT_MS,
	);
});

describe("wt from inside a linked worktree", () => {
	test.concurrent(
		"nothing is queued: the report names worktree, branch, HEAD, uncommitted entries and main checkout and offers a confirm value",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			commitIn(linked, "feat.txt", "feat work");
			writeFileSync(join(linked, "scratch.txt"), "x\n");
			const host = await startHost(repo, linked);
			const result = await host.call("wt", { branch: "ignored" });
			const card = inWorktreeOf(result);
			expect(result.isError).toBeUndefined();
			expect(card).toMatchObject({
				mismatch: false,
				worktree: linked,
				branch: "feat",
				uncommitted: 1,
				mainDir: repo.mainDir,
				cleanSource: false,
			});
			expect(card.head).toContain("feat work");
			const text = textOf(result);
			expect(text).toStartWith("Nothing was created: this session is already in a linked worktree.");
			expect(text).toContain(`Worktree: ${linked}`);
			expect(text).toContain("Branch: feat");
			expect(text).toContain("Uncommitted entries: 1");
			expect(text).toContain(`Main checkout: ${repo.mainDir}`);
			expect(text).toEndWith(`call wt again with confirm="${card.confirm}".`);

			await host.endTurn();
			host.tick();
			expect(host.world.worktreeCalls).toEqual([]);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"a matching confirm, even padded, queues a worktree from here; a mismatching one explains itself and queues nothing",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			const host = await startHost(repo, linked);
			const { confirm } = inWorktreeOf(await host.call("wt"));

			const mismatch = await host.call("wt", { confirm: "stale" });
			expect(inWorktreeOf(mismatch)).toMatchObject({ mismatch: true, confirm });
			expect(textOf(mismatch)).toStartWith("The given confirm value does not match this worktree, so nothing was queued.\n");
			await host.endTurn();
			host.tick();
			expect(host.world.worktreeCalls).toEqual([]);

			const queued = await host.call("wt", { branch: "nested", confirm: `  ${confirm}  ` });
			expect(queued.details).toEqual({ kind: "queued-create", branch: "nested" });
			const sent = await host.runQueued();
			const nested = real(join(repo.root, "worktrees", "nested"));
			expect(sent.message.details).toMatchObject({ kind: "created", from: linked, to: nested, branch: "nested" });
			expect(checkouts(repo.mainDir).map((entry) => entry.branch)).toEqual(["main", "feat", "nested"]);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"with worktree.cleanSource on, the report warns that this worktree is reset and cleaned",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			const host = await startHost(repo, linked);
			expect(inWorktreeOf(await host.call("wt")).cleanSource).toBe(false);
			cfgWorktreeCleanSource.override(host.settings, true);
			const result = await host.call("wt");
			expect(inWorktreeOf(result).cleanSource).toBe(true);
			expect(textOf(result)).toContain("`worktree.cleanSource` is on, so this worktree is then reset and cleaned");
		},
		TEST_TIMEOUT_MS,
	);
});

describe("wt and wt_remove refuse before queueing anything", () => {
	const refusals: {
		readonly name: string;
		readonly arrange: (host: Host) => void;
		readonly why: Extract<WtCard, { kind: "blocked" }>["why"];
	}[] = [
		{
			name: "outside the interactive TUI",
			arrange: (host) => {
				host.world.mode = "print";
			},
			why: { kind: "not-eligible" },
		},
		{
			name: "in a subagent",
			arrange: (host) => {
				host.world.agentKind = "sub";
			},
			why: { kind: "not-eligible" },
		},
		{
			name: "in vibe mode",
			arrange: (host) => {
				host.world.vibe = true;
			},
			why: { kind: "vibe" },
		},
		{
			name: "when the TUI cannot be reached from the session",
			arrange: (host) => {
				host.world.ui = "dropped";
			},
			why: { kind: "host", reason: expect.stringContaining("not reachable") },
		},
		{
			name: "when the TUI shows another session",
			arrange: (host) => {
				host.world.ui = "other-session";
			},
			why: { kind: "host", reason: expect.stringContaining("different session") },
		},
		{
			name: "for a collab guest",
			arrange: (host) => {
				host.world.collabGuest = true;
			},
			why: { kind: "collab-guest" },
		},
	];

	test.concurrent.each(refusals)(
		"$name",
		async ({ arrange, why }) => {
			const repo = makeRepo();
			const host = await startHost(repo, repo.mainDir);
			arrange(host);
			for (const tool of ["wt", "wt_remove"] as const) {
				const refused = await host.call(tool);
				expect(refused.isError).toBe(true);
				expect(refused.details).toEqual({ kind: "blocked", why });
				expect(textOf(refused)).toStartWith(`${tool}: `);
			}
			expect(cfgTodoReminders.get(host.settings)).toBe(true);
			heal(host);
			expect((await host.call("wt")).details).toEqual({ kind: "queued-create", branch: null });
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent.each([
		[
			"vibe mode outranks an already queued request",
			async (host: Host) => {
				await host.call("wt");
				host.world.vibe = true;
			},
			{ kind: "vibe" },
		],
		[
			"an already queued request outranks an unreachable TUI",
			async (host: Host) => {
				await host.call("wt");
				host.world.ui = "dropped";
			},
			{ kind: "already-queued", request: "create" },
		],
		[
			"an unreachable TUI outranks a collab guest",
			async (host: Host) => {
				host.world.ui = "dropped";
				host.world.collabGuest = true;
			},
			{ kind: "host", reason: expect.stringContaining("not reachable") },
		],
		[
			"not being eligible outranks every other reason",
			async (host: Host) => {
				await host.call("wt");
				Object.assign(host.world, { mode: "print", vibe: true, collabGuest: true, ui: "dropped" });
			},
			{ kind: "not-eligible" },
		],
	] as const)(
		"%s",
		async (_name, arrange, why) => {
			const repo = makeRepo();
			const host = await startHost(repo, repo.mainDir);
			await arrange(host);
			const refused = await host.call("wt");
			expect(refused.details).toEqual({ kind: "blocked", why });
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"a request that is already queued stays, whichever tool is called next",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			const host = await startHost(repo, repo.mainDir);
			await host.call("wt", { branch: "first" });
			const second = await host.call("wt", { branch: "second" });
			expect(second.details).toEqual({ kind: "blocked", why: { kind: "already-queued", request: "create" } });
			expect(textOf(second)).toBe("wt: /wt is already under way; its outcome arrives as the next message.");
			const removal = await host.call("wt_remove", { confirm: "whatever" });
			expect(removal.details).toEqual({ kind: "blocked", why: { kind: "already-queued", request: "create" } });
			const sent = await host.runQueued();
			expect(host.world.worktreeCalls).toEqual(["first"]);
			expect(sent.message.details).toMatchObject({ kind: "created", branch: "first" });

			const other = await startHost(repo, linked);
			await queueRemoval(other);
			const blocked = await other.call("wt");
			expect(blocked.details).toEqual({ kind: "blocked", why: { kind: "already-queued", request: "remove" } });
			expect(textOf(blocked)).toBe("wt: worktree removal is already under way; its outcome arrives as the next message.");
		},
		TEST_TIMEOUT_MS,
	);
});

describe("an accepted call stops the turn before the next model call", () => {
	const promptStarts = (host: Host): Promise<void> => host.emit("before_agent_start", { type: "before_agent_start", prompt: "go" });

	test.concurrent.each(["create", "remove"] as const)(
		"the %s request stops the run at once, and model calls go through before it and after it ran",
		async (request) => {
			const repo = makeRepo();
			const host = await startHost(repo, request === "create" ? repo.mainDir : addCheckout(repo, "feat"));
			await promptStarts(host);
			await promptStarts(host);
			expect(host.gates.size).toBe(1);
			expect(await host.stopsBeforeModelCall()).toBe(false);

			if (request === "create") await host.call("wt");
			else await queueRemoval(host);
			expect(await host.stopsBeforeModelCall()).toBe(true);

			await host.runQueued();
			expect(await host.stopsBeforeModelCall()).toBe(false);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"a check, a refused call and a user interrupt leave the run going",
		async () => {
			const repo = makeRepo();
			const host = await startHost(repo, addCheckout(repo, "feat"));
			await promptStarts(host);
			await host.call("wt_remove");
			await host.call("wt_remove", { confirm: "stale" });
			await host.call("wt");
			expect(await host.stopsBeforeModelCall()).toBe(false);

			await queueRemoval(host);
			await host.endTurn({ messages: [assistant("aborted", USER_INTERRUPT_LABEL)] });
			expect(await host.stopsBeforeModelCall()).toBe(false);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"the gate is only on the interactive main session, and leaves with the session",
		async () => {
			const repo = makeRepo();
			const sub = await startHost(repo, repo.mainDir);
			sub.world.agentKind = "sub";
			await promptStarts(sub);
			expect(sub.gates.size).toBe(0);

			const host = await startHost(repo, repo.mainDir);
			for (const event of ["session_switch", "session_shutdown"]) {
				await promptStarts(host);
				expect(host.gates.size).toBe(1);
				await host.emit(event, { type: event });
				expect(host.gates.size).toBe(0);
			}
		},
		TEST_TIMEOUT_MS,
	);
});

describe("a queued request runs only at the end of a turn", () => {
	test.concurrent(
		"it waits for an idle session without pending messages and runs exactly once",
		async () => {
			const repo = makeRepo();
			const host = await startHost(repo, repo.mainDir);
			await host.call("wt", { branch: "gate" });
			await host.endTurn();
			expect(host.timerCount()).toBe(1);
			const [stale] = host.timerCallbacks();
			if (stale === undefined) throw new Error("no timer was armed");

			host.world.idle = false;
			host.tick();
			host.world.idle = true;
			host.world.pendingMessages = true;
			host.tick();
			expect(host.world.worktreeCalls).toEqual([]);
			expect(host.timerCount()).toBe(1);

			host.world.pendingMessages = false;
			stale();
			stale();
			expect(host.world.worktreeCalls).toEqual(["gate"]);
			expect(host.timerCount()).toBe(0);
			await host.nextMessage();
			expect(host.world.worktreeCalls).toEqual(["gate"]);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"an end of turn that will continue does not arm it; one that only awaits background work does",
		async () => {
			const repo = makeRepo();
			const host = await startHost(repo, repo.mainDir);
			await host.call("wt");
			await host.endTurn({ willContinue: true });
			expect(host.timerCount()).toBe(0);
			host.tick();
			expect(host.world.worktreeCalls).toEqual([]);
			await host.endTurn({ willContinue: true, awaitingAsyncWork: true });
			expect(host.timerCount()).toBe(1);
			host.tick();
			expect(host.world.worktreeCalls).toEqual([undefined]);
			await host.nextMessage();
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"a new turn disarms it again and the next end of turn re-arms it, while it stays queued",
		async () => {
			const repo = makeRepo();
			const host = await startHost(repo, repo.mainDir);
			await host.call("wt");
			await host.endTurn();
			expect(host.timerCount()).toBe(1);
			await host.startTurn();
			expect(host.timerCount()).toBe(0);
			host.tick();
			expect(host.world.worktreeCalls).toEqual([]);
			expect((await host.call("wt")).details).toEqual({ kind: "blocked", why: { kind: "already-queued", request: "create" } });
			await host.endTurn();
			expect(host.timerCount()).toBe(1);
			host.tick();
			expect(host.world.worktreeCalls).toEqual([undefined]);
			await host.nextMessage();
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"an end of turn without a queued request does nothing",
		async () => {
			const repo = makeWorkspace();
			const host = await startHost(repo, repo.mainDir);
			await host.endTurn();
			expect(host.timerCount()).toBe(0);
			await host.endTurn({ messages: [assistant("aborted", USER_INTERRUPT_LABEL)] });
			expect(host.messages).toEqual([]);
			expect(host.notices).toEqual([]);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent.each(["create", "remove"] as const)(
		"a user interrupt of the turn cancels the queued %s request and tells the next turn",
		async (request) => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			const host = await startHost(repo, request === "create" ? repo.mainDir : linked);
			if (request === "create") await host.call("wt");
			else await queueRemoval(host);
			expect(cfgTodoReminders.get(host.settings)).toBe(false);

			await host.endTurn({ messages: [assistant("stop"), assistant("aborted", USER_INTERRUPT_LABEL)] });
			expect(host.timerCount()).toBe(0);
			expect(host.messages).toHaveLength(1);
			expect(host.messages[0]?.options).toEqual({ deliverAs: "nextTurn" });
			expect(host.messages[0]?.message).toMatchObject({ customType: "wt-tool", details: { kind: "cancelled", request } });
			expect(host.notices).toHaveLength(1);
			expect(cfgTodoReminders.get(host.settings)).toBe(true);
			host.tick();
			expect(host.world.worktreeCalls).toEqual([]);
			expect(host.world.moves).toEqual([]);
			expect(existsSync(linked)).toBe(true);

			await host.endTurn();
			expect(host.timerCount()).toBe(0);
			const next = request === "create" ? await host.call("wt") : await host.call("wt_remove");
			expect(next.details).not.toMatchObject({ kind: "blocked" });
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent.each([
		["an abort that was not the user's", [assistant("aborted", "the provider hung up")]],
		["an interrupt followed by a finished reply", [assistant("aborted", USER_INTERRUPT_LABEL), assistant("stop")]],
		["a turn that ended with an error", [assistant("error", USER_INTERRUPT_LABEL)]],
	])(
		"%s does not cancel it",
		async (_name, messages) => {
			const repo = makeRepo();
			const host = await startHost(repo, repo.mainDir);
			await host.call("wt");
			await host.endTurn({ messages });
			expect(host.timerCount()).toBe(1);
			expect(host.messages).toEqual([]);
			host.tick();
			expect(host.world.worktreeCalls).toEqual([undefined]);
			await host.nextMessage();
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent.each([
		["session_switch", "queued"],
		["session_switch", "armed"],
		["session_shutdown", "queued"],
		["session_shutdown", "armed"],
	])(
		"%s drops a %s request and leaves the session free to queue again",
		async (event, phase) => {
			const repo = makeRepo();
			const host = await startHost(repo, repo.mainDir);
			await host.call("wt");
			if (phase === "armed") await host.endTurn();
			expect(cfgTodoReminders.get(host.settings)).toBe(false);

			await host.emit(event, { type: event });
			expect(host.timerCount()).toBe(0);
			expect(cfgTodoReminders.get(host.settings)).toBe(true);
			host.tick();
			await host.endTurn();
			host.tick();
			expect(host.world.worktreeCalls).toEqual([]);
			expect(host.messages).toEqual([]);
			expect((await host.call("wt")).details).toEqual({ kind: "queued-create", branch: null });
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"a session id that changed after queueing means the request never runs and nothing is reported",
		async () => {
			const repo = makeRepo();
			const host = await startHost(repo, repo.mainDir);
			await host.call("wt");
			host.session.sessionId = "another-session";
			await host.endTurn();
			host.tick();
			expect(host.world.worktreeCalls).toEqual([]);
			expect(host.messages).toEqual([]);
			expect(cfgTodoReminders.get(host.settings)).toBe(true);
			expect((await host.call("wt")).details).toEqual({ kind: "queued-create", branch: null });
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent.each([
		["the TUI cannot be reached any more", "dropped", "not reachable"],
		["the TUI shows another session by then", "other-session", "different session"],
	] as const)(
		"when %s, the request is reported as not run and /wt is never called",
		async (_name, ui, reason) => {
			const repo = makeRepo();
			const host = await startHost(repo, repo.mainDir);
			await host.call("wt");
			host.world.ui = ui;
			const sent = await host.runQueued();
			expect(sent.options).toEqual({ triggerTurn: true });
			expect(sent.message.details).toMatchObject({ kind: "not-run", request: "create", reason: expect.stringContaining(reason) });
			expect(sent.message.content).toStartWith("The queued /wt did not run: ");
			expect(host.world.worktreeCalls).toEqual([]);
			expect(cfgTodoReminders.get(host.settings)).toBe(true);
		},
		TEST_TIMEOUT_MS,
	);
});

describe("session_start and session_switch activate the tools", () => {
	test.concurrent.each(["session_start", "session_switch"])(
		"%s adds wt and wt_remove to the active tools of an eligible session",
		async (event) => {
			const repo = makeWorkspace();
			const host = await startHost(repo, repo.mainDir, { active: ["read", "bash"] });
			await host.emit(event, { type: event });
			expect(host.activations).toHaveLength(1);
			expect([...(host.activations[0] ?? [])].sort()).toEqual(["bash", "read", "wt", "wt_remove"]);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"nothing changes when both tools are active or the session is not an eligible main TUI session",
		async () => {
			const repo = makeWorkspace();
			const active = await startHost(repo, repo.mainDir, { active: ["read", "wt", "wt_remove"] });
			await active.emit("session_start", { type: "session_start" });
			expect(active.activations).toEqual([]);

			const print = await startHost(repo, repo.mainDir, { active: ["read"] });
			print.world.mode = "print";
			await print.emit("session_start", { type: "session_start" });
			const sub = await startHost(repo, repo.mainDir, { active: ["read"] });
			sub.world.agentKind = "sub";
			await sub.emit("session_start", { type: "session_start" });
			expect([print.activations, sub.activations]).toEqual([[], []]);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"a host that refuses the tool change is logged and does not break the hook",
		async () => {
			const repo = makeWorkspace();
			const host = await startHost(repo, repo.mainDir, { active: ["read"], failActivation: true });
			await host.emit("session_start", { type: "session_start" });
			expect(host.logged).toContainEqual({
				level: "warn",
				message: "wt: session_start hook failed",
				details: { error: "the host refused the tool change" },
			});
		},
		TEST_TIMEOUT_MS,
	);
});

describe("wt_remove check", () => {
	test.concurrent(
		"lists staged, unstaged, untracked and ignored entries by category and counts what removal would delete",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			writeFileSync(join(linked, "staged.txt"), "s\n");
			git(linked, "add", "staged.txt");
			writeFileSync(join(linked, "other.txt"), "edited\n");
			writeFileSync(join(linked, "tracked.txt"), "staged edit\n");
			git(linked, "add", "tracked.txt");
			writeFileSync(join(linked, "tracked.txt"), "staged edit, then more\n");
			git(linked, "mv", "move-me.txt", "moved.txt");
			writeFileSync(join(linked, "notes.txt"), "n\n");
			writeFileSync(join(linked, "debug.log"), "d\n");
			const host = await startHost(repo, linked);

			const result = await host.call("wt_remove");
			const check = checkOf(result);
			expect(result.details?.kind).toBe("check");
			expect(check).toMatchObject({ worktree: linked, branch: "feat", mainDir: repo.mainDir, verdict: "unsafe", lost: 7 });
			expect([...check.staged.shown].sort()).toEqual(["A staged.txt", "M tracked.txt", "R move-me.txt -> moved.txt"]);
			expect([...check.unstaged.shown].sort()).toEqual(["M other.txt", "M tracked.txt"]);
			expect(check.untracked.shown).toEqual(["notes.txt"]);
			expect(check.ignored.shown).toEqual(["debug.log"]);
			expect([check.staged.total, check.unstaged.total, check.untracked.total, check.ignored.total]).toEqual([3, 2, 1, 1]);
			const text = textOf(result);
			expect(text).toContain("Verdict: UNSAFE: removal permanently deletes the 7 entries listed below.");
			expect(text).toContain("Staged changes (deleted) (3):");
			expect(text).toContain("Ignored files and directories (deleted) (1):\n  debug.log");
			expect(text).toContain(`confirm: ${check.confirm}`);
			expect(existsSync(join(linked, "notes.txt"))).toBe(true);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"shows at most 50 entries per category and says how many more there are",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			mkdirSync(join(linked, "many"));
			for (let i = 0; i < 51; i++) writeFileSync(join(linked, "many", `f${String(i).padStart(2, "0")}.txt`), "x\n");
			const host = await startHost(repo, linked);
			const result = await host.call("wt_remove");
			const check = checkOf(result);
			expect(check.untracked.total).toBe(51);
			expect(check.untracked.shown).toHaveLength(50);
			expect(check.lost).toBe(51);
			const text = textOf(result);
			expect(text).toContain("Untracked files (deleted) (51):");
			expect(text).toContain("  … and 1 more");
			expect(text.split("\n").filter((line) => line.startsWith("  many/"))).toHaveLength(50);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"lists the branch's commits that the main checkout's HEAD does not reach, and not the other way round",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			commitIn(linked, "feat.txt", "feat work");
			commitIn(repo.mainDir, "main.txt", "main work");
			const host = await startHost(repo, linked);
			const result = await host.call("wt_remove");
			const check = checkOf(result);
			expect(check.verdict).toBe("safe");
			expect(check.unmerged.total).toBe(1);
			expect(check.unmerged.shown[0]).toEndWith(" feat work");
			const text = textOf(result);
			expect(text).toContain("(kept on the branch) (1):");
			expect(text).not.toContain("main work");
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent.each([
		["the main checkout", (repo: Repo) => repo.mainDir, (repo: Repo) => `${repo.mainDir} is the main checkout, not a linked worktree.`],
		["a directory outside any repository", (repo: Repo) => repo.root, (repo: Repo) => `${repo.root} is not inside a git repository.`],
	])(
		"%s has nothing to remove",
		async (_name, cwdOf, reasonOf) => {
			const repo = makeRepo();
			const host = await startHost(repo, cwdOf(repo));
			const result = await host.call("wt_remove");
			expect(result.isError).toBe(true);
			expect(result.details).toEqual({ kind: "error", error: reasonOf(repo) });
			expect(textOf(result)).toBe(`wt_remove: ${reasonOf(repo)}`);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"a worktree on a detached HEAD cannot be removed, so no commit can be lost",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			git(linked, "checkout", "-q", "--detach");
			const host = await startHost(repo, linked);
			const result = await host.call("wt_remove");
			expect(result.isError).toBe(true);
			expect(result.details).toEqual({
				kind: "error",
				error: `${linked} has a detached HEAD; check out a branch first so no commit is lost.`,
			});
		},
		TEST_TIMEOUT_MS,
	);
});

describe("wt_remove confirm", () => {
	test.concurrent(
		"the value is stable for an unchanged worktree, and a padded copy of it queues the removal",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			const host = await startHost(repo, linked);
			const first = checkOf(await host.call("wt_remove"));
			const second = checkOf(await host.call("wt_remove"));
			expect(second.confirm).toBe(first.confirm);
			const queued = await host.call("wt_remove", { confirm: `\n ${first.confirm} ` });
			expect(queued.isError).toBeUndefined();
			expect(queued.details).toEqual({ kind: "queued-remove", worktree: linked, branch: "feat", mainDir: repo.mainDir });
			expect(textOf(queued)).toStartWith(`Removing \`${linked}\` (branch \`feat\` is kept):`);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"a value that does not match is refused with the current state and queues nothing",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			const host = await startHost(repo, linked);
			const current = checkOf(await host.call("wt_remove"));
			const refused = await host.call("wt_remove", { confirm: "not-the-value" });
			expect(refused.isError).toBe(true);
			expect(refused.details).toEqual({ kind: "confirm-mismatch", check: current });
			expect(textOf(refused)).toStartWith("wt_remove: confirm does not match the worktree's current state, so nothing was queued.");
			expect(textOf(refused)).toContain(`confirm: ${current.confirm}`);
			expect((await host.call("wt_remove")).details).toMatchObject({ kind: "check" });
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent.each([
		["a file is added", (linked: string) => writeFileSync(join(linked, "added.txt"), "new\n")],
		["a tracked file is edited", (linked: string) => writeFileSync(join(linked, "tracked.txt"), "edited to another size\n")],
		["a commit moves HEAD", (linked: string) => commitIn(linked, "feat.txt", "feat work")],
		["an ignored file appears", (linked: string) => writeFileSync(join(linked, "build.log"), "log\n")],
	])(
		"the value from before stops matching once %s",
		async (_name, change) => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			const host = await startHost(repo, linked);
			const before = checkOf(await host.call("wt_remove"));
			change(linked);
			const refused = await host.call("wt_remove", { confirm: before.confirm });
			expect(refused.isError).toBe(true);
			expect(refused.details).toMatchObject({ kind: "confirm-mismatch" });
			expect(checkOf(refused).confirm).not.toBe(before.confirm);
			const retry = await host.call("wt_remove", { confirm: checkOf(refused).confirm });
			expect(retry.details).toMatchObject({ kind: "queued-remove" });
		},
		TEST_TIMEOUT_MS,
	);
});

describe("a confirmed removal", () => {
	test.concurrent(
		"is stopped before the session moves when the worktree changed after it was queued",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			const host = await startHost(repo, linked);
			await queueRemoval(host);
			writeFileSync(join(linked, "late.txt"), "late\n");

			const sent = await host.runQueued();
			expect(sent.message.details).toMatchObject({
				kind: "removal-stopped",
				cwd: linked,
				worktree: linked,
				reason: expect.stringContaining("the worktree changed since the check"),
			});
			expect(host.world.moves).toEqual([]);
			expect(host.cwd()).toBe(linked);
			expect(existsSync(join(linked, "late.txt"))).toBe(true);
			expect(checkouts(repo.mainDir)).toHaveLength(2);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"parks idle subagents working in the worktree before the session moves, and only those",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			const nested = join(linked, "pkg", "deep");
			const sibling = `${linked}-next`;
			mkdirSync(nested, { recursive: true });
			mkdirSync(sibling);
			subagent(repo.root, "idle-inside", "idle", nested);
			subagent(repo.root, "idle-sibling", "idle", sibling);
			subagent(repo.root, "idle-main", "idle", repo.mainDir);
			const host = await startHost(repo, linked);
			let atMove: unknown;
			host.world.onMove = () => {
				atMove = {
					inside: statusOf("idle-inside"),
					sibling: statusOf("idle-sibling"),
					main: statusOf("idle-main"),
					worktreeExists: existsSync(linked),
				};
			};
			await queueRemoval(host);

			const sent = await host.runQueued();
			expect(sent.message.details).toMatchObject({ kind: "removed", worktree: linked });
			expect(atMove).toEqual({ inside: "parked", sibling: "idle", main: "idle", worktreeExists: true });
			expect([statusOf("idle-inside"), statusOf("idle-sibling"), statusOf("idle-main")]).toEqual(["parked", "idle", "idle"]);
			expect(host.logged).toContainEqual({
				level: "info",
				message: "wt_remove: parked idle subagents",
				details: { worktree: linked, parked: ["idle-inside"] },
			});
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"does not wait for a helper session whose directory only shares the worktree's name prefix",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			const sibling = `${linked}-next`;
			mkdirSync(sibling);
			helperSession("wt-tool-sibling-helper", sibling);
			const host = await startHost(repo, linked);
			await queueRemoval(host);

			const sent = await host.runQueued();
			expect(sent.message.details).toMatchObject({ kind: "removed", worktree: linked });
			expect(host.logged.map((entry) => entry.message)).not.toContain(WAITING);
			expect(existsSync(linked)).toBe(false);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"reports move-failed and removes nothing when /move leaves the session where it was",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			const host = await startHost(repo, linked);
			host.world.movesFollow = false;
			await queueRemoval(host);

			const sent = await host.runQueued();
			expect(sent.message.details).toEqual({ kind: "move-failed", mainDir: repo.mainDir, cwd: linked, worktree: linked, output: [] });
			expect(host.world.moves).toEqual([repo.mainDir]);
			expect(existsSync(linked)).toBe(true);
			expect(checkouts(repo.mainDir)).toHaveLength(2);
			expect(branches(repo.mainDir)).toEqual(["feat", "main"]);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"removes the worktree directory and registration, moves the session home and keeps the branch with its commits",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			commitIn(linked, "feat.txt", "feat work");
			const host = await startHost(repo, linked);
			await queueRemoval(host);
			expect(existsSync(linked)).toBe(true);

			const sent = await host.runQueued();
			expect(sent.options).toEqual({ triggerTurn: true });
			expect(sent.message.details).toEqual({
				kind: "removed",
				mainDir: repo.mainDir,
				worktree: linked,
				branch: "feat",
				branchState: "kept",
				unmerged: 1,
			});
			expect(sent.message.content).toContain("Branch `feat` is kept. It has 1 commit(s) not reachable from the main checkout's HEAD.");
			expect(host.cwd()).toBe(repo.mainDir);
			expect(existsSync(linked)).toBe(false);
			expect(checkouts(repo.mainDir)).toEqual([{ path: repo.mainDir, branch: "main" }]);
			expect(branches(repo.mainDir)).toEqual(["feat", "main"]);
			expect(git(repo.mainDir, "log", "--format=%s", "feat")).toContain("feat work");
			expect(cfgTodoReminders.get(host.settings)).toBe(true);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"removes a locked worktree's directory and its git registration",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			git(repo.mainDir, "worktree", "lock", "--reason", "held by another tool", linked);
			const host = await startHost(repo, linked);
			await queueRemoval(host);

			const sent = await host.runQueued();
			expect(sent.message.details).toMatchObject({ kind: "removed", mainDir: repo.mainDir, worktree: linked, branch: "feat" });
			expect(existsSync(linked)).toBe(false);
			expect(checkouts(repo.mainDir)).toEqual([{ path: repo.mainDir, branch: "main" }]);
			expect(branches(repo.mainDir)).toEqual(["feat", "main"]);
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent(
		"deletes the entries the check listed along with the worktree, and says all commits are reachable when none are unmerged",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			mkdirSync(join(linked, "scratch"));
			writeFileSync(join(linked, "scratch", "draft.txt"), "draft\n");
			writeFileSync(join(linked, "debug.log"), "d\n");
			writeFileSync(join(linked, "tracked.txt"), "edited\n");
			const host = await startHost(repo, linked);
			const check = await queueRemoval(host);
			expect(check.verdict).toBe("unsafe");

			const sent = await host.runQueued();
			expect(sent.message.details).toEqual({
				kind: "removed",
				mainDir: repo.mainDir,
				worktree: linked,
				branch: "feat",
				branchState: "kept",
				unmerged: 0,
			});
			expect(sent.message.content).toContain("All its commits are reachable from the main checkout's HEAD.");
			expect(existsSync(linked)).toBe(false);
			expect(git(repo.mainDir, "status", "--porcelain")).toBe("");
		},
		TEST_TIMEOUT_MS,
	);

	test.concurrent.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reports removal-failed when the directory cannot be deleted, after the session already moved home",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			const locked = join(linked, "locked");
			mkdirSync(locked);
			writeFileSync(join(locked, "file.txt"), "x\n");
			chmodSync(locked, 0o555);
			cleanups.push(() => chmodSync(locked, 0o755));
			const host = await startHost(repo, linked);
			await queueRemoval(host);

			const sent = await host.runQueued();
			expect(sent.message.details).toMatchObject({ kind: "removal-failed", mainDir: repo.mainDir, worktree: linked, exists: true });
			expect(outcomeFields(sent).error).toEqual(expect.stringContaining("Permission denied"));
			expect(sent.message.content).toContain(`still exists.`);
			expect(host.cwd()).toBe(repo.mainDir);
			expect(existsSync(join(locked, "file.txt"))).toBe(true);
			expect(checkouts(repo.mainDir)).toHaveLength(2);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		"is stopped before the session moves when a subagent started running after it was queued",
		async () => {
			const repo = makeRepo();
			const linked = addCheckout(repo, "feat");
			const host = await startHost(repo, linked);
			await queueRemoval(host);
			subagent(repo.root, "late-runner", "running", repo.mainDir);
			try {
				const sent = await host.runQueued();
				expect(sent.message.details).toMatchObject({ kind: "removal-stopped", cwd: linked, worktree: linked });
				expect(outcomeFields(sent).reason).toBe("it is in use:\nsubagent late-runner is running");
				expect(host.world.moves).toEqual([]);
				expect(existsSync(linked)).toBe(true);
			} finally {
				await AgentLifecycleManager.global().release("late-runner");
			}
		},
		TEST_TIMEOUT_MS,
	);
});
