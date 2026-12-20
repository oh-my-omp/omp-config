import { z } from "@oh-my-pi/pi-coding-agent";

export const WAIT_TOOL = "wait";

const NON_INSPECTION_TOOLS: ReadonlySet<string> = new Set([WAIT_TOOL, "todo", "think"]);
const NON_INSPECTIVE_CAPABILITIES: ReadonlySet<string> = new Set([WAIT_TOOL, "todo", "think", "yield"]);
const ELAPSED_EMPTY_WAIT_PATTERN = /^No (?:job finished|reply|message from `[^`]+`|service finished) within /;

export const waitGuardConfigSchema = z
	.object({
		enabled: z.boolean(),
		maxSeconds: z.number().refine((value) => Number.isFinite(value) && value >= 1, "a number >= 1"),
		instruction: z.string().trim().min(1),
	})
	.strict();

export type WaitGuardConfig = z.infer<typeof waitGuardConfigSchema>;

const jobSnapshotSchema = z
	.object({
		status: z.string(),
	})
	.passthrough();

const waitDetailsSchema = z
	.object({
		interrupted: z.boolean().optional(),
		jobs: z.array(jobSnapshotSchema).optional(),
		cancelled: z.array(z.unknown()).optional(),
	})
	.passthrough();

export type WaitOutcome = "settled" | "interrupted" | "unsettled";

export type GuardState =
	| { readonly kind: "idle"; readonly accumulatedMs: number; readonly streakCalls: number }
	| {
			readonly kind: "waiting";
			readonly toolCallId: string;
			readonly startedAt: number;
			readonly priorAccumulatedMs: number;
			readonly streakCalls: number;
			readonly maxMs: number;
			readonly timer: Timer | undefined;
	  }
	| {
			readonly kind: "interrupting";
			readonly toolCallId: string;
			readonly startedAt: number;
			readonly waitedMs: number;
			readonly streakCalls: number;
			readonly maxMs: number;
	  }
	| {
			readonly kind: "must-inspect";
			readonly waitedMs: number;
			readonly streakCalls: number;
			readonly maxMs: number;
	  };

export type IdleState = Extract<GuardState, { kind: "idle" }>;

export const FRESH_STATE: IdleState = { kind: "idle", accumulatedMs: 0, streakCalls: 0 };

export interface WaitEpisode {
	readonly startedAt: number;
	readonly waitedMs: number;
	readonly trips: number;
}

export function openEpisode(episode: WaitEpisode | null, startedAt: number): WaitEpisode {
	return episode ?? { startedAt, waitedMs: 0, trips: 0 };
}

export function addWaited(episode: WaitEpisode | null, elapsedMs: number): WaitEpisode | null {
	return episode === null ? null : { ...episode, waitedMs: episode.waitedMs + Math.max(0, elapsedMs) };
}

export function closeWaitCall(episode: WaitEpisode | null, outcome: WaitOutcome, elapsedMs: number): WaitEpisode | null {
	return outcome === "settled" ? null : addWaited(episode, elapsedMs);
}

export function recordTrip(episode: WaitEpisode): WaitEpisode {
	return { ...episode, trips: episode.trips + 1 };
}

export type WaitFinishTransition =
	| { readonly kind: "none"; readonly next: GuardState }
	| { readonly kind: "require-inspect"; readonly next: Extract<GuardState, { kind: "must-inspect" }> };

export function maxWaitMsOf(config: WaitGuardConfig): number {
	return Math.round(config.maxSeconds * 1000);
}

export function isInspectionTool(toolName: string): boolean {
	return !NON_INSPECTION_TOOLS.has(toolName);
}

export function hasInspectionTool(activeTools: readonly string[]): boolean {
	return activeTools.some((name) => !NON_INSPECTIVE_CAPABILITIES.has(name));
}

export function classifyWaitOutcome(details: unknown, text: string, isError: boolean): WaitOutcome {
	if (isError) return "settled";
	const parsed = waitDetailsSchema.safeParse(details);
	if (parsed.success) {
		const data = parsed.data;
		if (data.interrupted === true) return "interrupted";
		if (data.cancelled !== undefined && data.cancelled.length > 0) return "settled";
		if (data.jobs !== undefined && data.jobs.length > 0) {
			return data.jobs.every((job) => job.status === "running") ? "unsettled" : "settled";
		}
	}
	return ELAPSED_EMPTY_WAIT_PATTERN.test(text.trimStart()) ? "unsettled" : "settled";
}

export function remainingBudgetMs(state: IdleState, maxMs: number): number {
	return Math.max(0, maxMs - state.accumulatedMs);
}

export function finishWaitCall(state: GuardState, toolCallId: string, outcome: WaitOutcome, now: number): WaitFinishTransition {
	switch (state.kind) {
		case "idle":
			return { kind: "none", next: outcome === "settled" ? FRESH_STATE : state };
		case "must-inspect":
			return { kind: "none", next: outcome === "settled" ? FRESH_STATE : state };
		case "interrupting": {
			if (state.toolCallId !== toolCallId) return { kind: "none", next: state };
			if (outcome === "settled") return { kind: "none", next: FRESH_STATE };
			return {
				kind: "none",
				next: {
					kind: "must-inspect",
					waitedMs: state.waitedMs,
					streakCalls: state.streakCalls,
					maxMs: state.maxMs,
				},
			};
		}
		case "waiting": {
			if (state.toolCallId !== toolCallId) return { kind: "none", next: state };
			if (outcome === "settled") return { kind: "none", next: FRESH_STATE };
			const elapsedMs = Math.max(0, now - state.startedAt);
			const totalMs = state.priorAccumulatedMs + elapsedMs;
			if (outcome === "unsettled" && totalMs >= state.maxMs) {
				const next: Extract<GuardState, { kind: "must-inspect" }> = {
					kind: "must-inspect",
					waitedMs: totalMs,
					streakCalls: state.streakCalls,
					maxMs: state.maxMs,
				};
				return { kind: "require-inspect", next };
			}
			return { kind: "none", next: { kind: "idle", accumulatedMs: totalMs, streakCalls: state.streakCalls } };
		}
		default: {
			const unreachable: never = state;
			return unreachable;
		}
	}
}
