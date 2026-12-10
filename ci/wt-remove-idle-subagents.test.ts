import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionRuntime as RuntimeActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import type { WtCard } from "../agent/extensions/wt-tool/card.ts";
import wtTool from "../agent/extensions/wt-tool/index.ts";
import { inertTimer, loggerOf, MAIN_AGENT, sessionHandle, sessionManagerOf, uiContext } from "./host-fixtures.ts";
import { execIn, git, jobSnapshot, sessionModesOf } from "./wt-test-host.ts";

type Sent = Exclude<Parameters<ExtensionAPI["sendMessage"]>[0], string>;
type Logged = { readonly message: string; readonly details: unknown };
type Scene = { readonly root: string; readonly mainDir: string; readonly worktree: string; readonly registered: string[] };

const TEST_TIMEOUT_MS = 30_000;

function createScene(): Scene {
	const root = realpathSync(mkdtempSync("/tmp/omp-wt-remove-idle-"));
	const mainDir = join(root, "main");
	const worktree = join(root, "wt");
	Bun.spawnSync(["mkdir", "-p", mainDir]);
	git(mainDir, "init", "-q", "-b", "main");
	git(mainDir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
	git(mainDir, "worktree", "add", "-q", "-b", "feature", worktree);
	return { root, mainDir, worktree, registered: [] };
}

async function disposeScene(scene: Scene): Promise<void> {
	for (const id of scene.registered) await AgentLifecycleManager.global().release(id);
	rmSync(scene.root, { recursive: true, force: true });
}

function scenario(name: string, body: (scene: Scene) => Promise<void>, concurrency: "concurrent" | "exclusive"): void {
	const run = async (): Promise<void> => {
		const scene = createScene();
		try {
			await body(scene);
		} finally {
			await disposeScene(scene);
		}
	};
	if (concurrency === "concurrent") test.concurrent(name, run, TEST_TIMEOUT_MS);
	else test(name, run, TEST_TIMEOUT_MS);
}

function subagent(scene: Scene, id: string, status: "idle" | "running", cwd: string): void {
	const session = sessionHandle({ sessionManager: sessionManagerOf(cwd), dispose: async () => {} });
	AgentRegistry.global().register({ id, displayName: id, kind: "sub", session, sessionFile: join(scene.root, `${id}.jsonl`), status });
	if (status === "idle") AgentLifecycleManager.global().adopt(id, { idleTtlMs: 0 });
	scene.registered.push(id);
}

async function host(scene: Scene, jobs: readonly { id: string; label: string }[] = []) {
	const logged: Logged[] = [];
	const { promise: outcome, resolve } = Promise.withResolvers<Sent>();
	const session = { cwd: scene.worktree };
	const sessionManager = sessionManagerOf(scene.worktree, {
		getCwd: () => session.cwd,
		getSessionId: () => "main-session",
		getSessionFile: () => undefined,
	});
	const mode: InteractiveMode = Object.create(InteractiveMode.prototype);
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
				session.cwd = target;
			},
		},
	});
	const runtime: RuntimeActions = new ExtensionRuntime();
	runtime.sendMessage = (message) => {
		if (typeof message === "string") throw new Error("expected a structured worktree outcome");
		resolve(message);
	};
	const log = (message: string, details?: Record<string, unknown>): void => {
		logged.push({ message, details });
	};
	const extension = await loadExtensionFromFactory(
		(api) => {
			api.exec = (command, args, options) => execIn(command, args, options?.cwd);
			api.logger = loggerOf({ info: log, warn: log });
			wtTool(api);
		},
		scene.worktree,
		new EventBus(),
		runtime,
		"wt-tool",
	);
	const ctx = stubExtensionContext({
		mode: "tui",
		agent: MAIN_AGENT,
		sessionManager,
		sessionModes: sessionModesOf(() => false),
		ui: uiContext({
			getToolsExpanded: () => false,
			setToolsExpanded: (expanded) => InteractiveMode.prototype.setToolsExpanded.call(mode, expanded),
			notify: () => {},
		}),
		getAsyncJobSnapshot: () => jobSnapshot(jobs),
		isIdle: () => true,
		hasPendingMessages: () => false,
		setInterval: (callback) => {
			queueMicrotask(callback);
			return inertTimer();
		},
		clearTimer: () => {},
	});
	const removeTool = extension.tools.get("wt_remove")?.definition;
	if (removeTool === undefined) throw new Error("wt_remove was not registered");
	const call = async (params: { confirm?: string }): Promise<AgentToolResult<WtCard>> =>
		(await removeTool.execute("call", params, undefined, undefined, ctx)) as AgentToolResult<WtCard>;
	const endTurn = async (): Promise<void> => {
		for (const handler of extension.handlers.get("agent_end") ?? []) await handler({ type: "agent_end", messages: [] }, ctx);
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
	scenario(
		"an idle subagent in the worktree does not block, and the confirmed removal parks it before removing the worktree",
		async (scene) => {
			const { worktree, mainDir } = scene;
			subagent(scene, "PR5Recheck", "idle", worktree);
			const wt = await host(scene);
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
		},
		"concurrent",
	);

	scenario(
		"a running background job blocks the same way",
		async (scene) => {
			const wt = await host(scene, [{ id: "bun-test", label: "bun test" }]);
			const checkText = textOf(await wt.call({}));
			expect(checkText).toContain("Verdict: BLOCKED");
			expect(checkText).toContain("background job bun-test still running: bun test");
			expect(checkText).not.toContain("To remove, call wt_remove again");
		},
		"concurrent",
	);

	scenario(
		"an untracked file without blockers is UNSAFE and offers the confirm value",
		async (scene) => {
			writeFileSync(join(scene.worktree, "notes.txt"), "draft\n");
			const wt = await host(scene);
			const check = await wt.call({});
			const checkText = textOf(check);
			expect(checkText).toContain("Verdict: UNSAFE: removal permanently deletes the 1 entry listed below.");
			expect(checkText).toContain(`confirm: ${confirmOf(check)}`);
			expect(checkText).toContain(`To remove, call wt_remove again with confirm="${confirmOf(check)}".`);
			const queued = await wt.call({ confirm: confirmOf(check) });
			expect(textOf(queued)).toStartWith("Queued removal of");
		},
		"concurrent",
	);

	scenario(
		"a running subagent blocks: the check gives no confirm instruction and a confirmed call is refused",
		async (scene) => {
			subagent(scene, "ReviewPr670Incr", "running", scene.worktree);
			const wt = await host(scene);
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
			expect(existsSync(scene.worktree)).toBe(true);
		},
		"exclusive",
	);
});
