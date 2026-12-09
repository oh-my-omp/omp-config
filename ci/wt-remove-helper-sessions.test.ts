import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ExecResult, ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { WtCard } from "../agent/extensions/wt-tool/card.ts";
import wtTool from "../agent/extensions/wt-tool/index.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Sent = { readonly customType: string; readonly content: string; readonly details: unknown };

const WAITING = "wt_remove: waiting for in-memory sessions working in the worktree";

let root: string;
let mainDir: string;
let worktree: string;
let registered: string[];

function git(cwd: string, ...args: string[]): string {
	const run = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
	return run.stdout.toString();
}

beforeEach(() => {
	root = realpathSync(mkdtempSync("/tmp/omp-wt-remove-helpers-"));
	mainDir = join(root, "main");
	worktree = join(root, "wt");
	Bun.spawnSync(["mkdir", "-p", mainDir]);
	git(mainDir, "init", "-q", "-b", "main");
	git(mainDir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
	git(mainDir, "worktree", "add", "-q", "-b", "feature", worktree);
	registered = [];
});

afterEach(() => {
	for (const id of registered) AgentRegistry.global().unregister(id);
	rmSync(root, { recursive: true, force: true });
});

function helperSession(id: string, cwd: string | null): void {
	// SAFETY: wt-tool reads only sessionManager.getCwd of a registered session.
	const session = cwd === null ? null : ({ sessionManager: { getCwd: () => cwd } } as unknown as AgentSessionHandle);
	AgentRegistry.global().register({ id, displayName: id, kind: "sub", session, sessionFile: null, status: "running" });
	registered.push(id);
}

function host() {
	const handlers = new Map<string, Handler[]>();
	const tools = new Map<string, ToolDefinition>();
	const logged: string[] = [];
	const sent: Sent[] = [];
	const { promise: outcome, resolve } = Promise.withResolvers<Sent>();
	const { promise: waiting, resolve: startWaiting } = Promise.withResolvers<unknown>();
	const sessionManager = {
		cwd: worktree,
		sessionId: "main-session",
		getCwd() {
			return this.cwd;
		},
		getSessionId() {
			return this.sessionId;
		},
		getSessionFile: () => undefined,
	};
	const mode = Object.create(InteractiveMode.prototype);
	Object.defineProperties(mode, {
		sessionManager: { value: sessionManager },
		collabGuest: { value: false },
		composer: { value: { addToHistory: () => {} } },
		showError: { value: () => {}, writable: true, configurable: true },
		showWarning: { value: () => {}, writable: true, configurable: true },
		showStatus: { value: () => {}, writable: true, configurable: true },
		present: { value: () => {}, writable: true, configurable: true },
		handleMoveCommand: {
			value: async (target: string) => {
				sessionManager.cwd = target;
			},
		},
	});
	const log = (message: string, details?: unknown): void => {
		logged.push(message);
		if (message === WAITING) startWaiting(details);
	};
	// SAFETY: wt-tool registers through on, registerTool and registerMessageRenderer, runs git through exec, and reports through sendMessage and logger.
	const pi = {
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
		registerMessageRenderer: () => {},
		exec: async (command: string, args: string[], options?: { cwd?: string }): Promise<ExecResult> => {
			const run = Bun.spawnSync([command, ...args], { cwd: options?.cwd, stdout: "pipe", stderr: "pipe" });
			return { stdout: run.stdout.toString(), stderr: run.stderr.toString(), code: run.exitCode ?? 1, killed: false };
		},
		sendMessage: (message: Sent) => {
			sent.push(message);
			resolve(message);
		},
		logger: { info: log, warn: log },
	} as unknown as ExtensionAPI;
	// SAFETY: wt_remove reads only these members of the main TUI session's context.
	const ctx = {
		mode: "tui",
		agent: { kind: "main", id: "main", name: "main", depth: 0 },
		sessionManager,
		ui: {
			getToolsExpanded: () => false,
			setToolsExpanded: (expanded: boolean) => InteractiveMode.prototype.setToolsExpanded.call(mode, expanded),
			notify: () => {},
		},
		getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
		isIdle: () => true,
		hasPendingMessages: () => false,
		setInterval: (callback: () => void) => queueMicrotask(callback),
		clearTimer: () => {},
	} as unknown as ExtensionContext;
	wtTool(pi);
	const removeTool = tools.get("wt_remove");
	if (removeTool === undefined) throw new Error("wt_remove was not registered");
	const call = async (params: { confirm?: string }): Promise<AgentToolResult<WtCard>> =>
		(await removeTool.execute("call", params, undefined, undefined, ctx)) as AgentToolResult<WtCard>;
	const queueRemoval = async (): Promise<void> => {
		const check = await call({});
		if (check.details?.kind !== "check") throw new Error(`expected a check result, got ${check.details?.kind}`);
		const queued = await call({ confirm: check.details.check.confirm });
		if (queued.isError) throw new Error("the confirmed removal was not queued");
		for (const handler of handlers.get("agent_end") ?? []) await handler({ type: "agent_end", messages: [] }, ctx);
	};
	const emit = async (eventName: string): Promise<void> => {
		for (const handler of handlers.get(eventName) ?? []) await handler({ type: eventName }, ctx);
	};
	return { queueRemoval, outcome, waiting, logged, sent, sessionManager, emit };
}

describe("wt_remove and in-memory helper sessions", () => {
	test("removal waits after the move until an in-memory session working in the worktree ends", async () => {
		helperSession("watchdog-intent", worktree);
		const wt = host();
		await wt.queueRemoval();

		const first = await Promise.race([wt.waiting.then(() => "waiting"), wt.outcome.then(() => "outcome")]);
		expect(first).toBe("waiting");
		expect(await wt.waiting).toEqual({ worktree, sessions: ["watchdog-intent"] });
		expect(wt.sessionManager.getCwd()).toBe(mainDir);
		expect(existsSync(worktree)).toBe(true);

		AgentRegistry.global().unregister("watchdog-intent");
		const outcome = await wt.outcome;
		expect(outcome.details).toMatchObject({ kind: "removed", worktree, mainDir });
		expect(existsSync(worktree)).toBe(false);
	});

	test("an in-memory session that is still being constructed is waited for too", async () => {
		helperSession("watchdog-starting", null);
		const wt = host();
		await wt.queueRemoval();

		expect(await Promise.race([wt.waiting, wt.outcome.then(() => "outcome")])).toEqual({ worktree, sessions: ["watchdog-starting"] });
		expect(existsSync(worktree)).toBe(true);

		AgentRegistry.global().unregister("watchdog-starting");
		expect((await wt.outcome).details).toMatchObject({ kind: "removed" });
		expect(existsSync(worktree)).toBe(false);
	});

	test("without in-memory sessions in the worktree the session moves and the worktree is removed at once", async () => {
		helperSession("watchdog-elsewhere", mainDir);
		const wt = host();
		await wt.queueRemoval();

		const outcome = await wt.outcome;
		expect(outcome.details).toMatchObject({ kind: "removed", worktree, mainDir });
		expect(existsSync(worktree)).toBe(false);
		expect(wt.sessionManager.getCwd()).toBe(mainDir);
		expect(wt.logged).not.toContain(WAITING);
	});

	test("session_switch while waiting aborts removal without deleting the worktree or reporting to the new session", async () => {
		helperSession("watchdog-switch", worktree);
		const wt = host();
		await wt.queueRemoval();
		await wt.waiting;

		wt.sessionManager.sessionId = "switched-session";
		await wt.emit("session_switch");
		AgentRegistry.global().unregister("watchdog-switch");
		await Bun.sleep(250);

		expect(existsSync(worktree)).toBe(true);
		expect(wt.sent).toEqual([]);
	});

	test("session_shutdown while waiting aborts removal without deleting the worktree or reporting", async () => {
		helperSession("watchdog-shutdown", worktree);
		const wt = host();
		await wt.queueRemoval();
		await wt.waiting;

		await wt.emit("session_shutdown");
		AgentRegistry.global().unregister("watchdog-shutdown");
		await Bun.sleep(250);

		expect(existsSync(worktree)).toBe(true);
		expect(wt.sent).toEqual([]);
	});

	test("a file created by a helper session during the wait stops removal at the post-wait recheck", async () => {
		helperSession("watchdog-writes", worktree);
		const wt = host();
		await wt.queueRemoval();
		await wt.waiting;

		writeFileSync(join(worktree, "helper-note.txt"), "kept\n");
		AgentRegistry.global().unregister("watchdog-writes");

		const outcome = await wt.outcome;
		expect(outcome.details).toMatchObject({ kind: "not-removed", worktree, mainDir });
		expect(existsSync(worktree)).toBe(true);
	});
});
