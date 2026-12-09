import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ExecResult, ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { WtCard } from "../agent/extensions/wt-tool/card.ts";
import wtTool from "../agent/extensions/wt-tool/index.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Sent = { readonly customType: string; readonly content: string; readonly details: unknown };
type Logged = { readonly message: string; readonly details: unknown };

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
	root = realpathSync(mkdtempSync("/tmp/omp-wt-remove-idle-"));
	mainDir = join(root, "main");
	worktree = join(root, "wt");
	Bun.spawnSync(["mkdir", "-p", mainDir]);
	git(mainDir, "init", "-q", "-b", "main");
	git(mainDir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
	git(mainDir, "worktree", "add", "-q", "-b", "feature", worktree);
	registered = [];
});

afterEach(async () => {
	for (const id of registered) await AgentLifecycleManager.global().release(id);
	rmSync(root, { recursive: true, force: true });
});

function subagent(id: string, status: "idle" | "running", cwd: string): void {
	// SAFETY: wt-tool reads sessionManager.getCwd; parking reads getUsageStatistics and calls dispose.
	const session = {
		sessionManager: { getCwd: () => cwd, getUsageStatistics: () => ({ cost: 0, subagentCost: 0, aiuNano: 0, aiuUnknownCalls: 0 }) },
		dispose: async () => {},
	} as unknown as AgentSessionHandle;
	AgentRegistry.global().register({ id, displayName: id, kind: "sub", session, sessionFile: join(root, `${id}.jsonl`), status });
	if (status === "idle") AgentLifecycleManager.global().adopt(id, { idleTtlMs: 0 });
	registered.push(id);
}

function host(jobs: readonly { id: string; label: string }[] = []) {
	const handlers = new Map<string, Handler[]>();
	const tools = new Map<string, ToolDefinition>();
	const logged: Logged[] = [];
	const { promise: outcome, resolve } = Promise.withResolvers<Sent>();
	const sessionManager = {
		cwd: worktree,
		getCwd() {
			return this.cwd;
		},
		getSessionId: () => "main-session",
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
	// SAFETY: wt-tool registers through on, registerTool and registerMessageRenderer, runs git through exec, and reports through sendMessage and logger.
	const pi = {
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
		registerMessageRenderer: () => {},
		exec: async (command: string, args: string[], options?: { cwd?: string }): Promise<ExecResult> => {
			const run = Bun.spawnSync([command, ...args], { cwd: options?.cwd, stdout: "pipe", stderr: "pipe" });
			return { stdout: run.stdout.toString(), stderr: run.stderr.toString(), code: run.exitCode ?? 1, killed: false };
		},
		sendMessage: (message: Sent) => resolve(message),
		logger: {
			info: (message: string, details?: unknown) => logged.push({ message, details }),
			warn: (message: string, details?: unknown) => logged.push({ message, details }),
		},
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
		getAsyncJobSnapshot: () => ({ running: jobs, recent: [] }),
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
	const endTurn = async (): Promise<void> => {
		for (const handler of handlers.get("agent_end") ?? []) await handler({ type: "agent_end", messages: [] }, ctx);
	};
	return { call, endTurn, outcome, logged, sessionManager };
}

const textOf = (result: AgentToolResult<WtCard>): string =>
	result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

function confirmOf(result: AgentToolResult<WtCard>): string {
	const details = result.details;
	if (details?.kind !== "check") throw new Error(`expected a check result, got ${details?.kind}`);
	return details.check.confirm;
}

describe("wt_remove with subagents", () => {
	test("an idle subagent in the worktree does not block, and the confirmed removal parks it before removing the worktree", async () => {
		subagent("PR5Recheck", "idle", worktree);
		const wt = host();
		const check = await wt.call({});
		const checkText = textOf(check);
		expect(checkText).toContain("Verdict: SAFE: no file in the worktree would be lost.");
		expect(checkText).toContain("Blockers: none");
		expect(checkText).toContain(`To remove, call wt_remove again with confirm="${confirmOf(check)}".`);

		const queued = await wt.call({ confirm: confirmOf(check) });
		expect(queued.isError).toBeUndefined();
		expect(textOf(queued)).toStartWith(`Queued removal of \`${worktree}\``);

		await wt.endTurn();
		const outcome = await wt.outcome;
		expect(outcome.details).toMatchObject({ kind: "removed", worktree, mainDir });
		expect(existsSync(worktree)).toBe(false);
		expect(wt.sessionManager.getCwd()).toBe(mainDir);
		expect(AgentRegistry.global().get("PR5Recheck")?.status).toBe("parked");
		expect(wt.logged).toContainEqual({ message: "wt_remove: parked idle subagents", details: { worktree, parked: ["PR5Recheck"] } });
	});

	test("a running subagent blocks: the check gives no confirm instruction and a confirmed call is refused", async () => {
		subagent("ReviewPr670Incr", "running", worktree);
		const wt = host();
		const check = await wt.call({});
		const checkText = textOf(check);
		expect(checkText).toContain("Verdict: BLOCKED: removal would be refused until the blockers below are gone.");
		expect(checkText).toContain("subagent ReviewPr670Incr is running");
		expect(checkText).not.toContain("To remove, call wt_remove again");
		expect(checkText).not.toContain("confirm:");
		expect(checkText).toEndWith(
			"Nothing can be removed while the blockers above remain; call wt_remove without confirm again once they are gone.",
		);

		const refused = await wt.call({ confirm: confirmOf(check) });
		expect(refused.isError).toBe(true);
		expect(textOf(refused)).toBe("wt_remove: the worktree is in use; nothing was queued.\nsubagent ReviewPr670Incr is running");
		expect(existsSync(worktree)).toBe(true);
	});

	test("a running background job blocks the same way", async () => {
		const wt = host([{ id: "bun-test", label: "bun test" }]);
		const checkText = textOf(await wt.call({}));
		expect(checkText).toContain("Verdict: BLOCKED");
		expect(checkText).toContain("background job bun-test still running: bun test");
		expect(checkText).not.toContain("To remove, call wt_remove again");
	});

	test("an untracked file without blockers is UNSAFE and offers the confirm value", async () => {
		writeFileSync(join(worktree, "notes.txt"), "draft\n");
		const wt = host();
		const check = await wt.call({});
		const checkText = textOf(check);
		expect(checkText).toContain("Verdict: UNSAFE: removal permanently deletes the 1 entry listed below.");
		expect(checkText).toContain(`confirm: ${confirmOf(check)}`);
		expect(checkText).toContain(`To remove, call wt_remove again with confirm="${confirmOf(check)}".`);
		const queued = await wt.call({ confirm: confirmOf(check) });
		expect(textOf(queued)).toStartWith("Queued removal of");
	});
});
