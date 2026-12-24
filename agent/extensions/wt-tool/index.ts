// Relies on omp internals (InteractiveMode's prototype and public members,
// the extension UI context forwarding, `executeBuiltinSlashCommand`, the
// `/wt` and `/move` TUI handlers, `planWorktreeExit`, `AgentRegistry`, `AgentLifecycleManager.park`);
// re-verify in a real TUI after every omp upgrade.
import * as fs from "node:fs/promises";
import {
	type AgentEndEvent,
	type AgentToolResult,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolDefinition,
	z,
} from "@oh-my-pi/pi-coding-agent";
import { cfgWorktreeCleanSource } from "@oh-my-pi/pi-coding-agent/task/settings";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { errorText } from "../_shared/errors.ts";
import { type InteractiveModeContext, isUserInterruptAbort } from "../_shared/host-internals.ts";
import { tr } from "../_shared/i18n.ts";
import { captureFailureText, captureInteractiveMode } from "../_shared/interactive-mode.ts";
import { applyActiveTools } from "../_shared/omomp-shared/active-tools.ts";
import { omompTool } from "../_shared/omomp-shared/tool-entry.ts";
import { suppressTodoReminders, type TodoReminderHold } from "../_shared/todo-reminders.ts";
import { type Blocked, renderWtCall, renderWtResult, toolLabel, type WtCard } from "./card.ts";
import { runSlashCommand } from "./interactive.ts";
import { type BranchState, renderWtMessage, requestLabel, type WtOutcome, wtContent } from "./message.ts";
import {
	CONFIRM_INVALIDATION,
	checkCard,
	formatCheck,
	inMemorySessionsIn,
	inspect,
	locate,
	parkIdleSubagents,
	realpathOr,
	recheck,
	uncommittedCount,
	type WorktreeCheck,
} from "./worktree.ts";

const CREATE_TOOL = "wt";
const REMOVE_TOOL = "wt_remove";
const MESSAGE_TYPE = "wt-tool";
const IDLE_POLL_MS = 50;

const CREATE_DESCRIPTION = [
	"Move this session into a new git worktree instead of running `git worktree` or cd yourself.",
	"",
	"Topics — read the one a call needs before making it:",
	`- \`help://${CREATE_TOOL}/when\` — when the working tree holds changes you did not make, or you consider \`git worktree\``,
	`- \`help://${CREATE_TOOL}/lifecycle\` — before calling, or when the session is already in a linked worktree`,
].join("\n");

const REMOVE_DESCRIPTION = [
	"Remove this session's worktree and return to the main checkout, instead of `git worktree`.",
	"",
	"Topics — read the one a call needs before making it:",
	`- \`help://${REMOVE_TOOL}/lifecycle\` — before the first call`,
].join("\n");

const CREATE_TOPICS: Readonly<Record<string, string>> = {
	when: [
		`# When to use ${CREATE_TOOL}`,
		"",
		"- Use this tool for session worktrees; never create, switch to, or remove worktrees yourself with `git worktree` or by changing directories.",
		"- When the working tree holds changes you did not make (another agent, another person), propose this tool; ask the human first when unsure whether they are interference.",
	].join("\n"),
	lifecycle: [
		`# ${CREATE_TOOL} lifecycle`,
		"",
		"- The new worktree gets a new branch at the current HEAD and carries the uncommitted changes along; the session's cwd becomes the new worktree.",
		"- The switch happens at the call: other calls of the same batch finish in the old directory, then the turn stops by itself, `/wt` runs, and the outcome (new path and branch, or the error) arrives as the next message, which starts your next turn. Put calls meant for the new worktree in that turn.",
		"- A user interrupt before `/wt` starts cancels it; the cancellation arrives as the next message and nothing changes.",
		"- Already in a linked worktree: the first call creates nothing and returns that worktree's path, branch, HEAD, uncommitted entries, the main checkout and a `confirm` value. Keep working there unless you really need another worktree branched from it; then call again with that `confirm` value. The new worktree starts at this HEAD and carries these uncommitted entries; with `worktree.cleanSource` on, this worktree is then reset and cleaned.",
		"- Only the main session of the interactive TUI can use it; vibe mode and collab guests are refused.",
	].join("\n"),
};

const REMOVE_TOPICS: Readonly<Record<string, string>> = {
	lifecycle: [
		`# ${REMOVE_TOOL} lifecycle`,
		"",
		"- The session moves back to the repository's main checkout and the branch is kept. Use this tool to leave a session worktree; never remove or leave worktrees yourself with `git worktree` or by changing directories.",
		"- Call it twice. First without `confirm`: a dry run that changes nothing and reports SAFE, UNSAFE or BLOCKED, the staged, unstaged, untracked and ignored entries removal would delete (up to 50 per category, with the total), branch commits not reachable from the main checkout, anything blocking removal (a running subagent or background job), and, unless BLOCKED, a `confirm` value. A finished subagent idling in the worktree does not block: the removal parks it, as its idle timeout would, before the session moves.",
		`- Read the report and decide. To remove, call again with that \`confirm\` value. It stops matching once ${CONFIRM_INVALIDATION}; then check again.`,
		"- The confirmed call removes at once: other calls of the same batch finish, then the turn stops by itself, the state is checked again, the session moves to the main checkout with `/move`, removal waits until no in-memory helper session (such as a watchdog observer) still works in the worktree, the state is checked once more, and the worktree is force-removed; any change or blocker stops it. The outcome arrives as the next message, which starts your next turn.",
		"- A user interrupt before the removal starts cancels it and nothing changes.",
	].join("\n"),
};

const createParams = z.object({
	branch: z.string().optional().describe("New branch name; omit for the default `wt/<yyyymmdd-hhmmss>`."),
	confirm: z
		.string()
		.optional()
		.describe(
			"Only when the session is already in a linked worktree: the `confirm` value from the previous call, to create a worktree anyway.",
		),
});

const removeParams = z.object({
	confirm: z.string().optional().describe("Omit to check. To remove, the `confirm` value from the latest check."),
});

type ConfirmedRemoval = Pick<WorktreeCheck, "worktree" | "branch" | "mainDir" | "confirm">;

type Request =
	| { readonly kind: "create"; readonly sessionId: string; readonly branch: string | undefined }
	| { readonly kind: "remove"; readonly sessionId: string; readonly check: ConfirmedRemoval };

type State =
	| { readonly kind: "idle" }
	| { readonly kind: "queued"; readonly request: Request; readonly hold: TodoReminderHold | undefined }
	| { readonly kind: "armed"; readonly request: Request; readonly timer: Timer; readonly hold: TodoReminderHold | undefined }
	| { readonly kind: "running"; readonly request: Request; readonly hold: TodoReminderHold | undefined };

type Readiness = { readonly kind: "ready"; readonly mode: InteractiveModeContext } | { readonly kind: "blocked"; readonly why: Blocked };

type Removal = { readonly kind: "removed" } | { readonly kind: "failed"; readonly error: string | null; readonly exists: boolean };

type Runtime = { readonly pi: ExtensionAPI; state: State; removeTurnGate: (() => void) | undefined };
type ToolResult = AgentToolResult<WtCard>;
type WithTopics<TTool> = TTool & { docTopics(): Readonly<Record<string, string>>; readonly mergeCallAndResult: true };

function unexpected(value: never): never {
	throw new Error(`Unexpected wt variant: ${String(value)}`);
}

const isEligible = (ctx: ExtensionContext): boolean => ctx.mode === "tui" && ctx.agent.kind === "main";

const text = (value: string, details: WtCard): ToolResult => ({ content: [{ type: "text", text: value }], details });
const fail = (value: string, details: WtCard): ToolResult => ({ ...text(value, details), isError: true });

function reset(runtime: Runtime, ctx: ExtensionContext): void {
	if (runtime.state.kind === "armed") ctx.clearTimer(runtime.state.timer);
	if (runtime.state.kind !== "idle") runtime.state.hold?.release();
	runtime.state = { kind: "idle" };
}

function installTurnGate(runtime: Runtime, ctx: ExtensionContext): void {
	if (runtime.removeTurnGate !== undefined || !isEligible(ctx)) return;
	const capture = captureInteractiveMode(ctx);
	if (capture.kind !== "ok") {
		runtime.pi.logger.warn("wt: turn gate not installed", { reason: captureFailureText(capture) });
		return;
	}
	runtime.removeTurnGate = capture.mode.session.agent.addBeforeModelCall(() =>
		runtime.state.kind === "queued" || runtime.state.kind === "armed"
			? { stop: true, reason: `${requestLabel(runtime.state.request.kind)} runs now` }
			: undefined,
	);
}

function dropTurnGate(runtime: Runtime): void {
	runtime.removeTurnGate?.();
	runtime.removeTurnGate = undefined;
}

function report(pi: ExtensionAPI, outcome: WtOutcome, options: { triggerTurn: true } | { deliverAs: "nextTurn" }): void {
	pi.sendMessage({ customType: MESSAGE_TYPE, content: wtContent(outcome), display: true, attribution: "agent", details: outcome }, options);
}

async function currentBranch(dir: string): Promise<string | null> {
	try {
		return (await vcs.requireGit(dir).currentBranch()) ?? null;
	} catch {
		return null;
	}
}

async function runCreate(pi: ExtensionAPI, mode: InteractiveModeContext, branch: string | undefined): Promise<WtOutcome> {
	const before = mode.sessionManager.getCwd();
	const output = await runSlashCommand(mode, branch ? `/wt ${branch}` : "/wt");
	const after = mode.sessionManager.getCwd();
	pi.logger.info("wt: queued /wt ran", { before, after, moved: after !== before });
	return after !== before
		? { kind: "created", from: before, to: after, branch: await currentBranch(after), output }
		: { kind: "not-created", cwd: before, output };
}

async function forceRemove(pi: ExtensionAPI, check: ConfirmedRemoval): Promise<Removal> {
	const repository = vcs.requireGit(check.mainDir);
	let failure: string | undefined;
	try {
		if (!(await repository.worktreeRemove(check.worktree, true))) failure = "the removal was refused";
		else await repository.worktreePrune();
	} catch (error) {
		failure = errorText(error);
	}
	const exists = await fs.stat(check.worktree).then(
		() => true,
		() => false,
	);
	pi.logger.info("wt_remove: removal ran", { worktree: check.worktree, failure, exists });
	if (failure === undefined && !exists) return { kind: "removed" };
	return { kind: "failed", error: failure ?? null, exists };
}

async function branchState(mainDir: string, branch: string): Promise<BranchState> {
	try {
		return (await vcs.requireGit(mainDir).refExists(`refs/heads/${branch}`)) ? "kept" : "gone";
	} catch {
		return "unknown";
	}
}

function stillRunning(runtime: Runtime, ctx: ExtensionContext, request: Request): boolean {
	return runtime.state.kind === "running" && runtime.state.request === request && ctx.sessionManager.getSessionId() === request.sessionId;
}

async function inMemorySessionsGone(pi: ExtensionAPI, worktree: string, active: () => boolean): Promise<boolean> {
	let waitingOn = "";
	for (let ids = await inMemorySessionsIn(worktree); ids.length > 0; ids = await inMemorySessionsIn(worktree)) {
		if (!active()) return false;
		if (ids.join(",") !== waitingOn) {
			waitingOn = ids.join(",");
			pi.logger.info("wt_remove: waiting for in-memory sessions working in the worktree", { worktree, sessions: ids });
		}
		await Bun.sleep(IDLE_POLL_MS);
		if (!active()) return false;
	}
	return active();
}

async function runRemove(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	mode: InteractiveModeContext,
	check: ConfirmedRemoval,
	active: () => boolean,
): Promise<WtOutcome | null> {
	const { worktree, mainDir } = check;
	const beforeMove = await recheck(pi, ctx, check);
	if (!active()) return null;
	if (beforeMove.kind === "stop") {
		return { kind: "removal-stopped", cwd: mode.sessionManager.getCwd(), worktree, reason: beforeMove.why };
	}
	const parked = await parkIdleSubagents(worktree);
	if (parked.length > 0) pi.logger.info("wt_remove: parked idle subagents", { worktree, parked });
	if (!active()) return null;
	const output = await runSlashCommand(mode, `/move ${mainDir}`);
	if (!active()) return null;
	const cwd = await realpathOr(mode.sessionManager.getCwd());
	if (cwd !== mainDir) return { kind: "move-failed", mainDir, cwd, worktree, output };
	if (!(await inMemorySessionsGone(pi, worktree, active))) return null;
	const afterMove = await recheck(pi, ctx, check);
	if (!active()) return null;
	if (afterMove.kind === "stop") return { kind: "not-removed", mainDir, worktree, reason: afterMove.why };
	const removal = await forceRemove(pi, check);
	if (removal.kind === "failed") return { kind: "removal-failed", mainDir, worktree, error: removal.error, exists: removal.exists };
	return {
		kind: "removed",
		mainDir,
		worktree,
		branch: check.branch,
		branchState: await branchState(mainDir, check.branch),
		unmerged: afterMove.check.unmerged.length,
	};
}

async function execute(runtime: Runtime, ctx: ExtensionContext, request: Request, hold: TodoReminderHold | undefined): Promise<void> {
	runtime.state = { kind: "running", request, hold };
	const active = (): boolean => stillRunning(runtime, ctx, request);
	try {
		if (!active()) return;
		const capture = captureInteractiveMode(ctx);
		if (capture.kind !== "ok") {
			const reason = captureFailureText(capture);
			runtime.pi.logger.warn("wt: queued request not run", { kind: request.kind, reason });
			report(runtime.pi, { kind: "not-run", request: request.kind, reason }, { triggerTurn: true });
			return;
		}
		let outcome: WtOutcome | null;
		switch (request.kind) {
			case "create":
				outcome = await runCreate(runtime.pi, capture.mode, request.branch);
				break;
			case "remove":
				outcome = await runRemove(runtime.pi, ctx, capture.mode, request.check, active);
				break;
			default:
				return unexpected(request);
		}
		if (outcome === null || !active()) return;
		report(runtime.pi, outcome, { triggerTurn: true });
	} catch (error) {
		runtime.pi.logger.warn("wt: queued request failed", { error: errorText(error) });
		if (active()) report(runtime.pi, { kind: "failed", request: request.kind, error: errorText(error) }, { triggerTurn: true });
	} finally {
		hold?.release();
		if (runtime.state.kind === "running" && runtime.state.request === request) runtime.state = { kind: "idle" };
	}
}

function arm(runtime: Runtime, ctx: ExtensionContext, request: Request, hold: TodoReminderHold | undefined): void {
	const tick = (): void => {
		if (runtime.state.kind !== "armed" || runtime.state.request !== request) return;
		if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
		ctx.clearTimer(runtime.state.timer);
		void execute(runtime, ctx, request, hold);
	};
	runtime.state = { kind: "armed", request, timer: ctx.setInterval(tick, IDLE_POLL_MS), hold };
}

function disarm(runtime: Runtime, ctx: ExtensionContext): void {
	if (runtime.state.kind !== "armed") return;
	ctx.clearTimer(runtime.state.timer);
	runtime.state = { kind: "queued", request: runtime.state.request, hold: runtime.state.hold };
}

async function activate(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	if (!isEligible(ctx)) return;
	const active = pi.getActiveTools();
	if (active.includes(CREATE_TOOL) && active.includes(REMOVE_TOOL)) return;
	await applyActiveTools(pi, [...active, CREATE_TOOL, REMOVE_TOOL]);
}

function readiness(runtime: Runtime, ctx: ExtensionContext): Readiness {
	const blocked = (why: Blocked): Readiness => ({ kind: "blocked", why });
	if (!isEligible(ctx)) return blocked({ kind: "not-eligible" });
	if (ctx.sessionModes?.getState().vibe.status === "active") return blocked({ kind: "vibe" });
	if (runtime.state.kind !== "idle") return blocked({ kind: "already-queued", request: runtime.state.request.kind });
	const capture = captureInteractiveMode(ctx);
	if (capture.kind !== "ok") return blocked({ kind: "host", reason: captureFailureText(capture) });
	if (capture.mode.collabGuest) return blocked({ kind: "collab-guest" });
	return { kind: "ready", mode: capture.mode };
}

function blockedReason(tool: string, why: Blocked): string {
	switch (why.kind) {
		case "not-eligible":
			return `${tool}: only the main session of the interactive TUI can use this tool.`;
		case "vibe":
			return `${tool}: the session is in vibe mode, so nothing was queued: exit vibe mode first, then call ${tool} again.`;
		case "already-queued":
			return `${tool}: ${requestLabel(why.request)} is already under way; its outcome arrives as the next message.`;
		case "host":
			return `${tool}: ${why.reason}`;
		case "collab-guest":
			return `${tool}: session moves are host-only during a collab session.`;
		default:
			return unexpected(why);
	}
}

const refuse = (tool: string, why: Blocked): ToolResult => fail(blockedReason(tool, why), { kind: "blocked", why });

async function currentWorktree(
	ctx: ExtensionContext,
	mode: InteractiveModeContext,
): Promise<
	| {
			readonly confirm: string;
			readonly report: string;
			readonly card: Omit<Extract<WtCard, { kind: "in-worktree" }>, "kind" | "mismatch">;
	  }
	| undefined
> {
	const location = await locate(ctx.sessionManager.getCwd());
	if (location.kind !== "linked") return undefined;
	const { repository, worktree, mainDir } = location;
	const branch = (await repository.currentBranch()) ?? "";
	const head = (await repository.logOnelines(1))[0] ?? "(no commits)";
	const changed = await uncommittedCount(repository);
	const cleanSource = cfgWorktreeCleanSource.get(mode.settings) === true;
	const report = [
		`Worktree: ${worktree}`,
		`Branch: ${branch || "(detached HEAD)"}`,
		`HEAD: ${head}`,
		`Uncommitted entries: ${changed}`,
		`Main checkout: ${mainDir}`,
		`Creating anyway forks a new worktree from this one: a new branch at this HEAD, carrying these ${changed} uncommitted entries; this worktree stays.${cleanSource ? " `worktree.cleanSource` is on, so this worktree is then reset and cleaned: its uncommitted changes survive only in the new one." : ""}`,
	].join("\n");
	const confirm = Bun.hash(`wt\0${worktree}\0${branch}`).toString(16);
	return {
		confirm,
		report,
		card: { worktree, branch: branch || null, head, uncommitted: changed, mainDir, cleanSource, confirm },
	};
}

async function create(runtime: Runtime, ctx: ExtensionContext, rawParams: unknown): Promise<ToolResult> {
	const ready = readiness(runtime, ctx);
	if (ready.kind === "blocked") return refuse(CREATE_TOOL, ready.why);
	const params = createParams.parse(rawParams);
	const branch = params.branch?.trim();
	const current = await currentWorktree(ctx, ready.mode);
	if (current !== undefined && params.confirm?.trim() !== current.confirm) {
		const mismatch = params.confirm === undefined ? "" : "The given confirm value does not match this worktree, so nothing was queued.\n";
		return text(
			`${mismatch}Nothing was created: this session is already in a linked worktree.\n${current.report}\nUsually keep working here. To create a new worktree from this one anyway, call ${CREATE_TOOL} again with confirm="${current.confirm}".`,
			{ kind: "in-worktree", mismatch: params.confirm !== undefined, ...current.card },
		);
	}
	runtime.state = {
		kind: "queued",
		request: { kind: "create", sessionId: ctx.sessionManager.getSessionId(), branch },
		hold: suppressTodoReminders(ctx),
	};
	return text(
		`Switching to a new worktree${branch ? ` on branch \`${branch}\`` : ""}: this turn stops here and the worktree is created now. Make no further tool calls; the outcome arrives as the next message.`,
		{ kind: "queued-create", branch: branch ? branch : null },
	);
}

async function remove(runtime: Runtime, ctx: ExtensionContext, rawParams: unknown): Promise<ToolResult> {
	const ready = readiness(runtime, ctx);
	if (ready.kind === "blocked") return refuse(REMOVE_TOOL, ready.why);
	const confirm = removeParams.parse(rawParams).confirm?.trim();
	const result = await inspect(runtime.pi, ctx, ctx.sessionManager.getCwd());
	if (result.kind === "error") return fail(`${REMOVE_TOOL}: ${result.reason}`, { kind: "error", error: result.reason });
	const check = result.check;
	if (confirm === undefined) {
		const next =
			check.blockers.length > 0
				? `Nothing can be removed while the blockers above remain; call ${REMOVE_TOOL} without confirm again once they are gone.`
				: `To remove, call ${REMOVE_TOOL} again with confirm="${check.confirm}". The value stops matching once the worktree changes.`;
		return text(`Check only; nothing changed.\n${formatCheck(check)}\n${next}`, { kind: "check", check: checkCard(check) });
	}
	if (confirm !== check.confirm) {
		return fail(
			`${REMOVE_TOOL}: confirm does not match the worktree's current state, so nothing was queued. Either the value is from another state, or the worktree changed since the check: ${CONFIRM_INVALIDATION}. Current state:\n${formatCheck(check)}`,
			{ kind: "confirm-mismatch", check: checkCard(check) },
		);
	}
	if (check.blockers.length > 0)
		return fail(`${REMOVE_TOOL}: the worktree is in use; nothing was queued.\n${check.blockers.join("\n")}`, {
			kind: "in-use",
			blockers: [...check.blockers],
		});
	const { worktree, branch, mainDir } = check;
	runtime.state = {
		kind: "queued",
		request: { kind: "remove", sessionId: ctx.sessionManager.getSessionId(), check: { worktree, branch, mainDir, confirm } },
		hold: suppressTodoReminders(ctx),
	};
	return text(
		`Removing \`${worktree}\` (branch \`${branch}\` is kept): this turn stops here, the session moves to \`${mainDir}\` and the worktree is removed now, unless anything in it changed since the check. Make no further tool calls; the outcome arrives as the next message.`,
		{ kind: "queued-remove", worktree, branch, mainDir },
	);
}

function onAgentEnd(runtime: Runtime, event: AgentEndEvent, ctx: ExtensionContext): void {
	if (runtime.state.kind !== "queued") return;
	if (event.willContinue === true && event.awaitingAsyncWork !== true) return;
	const { request, hold } = runtime.state;
	const last = event.messages.findLast((message) => message.role === "assistant");
	if (last?.role === "assistant" && last.stopReason === "aborted" && isUserInterruptAbort(last)) {
		hold?.release();
		runtime.state = { kind: "idle" };
		ctx.ui.notify(
			tr(
				`Queued ${requestLabel(request.kind)} cancelled: the turn was interrupted.`,
				`已取消排队的${request.kind === "create" ? " /wt" : "工作树移除"}：本轮被中断。`,
			),
			"info",
		);
		report(runtime.pi, { kind: "cancelled", request: request.kind }, { deliverAs: "nextTurn" });
		return;
	}
	arm(runtime, ctx, request, hold);
}

async function guardHook(pi: ExtensionAPI, label: string, handler: () => void | Promise<void>): Promise<void> {
	try {
		await handler();
	} catch (error) {
		pi.logger.warn(`wt: ${label} hook failed`, { error: errorText(error) });
	}
}

async function guardTool(pi: ExtensionAPI, tool: string, run: () => Promise<ToolResult>): Promise<ToolResult> {
	try {
		return await run();
	} catch (error) {
		pi.logger.warn(`${tool}: tool failed`, { error: errorText(error) });
		return fail(`${tool}: ${errorText(error)}`, { kind: "error", error: errorText(error) });
	}
}

export default function wtTool(pi: ExtensionAPI): void {
	const runtime: Runtime = { pi, state: { kind: "idle" }, removeTurnGate: undefined };
	pi.registerMessageRenderer(MESSAGE_TYPE, renderWtMessage);
	pi.on("session_start", (_event, ctx) => guardHook(pi, "session_start", () => activate(pi, ctx)));
	pi.on("session_switch", (_event, ctx) =>
		guardHook(pi, "session_switch", async () => {
			reset(runtime, ctx);
			dropTurnGate(runtime);
			await activate(pi, ctx);
		}),
	);
	pi.on("session_shutdown", (_event, ctx) =>
		guardHook(pi, "session_shutdown", () => {
			reset(runtime, ctx);
			dropTurnGate(runtime);
		}),
	);
	pi.on("before_agent_start", (_event, ctx) => guardHook(pi, "before_agent_start", () => installTurnGate(runtime, ctx)));
	pi.on("agent_start", (_event, ctx) => guardHook(pi, "agent_start", () => disarm(runtime, ctx)));
	pi.on("agent_end", (event, ctx) => guardHook(pi, "agent_end", () => onAgentEnd(runtime, event, ctx)));
	const createTool = {
		name: CREATE_TOOL,
		label: toolLabel(CREATE_TOOL),
		description: CREATE_DESCRIPTION,
		docTopics: () => CREATE_TOPICS,
		approval: "exec",
		loadMode: "essential",
		defaultInactive: true,
		parameters: createParams,
		execute: (_toolCallId, rawParams, _signal, _onUpdate, ctx) => guardTool(pi, CREATE_TOOL, () => create(runtime, ctx, rawParams)),
		mergeCallAndResult: true,
		renderCall: (args) => renderWtCall(CREATE_TOOL, args),
		renderResult: (result, options, _theme, args) => renderWtResult(CREATE_TOOL, result, options, args),
	} satisfies WithTopics<ToolDefinition<typeof createParams, WtCard>>;
	const removeTool = {
		name: REMOVE_TOOL,
		label: toolLabel(REMOVE_TOOL),
		description: REMOVE_DESCRIPTION,
		docTopics: () => REMOVE_TOPICS,
		approval: "exec",
		loadMode: "essential",
		defaultInactive: true,
		parameters: removeParams,
		execute: (_toolCallId, rawParams, _signal, _onUpdate, ctx) => guardTool(pi, REMOVE_TOOL, () => remove(runtime, ctx, rawParams)),
		mergeCallAndResult: true,
		renderCall: (args) => renderWtCall(REMOVE_TOOL, args),
		renderResult: (result, options, _theme, args) => renderWtResult(REMOVE_TOOL, result, options, args),
	} satisfies WithTopics<ToolDefinition<typeof removeParams, WtCard>>;
	pi.registerTool(omompTool(createTool));
	pi.registerTool(omompTool(removeTool));
}
