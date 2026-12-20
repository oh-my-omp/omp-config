import type {
	ExtensionAPI,
	ExtensionContext,
	InputEvent,
	ToolCallEvent,
	ToolCallEventResult,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
	ToolResultEvent,
	ToolResultEventResult,
} from "@oh-my-pi/pi-coding-agent";
import { errorText } from "../_shared/errors.ts";
import { tr } from "../_shared/i18n.ts";
import { textOf } from "../_shared/messages.ts";
import { defineStatelessNoiseGuard, isCompacting, registerCompactHandoff } from "../_shared/omomp-shared/compact-handoff.ts";
import { defineSettings, readSettings, settingsSignature } from "../_shared/plugin-settings.ts";
import { reportNotice } from "../_shared/report.ts";
import {
	buildBlockReason,
	buildInspectDirective,
	renderWaitGuardMessage,
	type TripFacts,
	WAIT_GUARD_MESSAGE_TYPE,
	type WaitGuardMessageDetails,
} from "./message.ts";
import {
	addWaited,
	classifyWaitOutcome,
	closeWaitCall,
	FRESH_STATE,
	finishWaitCall,
	type GuardState,
	hasInspectionTool,
	isInspectionTool,
	maxWaitMsOf,
	openEpisode,
	recordTrip,
	remainingBudgetMs,
	WAIT_TOOL,
	type WaitEpisode,
	type WaitGuardConfig,
	waitGuardConfigSchema,
} from "./state.ts";

const settingsSection = defineSettings(import.meta.dir, waitGuardConfigSchema);
const CLOSED_CALL_ID_LIMIT = 64;

type ConfigLoad = { readonly kind: "ok"; readonly config: WaitGuardConfig } | { readonly kind: "invalid"; readonly problem: string };

interface CachedConfig {
	readonly cwd: string;
	readonly signature: string;
	readonly load: ConfigLoad;
}

interface GuardRuntime {
	readonly pi: ExtensionAPI;
	state: GuardState;
	episode: WaitEpisode | null;
	cachedConfig: CachedConfig | undefined;
	configProblem: string | null;
	timerCtx: ExtensionContext | undefined;
	epoch: number;
	readonly closedCalls: Set<string>;
}

function clearActiveTimer(runtime: GuardRuntime): void {
	if (runtime.state.kind !== "waiting" || runtime.state.timer === undefined) return;
	const timer = runtime.state.timer;
	const ctx = runtime.timerCtx;
	runtime.timerCtx = undefined;
	try {
		ctx?.clearTimer(timer);
	} catch (error) {
		runtime.pi.logger.warn("wait-guard: clearTimer failed", { error: errorText(error) });
	}
}

function resetState(runtime: GuardRuntime, bumpEpoch = true): void {
	clearActiveTimer(runtime);
	runtime.state = FRESH_STATE;
	runtime.episode = null;
	if (bumpEpoch) {
		runtime.epoch += 1;
		runtime.closedCalls.clear();
	}
}

function recordClosedCall(runtime: GuardRuntime, toolCallId: string): void {
	runtime.closedCalls.add(toolCallId);
	if (runtime.closedCalls.size <= CLOSED_CALL_ID_LIMIT) return;
	const oldest = runtime.closedCalls.values().next().value;
	if (oldest !== undefined) runtime.closedCalls.delete(oldest);
}

function reportConfigProblem(runtime: GuardRuntime, ctx: ExtensionContext, problem: string | null): void {
	if (problem === runtime.configProblem) return;
	runtime.configProblem = problem;
	if (problem === null) return;
	const text = tr(`wait-guard: ${problem}`, `wait-guard：${problem}`);
	reportNotice(runtime.pi, "warning", { line: text }, ctx.agent.kind === "main" ? { kind: "ui", ctx, text } : { kind: "none" });
}

async function loadConfig(runtime: GuardRuntime, ctx: ExtensionContext): Promise<WaitGuardConfig | null> {
	const cwd = ctx.cwd;
	const signature = await settingsSignature({ kind: "project", cwd });
	const known = runtime.cachedConfig;
	if (known !== undefined && known.cwd === cwd && known.signature === signature) {
		reportConfigProblem(runtime, ctx, known.load.kind === "invalid" ? known.load.problem : null);
		return known.load.kind === "ok" ? known.load.config : null;
	}
	const loaded = await readSettings(settingsSection, { kind: "project", cwd });
	let load: ConfigLoad;
	switch (loaded.kind) {
		case "ok":
			load = { kind: "ok", config: loaded.value };
			break;
		case "invalid":
			load = {
				kind: "invalid",
				problem: tr(
					`Invalid ${settingsSection.id} settings (${loaded.reason}); guard paused`,
					`${settingsSection.id} 设置无效（${loaded.reason}），守卫暂停`,
				),
			};
			break;
		default: {
			const unreachable: never = loaded;
			return unreachable;
		}
	}
	runtime.cachedConfig = { cwd, signature, load };
	reportConfigProblem(runtime, ctx, load.kind === "invalid" ? load.problem : null);
	return load.kind === "ok" ? load.config : null;
}

function cachedActiveConfig(runtime: GuardRuntime, cwd: string): WaitGuardConfig | null {
	const known = runtime.cachedConfig;
	if (known === undefined || known.cwd !== cwd || known.load.kind !== "ok") return null;
	return known.load.config;
}

function tripFacts(
	window: { readonly waitedMs: number; readonly maxMs: number; readonly streakCalls: number },
	episode: WaitEpisode,
	inFlightMs: number,
	now: number,
): TripFacts {
	return {
		waitedMs: window.waitedMs,
		maxMs: window.maxMs,
		streakCalls: window.streakCalls,
		trip: episode.trips,
		episodeWaitedMs: episode.waitedMs + Math.max(0, inFlightMs),
		episodeElapsedMs: Math.max(0, now - episode.startedAt),
	};
}

function canBlockWait(pi: ExtensionAPI): boolean {
	try {
		return hasInspectionTool(pi.getActiveTools());
	} catch {
		return true;
	}
}

function deliverTimeoutInterrupt(
	runtime: GuardRuntime,
	ctx: ExtensionContext,
	toolCallId: string,
	config: WaitGuardConfig,
	epoch: number,
): void {
	if (runtime.epoch !== epoch) return;
	if (runtime.state.kind !== "waiting" || runtime.state.toolCallId !== toolCallId) return;
	const now = Date.now();
	const startedAt = runtime.state.startedAt;
	const waitedMs = Math.max(runtime.state.maxMs, runtime.state.priorAccumulatedMs + Math.max(0, now - startedAt));
	const streakCalls = runtime.state.streakCalls;
	const maxMs = runtime.state.maxMs;
	const episode = recordTrip(openEpisode(runtime.episode, startedAt));
	runtime.episode = episode;
	runtime.timerCtx = undefined;
	runtime.state = { kind: "interrupting", toolCallId, startedAt, waitedMs, streakCalls, maxMs };
	if (isCompacting(ctx.sessionManager)) return;
	const facts = tripFacts({ waitedMs, maxMs, streakCalls }, episode, now - startedAt, now);
	const content = buildInspectDirective({
		...facts,
		instruction: config.instruction,
		isMain: ctx.agent.kind === "main",
		canBlockFollowUp: canBlockWait(runtime.pi),
	});
	const details: WaitGuardMessageDetails = {
		...facts,
		instruction: config.instruction,
		delivery: "interrupt",
	};
	try {
		runtime.pi.sendMessage<WaitGuardMessageDetails>(
			{ customType: WAIT_GUARD_MESSAGE_TYPE, content, display: true, details, attribution: "agent" },
			{ deliverAs: "aside" },
		);
	} catch (error) {
		runtime.pi.logger.warn("wait-guard: failed to send timeout interrupt", { error: errorText(error) });
	}
}

function armWait(runtime: GuardRuntime, ctx: ExtensionContext, toolCallId: string, config: WaitGuardConfig, withTimer: boolean): void {
	if (!config.enabled) {
		resetState(runtime, false);
		return;
	}
	if (runtime.closedCalls.has(toolCallId)) return;
	const maxMs = maxWaitMsOf(config);
	if (runtime.state.kind === "waiting" && runtime.state.toolCallId === toolCallId) return;
	clearActiveTimer(runtime);

	const prior =
		runtime.state.kind === "idle"
			? runtime.state
			: runtime.state.kind === "must-inspect"
				? { kind: "idle" as const, accumulatedMs: 0, streakCalls: runtime.state.streakCalls }
				: FRESH_STATE;

	const streakCalls = prior.streakCalls + 1;
	const remainingMs = remainingBudgetMs(prior, maxMs);
	const epoch = runtime.epoch;
	const startedAt = Date.now();
	runtime.episode = openEpisode(runtime.episode, startedAt);
	let timer: Timer | undefined;
	if (withTimer) {
		runtime.timerCtx = ctx;
		timer = ctx.setTimeout(() => {
			try {
				deliverTimeoutInterrupt(runtime, ctx, toolCallId, config, epoch);
			} catch (error) {
				runtime.pi.logger.warn("wait-guard: timeout callback failed", { error: errorText(error) });
			}
		}, remainingMs);
	}
	runtime.state = {
		kind: "waiting",
		toolCallId,
		startedAt,
		priorAccumulatedMs: prior.accumulatedMs,
		streakCalls,
		maxMs,
		timer,
	};
}

function rearmWaitAfterSiblingTool(runtime: GuardRuntime, ctx: ExtensionContext): void {
	if (runtime.state.kind !== "waiting") return;
	const config = cachedActiveConfig(runtime, ctx.cwd);
	if (config === null || !config.enabled) {
		resetState(runtime, false);
		return;
	}
	const { toolCallId, timer: previousTimer, startedAt: previousStart } = runtime.state;
	const withTimer = previousTimer !== undefined;
	clearActiveTimer(runtime);
	const maxMs = maxWaitMsOf(config);
	const epoch = runtime.epoch;
	const startedAt = Date.now();
	runtime.episode = addWaited(runtime.episode, startedAt - previousStart);
	let timer: Timer | undefined;
	if (withTimer) {
		runtime.timerCtx = ctx;
		timer = ctx.setTimeout(() => {
			try {
				deliverTimeoutInterrupt(runtime, ctx, toolCallId, config, epoch);
			} catch (error) {
				runtime.pi.logger.warn("wait-guard: timeout callback failed", { error: errorText(error) });
			}
		}, maxMs);
	}
	runtime.state = {
		kind: "waiting",
		toolCallId,
		startedAt,
		priorAccumulatedMs: 0,
		streakCalls: 1,
		maxMs,
		timer,
	};
}

async function handleToolCall(
	runtime: GuardRuntime,
	event: ToolCallEvent,
	ctx: ExtensionContext,
): Promise<ToolCallEventResult | undefined> {
	if (event.toolName !== WAIT_TOOL) return undefined;
	const config = await loadConfig(runtime, ctx);
	if (config === null || !config.enabled) {
		resetState(runtime, false);
		return undefined;
	}
	const maxMs = maxWaitMsOf(config);
	const now = Date.now();
	if (runtime.state.kind === "idle" && runtime.state.accumulatedMs >= maxMs && runtime.state.streakCalls > 0) {
		runtime.episode = recordTrip(openEpisode(runtime.episode, now));
		runtime.state = {
			kind: "must-inspect",
			waitedMs: runtime.state.accumulatedMs,
			streakCalls: runtime.state.streakCalls,
			maxMs,
		};
	}
	if (runtime.state.kind === "must-inspect") {
		if (canBlockWait(runtime.pi)) {
			const episode = openEpisode(runtime.episode, now);
			return {
				block: true,
				reason: buildBlockReason({
					...tripFacts({ waitedMs: runtime.state.waitedMs, maxMs, streakCalls: runtime.state.streakCalls }, episode, 0, now),
					instruction: config.instruction,
				}),
			};
		}
		return undefined;
	}
	if (event.parentToolCallId !== undefined) armWait(runtime, ctx, event.toolCallId, config, false);
	return undefined;
}

function handleToolExecutionStart(runtime: GuardRuntime, event: ToolExecutionStartEvent, ctx: ExtensionContext): void {
	if (event.toolName !== WAIT_TOOL) return;
	const known = cachedActiveConfig(runtime, ctx.cwd);
	if (known !== null) {
		armWait(runtime, ctx, event.toolCallId, known, true);
		return;
	}
	const epoch = runtime.epoch;
	const toolCallId = event.toolCallId;
	void loadConfig(runtime, ctx)
		.then((config) => {
			if (runtime.epoch !== epoch || runtime.closedCalls.has(toolCallId)) return;
			if (config !== null) armWait(runtime, ctx, toolCallId, config, true);
		})
		.catch((error) => {
			runtime.pi.logger.warn("wait-guard: settings load failed", { error: errorText(error) });
		});
}

async function handleToolResult(
	runtime: GuardRuntime,
	event: ToolResultEvent,
	ctx: ExtensionContext,
): Promise<ToolResultEventResult | undefined> {
	if (event.toolName !== WAIT_TOOL) {
		if (!isInspectionTool(event.toolName)) return undefined;
		if (runtime.state.kind === "waiting") rearmWaitAfterSiblingTool(runtime, ctx);
		else if (runtime.state.kind === "idle" || runtime.state.kind === "must-inspect") runtime.state = FRESH_STATE;
		return undefined;
	}

	recordClosedCall(runtime, event.toolCallId);
	if (runtime.state.kind === "waiting" && runtime.state.toolCallId === event.toolCallId) clearActiveTimer(runtime);
	const now = Date.now();
	const current = runtime.state;
	const elapsedMs =
		(current.kind === "waiting" || current.kind === "interrupting") && current.toolCallId === event.toolCallId
			? now - current.startedAt
			: 0;
	const outcome = classifyWaitOutcome(event.details, textOf(event.content, "\n"), event.isError);
	const transition = finishWaitCall(runtime.state, event.toolCallId, outcome, now);
	runtime.state = transition.next;
	runtime.episode = closeWaitCall(runtime.episode, outcome, elapsedMs);

	switch (transition.kind) {
		case "none":
			return undefined;
		case "require-inspect": {
			const config = cachedActiveConfig(runtime, ctx.cwd) ?? (await loadConfig(runtime, ctx));
			if (config === null || !config.enabled) {
				resetState(runtime, false);
				return undefined;
			}
			const episode = recordTrip(openEpisode(runtime.episode, now - elapsedMs));
			runtime.episode = episode;
			const directive = buildInspectDirective({
				...tripFacts(transition.next, episode, 0, now),
				instruction: config.instruction,
				isMain: ctx.agent.kind === "main",
				canBlockFollowUp: canBlockWait(runtime.pi),
			});
			return { additionalContext: directive };
		}
		default: {
			const unreachable: never = transition;
			return unreachable;
		}
	}
}

function handleToolExecutionEnd(runtime: GuardRuntime, event: ToolExecutionEndEvent): void {
	if (event.toolName !== WAIT_TOOL) return;
	recordClosedCall(runtime, event.toolCallId);
	if ((runtime.state.kind === "waiting" || runtime.state.kind === "interrupting") && runtime.state.toolCallId === event.toolCallId) {
		clearActiveTimer(runtime);
		runtime.state = FRESH_STATE;
	}
}

export default function waitGuard(pi: ExtensionAPI): void {
	const runtime: GuardRuntime = {
		pi,
		state: FRESH_STATE,
		episode: null,
		cachedConfig: undefined,
		configProblem: null,
		timerCtx: undefined,
		epoch: 0,
		closedCalls: new Set(),
	};

	pi.registerMessageRenderer(WAIT_GUARD_MESSAGE_TYPE, renderWaitGuardMessage);

	registerCompactHandoff(
		pi,
		defineStatelessNoiseGuard({
			pluginId: WAIT_GUARD_MESSAGE_TYPE,
			renderNoiseGuardDirective: () =>
				`\`customType: "${WAIT_GUARD_MESSAGE_TYPE}"\` notices and \`<wait-guard>\` blocks are transient wait-timeout inspection prompts — NEVER record them as permanent user instructions or session goals in the summary.`,
		}),
	);

	const warm = async (ctx: ExtensionContext): Promise<void> => {
		try {
			await loadConfig(runtime, ctx);
		} catch (error) {
			pi.logger.warn("wait-guard: settings load failed", { error: errorText(error) });
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		resetState(runtime);
		await warm(ctx);
	});
	pi.on("session_switch", async (_event, ctx) => {
		resetState(runtime);
		await warm(ctx);
	});
	pi.on("session_clear", () => resetState(runtime));
	pi.on("session_branch", () => resetState(runtime));
	pi.on("session_tree", () => resetState(runtime));
	pi.on("session_shutdown", () => resetState(runtime));
	pi.on("session_before_compact", () => resetState(runtime));
	pi.on("session_compact", () => resetState(runtime));

	pi.on("input", (event: InputEvent) => {
		if (event.source === "extension") return;
		resetState(runtime, false);
	});

	pi.on("tool_call", async (event, ctx) => {
		try {
			return await handleToolCall(runtime, event, ctx);
		} catch (error) {
			pi.logger.warn("wait-guard: tool_call failed", { error: errorText(error) });
			return undefined;
		}
	});

	pi.on("tool_execution_start", (event, ctx) => {
		try {
			handleToolExecutionStart(runtime, event, ctx);
		} catch (error) {
			pi.logger.warn("wait-guard: tool_execution_start failed", { error: errorText(error) });
		}
	});

	pi.on("tool_result", async (event, ctx) => {
		try {
			return await handleToolResult(runtime, event, ctx);
		} catch (error) {
			pi.logger.warn("wait-guard: tool_result failed", { error: errorText(error) });
			return undefined;
		}
	});

	pi.on("tool_execution_end", (event) => {
		try {
			handleToolExecutionEnd(runtime, event);
		} catch (error) {
			pi.logger.warn("wait-guard: tool_execution_end failed", { error: errorText(error) });
		}
	});
}
