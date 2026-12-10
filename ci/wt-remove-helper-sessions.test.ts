import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionRuntime as RuntimeActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import type { WtCard } from "../agent/extensions/wt-tool/card.ts";
import wtTool from "../agent/extensions/wt-tool/index.ts";
import { inertTimer, loggerOf, MAIN_AGENT, sessionHandle, sessionManagerOf, uiContext } from "./host-fixtures.ts";
import { execIn, git, jobSnapshot, sessionModesOf } from "./wt-test-host.ts";

type Sent = Exclude<Parameters<ExtensionAPI["sendMessage"]>[0], string>;
type Scene = { readonly root: string; readonly mainDir: string; readonly worktree: string; readonly registered: string[] };

const WAITING = "wt_remove: waiting for in-memory sessions working in the worktree";
const TEST_TIMEOUT_MS = 30_000;

function createScene(): Scene {
	const root = realpathSync(mkdtempSync("/tmp/omp-wt-remove-helpers-"));
	const mainDir = join(root, "main");
	const worktree = join(root, "wt");
	Bun.spawnSync(["mkdir", "-p", mainDir]);
	git(mainDir, "init", "-q", "-b", "main");
	git(mainDir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
	git(mainDir, "worktree", "add", "-q", "-b", "feature", worktree);
	return { root, mainDir, worktree, registered: [] };
}

function disposeScene(scene: Scene): void {
	for (const id of scene.registered) AgentRegistry.global().unregister(id);
	rmSync(scene.root, { recursive: true, force: true });
}

function scenario(name: string, body: (scene: Scene) => Promise<void>, concurrency: "concurrent" | "exclusive"): void {
	const run = async (): Promise<void> => {
		const scene = createScene();
		try {
			await body(scene);
		} finally {
			disposeScene(scene);
		}
	};
	if (concurrency === "concurrent") test.concurrent(name, run, TEST_TIMEOUT_MS);
	else test(name, run, TEST_TIMEOUT_MS);
}

function helperSession(scene: Scene, id: string, cwd: string | null): void {
	const session = cwd === null ? null : sessionHandle({ sessionManager: sessionManagerOf(cwd) });
	AgentRegistry.global().register({ id, displayName: id, kind: "sub", session, sessionFile: null, status: "running" });
	scene.registered.push(id);
}

async function host(scene: Scene) {
	const logged: string[] = [];
	const sent: Sent[] = [];
	const { promise: outcome, resolve } = Promise.withResolvers<Sent>();
	const { promise: waiting, resolve: startWaiting } = Promise.withResolvers<unknown>();
	const session = { cwd: scene.worktree, sessionId: "main-session" };
	const sessionManager = sessionManagerOf(scene.worktree, {
		getCwd: () => session.cwd,
		getSessionId: () => session.sessionId,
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
	const log = (message: string, details?: Record<string, unknown>): void => {
		logged.push(message);
		if (message === WAITING) startWaiting(details);
	};
	const runtime: RuntimeActions = new ExtensionRuntime();
	runtime.sendMessage = (message) => {
		if (typeof message === "string") throw new Error("expected a structured worktree outcome");
		sent.push(message);
		resolve(message);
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
		getAsyncJobSnapshot: () => jobSnapshot([]),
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
	const emit = async (event: string, payload: object): Promise<void> => {
		for (const handler of extension.handlers.get(event) ?? []) await handler(payload, ctx);
	};
	const queueRemoval = async (): Promise<void> => {
		const check = await call({});
		if (check.details?.kind !== "check") throw new Error(`expected a check result, got ${check.details?.kind}`);
		const queued = await call({ confirm: check.details.check.confirm });
		if (queued.isError) throw new Error("the confirmed removal was not queued");
		await emit("agent_end", { type: "agent_end", messages: [] });
	};
	return { queueRemoval, outcome, waiting, logged, sent, session, sessionManager, emit: (event: string) => emit(event, { type: event }) };
}

describe("wt_remove and in-memory helper sessions", () => {
	scenario(
		"removal waits after the move until an in-memory session working in the worktree ends",
		async (scene) => {
			const { worktree, mainDir } = scene;
			helperSession(scene, "watchdog-intent", worktree);
			const wt = await host(scene);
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
		},
		"concurrent",
	);

	scenario(
		"without in-memory sessions in the worktree the session moves and the worktree is removed at once",
		async (scene) => {
			const { worktree, mainDir } = scene;
			helperSession(scene, "watchdog-elsewhere", mainDir);
			const wt = await host(scene);
			await wt.queueRemoval();

			const outcome = await wt.outcome;
			expect(outcome.details).toMatchObject({ kind: "removed", worktree, mainDir });
			expect(existsSync(worktree)).toBe(false);
			expect(wt.sessionManager.getCwd()).toBe(mainDir);
			expect(wt.logged).not.toContain(WAITING);
		},
		"concurrent",
	);

	scenario(
		"session_switch while waiting aborts removal without deleting the worktree or reporting to the new session",
		async (scene) => {
			helperSession(scene, "watchdog-switch", scene.worktree);
			const wt = await host(scene);
			await wt.queueRemoval();
			await wt.waiting;

			wt.session.sessionId = "switched-session";
			await wt.emit("session_switch");
			AgentRegistry.global().unregister("watchdog-switch");
			await Bun.sleep(250);

			expect(existsSync(scene.worktree)).toBe(true);
			expect(wt.sent).toEqual([]);
		},
		"concurrent",
	);

	scenario(
		"session_shutdown while waiting aborts removal without deleting the worktree or reporting",
		async (scene) => {
			helperSession(scene, "watchdog-shutdown", scene.worktree);
			const wt = await host(scene);
			await wt.queueRemoval();
			await wt.waiting;

			await wt.emit("session_shutdown");
			AgentRegistry.global().unregister("watchdog-shutdown");
			await Bun.sleep(250);

			expect(existsSync(scene.worktree)).toBe(true);
			expect(wt.sent).toEqual([]);
		},
		"concurrent",
	);

	scenario(
		"a file created by a helper session during the wait stops removal at the post-wait recheck",
		async (scene) => {
			const { worktree, mainDir } = scene;
			helperSession(scene, "watchdog-writes", worktree);
			const wt = await host(scene);
			await wt.queueRemoval();
			await wt.waiting;

			writeFileSync(join(worktree, "helper-note.txt"), "kept\n");
			AgentRegistry.global().unregister("watchdog-writes");

			const outcome = await wt.outcome;
			expect(outcome.details).toMatchObject({ kind: "not-removed", worktree, mainDir });
			expect(existsSync(worktree)).toBe(true);
		},
		"concurrent",
	);

	scenario(
		"an in-memory session that is still being constructed is waited for too",
		async (scene) => {
			const { worktree } = scene;
			helperSession(scene, "watchdog-starting", null);
			const wt = await host(scene);
			await wt.queueRemoval();

			expect(await Promise.race([wt.waiting, wt.outcome.then(() => "outcome")])).toEqual({ worktree, sessions: ["watchdog-starting"] });
			expect(existsSync(worktree)).toBe(true);

			AgentRegistry.global().unregister("watchdog-starting");
			expect((await wt.outcome).details).toMatchObject({ kind: "removed" });
			expect(existsSync(worktree)).toBe(false);
		},
		"exclusive",
	);
});
