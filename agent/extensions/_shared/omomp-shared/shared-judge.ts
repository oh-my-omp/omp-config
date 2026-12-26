import { type AgentTelemetry, recordJudgmentTelemetry, resolveTelemetry } from "@oh-my-pi/pi-agent-core";
import {
	type AssistantMessage,
	chatTextBackend,
	type Judge,
	type JudgeOptions,
	type JudgmentRequest,
	type JudgmentResult,
	type Model,
	type Questions,
	TextJudge,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isGatewayCredentialsExhausted } from "@oh-my-pi/pi-ai/judgment";
import type { ExtensionContext, Settings } from "@oh-my-pi/pi-coding-agent";
import { cfgNoJudge, cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { formatModelStringWithRouting, resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { roleCandidatePool } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { type JudgeDeps, journalJudgmentUsage, kindOf, resolveJudge, sharedJudgmentCache } from "@oh-my-pi/pi-coding-agent/judgment";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { findLiveSession, modelLabel, normalizeRoleName, type RoleModel, resolveOnlineRoleModels } from "./model-policy.ts";

export interface SharedJudgeOptions {
	readonly purpose: string;
	readonly overrideRole?: string;
	readonly fallbackToSmol?: boolean;
	readonly includeSessionFallback?: boolean;
}

export type SharedJudgeSource = "override" | "host-judge" | "smol-fallback" | "session-fallback";

export type SharedJudgeOpen =
	| { readonly kind: "ready"; readonly source: SharedJudgeSource; readonly judge: Judge }
	| { readonly kind: "inactive" };

// @upstream adapted @oh-my-pi/pi-coding-agent@19.4.0 src/judgment/index.ts#allowedJudgeCandidates
// Filters chat-role candidates under no-judge/offline settings identically to host judge resolution.
function allowedChatJudgeCandidates(models: readonly RoleModel[], settings: Settings, sessionModel: Model | undefined): RoleModel[] {
	if (!cfgNoJudge.get(settings) && !cfgOffline.get(settings)) return [...models];
	const provider = sessionModel?.provider;
	return provider ? models.filter(({ model }) => model.provider === provider) : [];
}
// @upstream-end

// @upstream adapted @oh-my-pi/pi-coding-agent@19.4.0 src/judgment/index.ts#rejectionOf
// Checks both thrown errors and resolved error attempts; rejections live per registry in a WeakMap.
const CANDIDATE_REJECTION_COOLDOWN_MS = 5 * 60 * 1000;

interface CandidateRejection {
	until: number;
	reason: string;
}

const rejectionsByRegistry = new WeakMap<JudgeDeps["registry"], Map<string, CandidateRejection>>();

function rejectionsOf(registry: JudgeDeps["registry"]): Map<string, CandidateRejection> {
	const existing = rejectionsByRegistry.get(registry);
	if (existing !== undefined) return existing;
	const created = new Map<string, CandidateRejection>();
	rejectionsByRegistry.set(registry, created);
	return created;
}

function rejectionOf(
	error: unknown,
	attemptStatus?: number,
	attemptErrorMessage?: string,
): { reason: string; cooldownMs: number } | undefined {
	const status = attemptStatus ?? AIError.status(error);
	const gatewayExhausted =
		isGatewayCredentialsExhausted(error) ||
		(status === 502 &&
			((attemptErrorMessage?.includes("upstream_credentials_exhausted") ?? false) ||
				(error instanceof Error && error.message.includes("upstream_credentials_exhausted"))));
	if (gatewayExhausted) {
		return { reason: "had no usable gateway credentials", cooldownMs: CANDIDATE_REJECTION_COOLDOWN_MS };
	}
	switch (status) {
		case 401:
		case 402:
		case 403:
			return { reason: `rejected the account (${status})`, cooldownMs: Number.POSITIVE_INFINITY };
		case 451:
			return { reason: "is unavailable in this region (451)", cooldownMs: Number.POSITIVE_INFINITY };
		case 404:
			return { reason: "did not serve the model", cooldownMs: CANDIDATE_REJECTION_COOLDOWN_MS };
		default:
			return undefined;
	}
}
// @upstream-end

// @upstream verbatim @oh-my-pi/pi-coding-agent@19.4.0 src/judgment/index.ts#isAbortOrTimeout
function isAbortOrTimeout(error: unknown): boolean {
	if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return true;
	return AIError.is(AIError.classify(error), AIError.Flag.Abort);
}
// @upstream-end

// @upstream adapted @oh-my-pi/pi-coding-agent@19.4.0 src/judgment/index.ts#ChainJudge.#report
// Records every prompted chat judgment attempt with its role and duration.
function reportAttempt(deps: JudgeDeps, telemetry: AgentTelemetry | undefined, role: string, attempt: AssistantMessage): void {
	deps.costGate?.record(attempt.usage.cost.total);
	deps.onUsage?.({
		purpose: deps.purpose,
		role,
		api: attempt.api,
		provider: attempt.provider,
		model: attempt.model,
		usage: attempt.usage,
		stopReason: attempt.stopReason,
		...(attempt.errorMessage === undefined ? {} : { errorMessage: attempt.errorMessage }),
		...(attempt.duration === undefined ? {} : { duration: attempt.duration }),
	});
	recordJudgmentTelemetry(telemetry, {
		provider: attempt.provider,
		model: attempt.model,
		purpose: deps.purpose,
		usage: attempt.usage,
		stopReason: attempt.stopReason,
		...(attempt.errorMessage === undefined ? {} : { errorMessage: attempt.errorMessage }),
		startTime: attempt.timestamp,
	}).catch((error: unknown) => logger.warn("judgment telemetry failed", { error: String(error) }));
}
// @upstream-end

// @upstream adapted @oh-my-pi/pi-coding-agent@19.4.0 src/judgment/index.ts#ChainJudge.#withCandidate
// Runs prompted chat candidates for an explicit override role or smol fallback without falling back after a native judge failure.
async function judgeWithChat<Q extends Questions>(
	deps: JudgeDeps,
	telemetry: AgentTelemetry | undefined,
	models: readonly RoleModel[],
	request: JudgmentRequest<Q>,
	options: JudgeOptions,
): Promise<JudgmentResult<Q>> {
	const { registry, sessionId } = deps;
	const signal = options.signal;
	const rejections = rejectionsOf(registry);
	const skipped: string[] = [];
	let lastFailure: string | undefined;
	for (const { role, model } of models) {
		if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new AIError.AbortError("judgment aborted");
		const identity = formatModelStringWithRouting(model);
		const rejection = rejections.get(identity);
		if (rejection !== undefined) {
			if (rejection.until > Date.now()) {
				skipped.push(`${identity} ${rejection.reason} recently`);
				continue;
			}
			rejections.delete(identity);
		}
		deps.costGate?.admit();
		let attemptStatus: number | undefined;
		let attemptErrorMessage: string | undefined;
		try {
			if (!(await registry.getApiKey(model, sessionId, { signal }))) {
				lastFailure = `no API key for ${modelLabel(model)}`;
				continue;
			}
			const apiKey = registry.resolver(model, sessionId);
			const metadata = deps.metadataResolver?.(model.provider);
			const backend = chatTextBackend(model, {
				apiKey,
				sessionId,
				metadata,
				onAttempt: (attempt) => {
					attemptStatus = attempt.stopReason === "error" ? attempt.errorStatus : undefined;
					attemptErrorMessage = attempt.stopReason === "error" ? attempt.errorMessage : undefined;
					reportAttempt(deps, telemetry, role, attempt);
				},
			});
			return await new TextJudge(backend).judge(request, options);
		} catch (error) {
			if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new AIError.AbortError("judgment aborted");
			if (isAbortOrTimeout(error)) throw error;
			lastFailure = error instanceof Error ? error.message : String(error);
			const rejected = rejectionOf(error, attemptStatus, attemptErrorMessage);
			if (rejected !== undefined) {
				rejections.set(identity, { until: Date.now() + rejected.cooldownMs, reason: rejected.reason });
			}
			logger.warn("judgment prompted candidate failed", {
				role,
				candidate: modelLabel(model),
				status: attemptStatus ?? AIError.status(error),
				error: lastFailure,
				skippedForMs: rejected === undefined ? undefined : Number.isFinite(rejected.cooldownMs) ? rejected.cooldownMs : "session",
			});
		}
	}
	const roles = [...new Set(models.map((entry) => entry.role))].map((role) => `@${role}`).join(", ");
	const failures = lastFailure === undefined ? skipped : [lastFailure, ...skipped];
	throw new Error(`judgment: every prompted candidate of ${roles} failed: ${failures.join("; ") || "unknown error"}`);
}
// @upstream-end

function chatJudge(deps: JudgeDeps, label: string, models: readonly RoleModel[]): Judge {
	const telemetry = resolveTelemetry(deps.telemetry, deps.sessionId);
	return {
		label,
		judge: <Q extends Questions>(request: JudgmentRequest<Q>, options: JudgeOptions = {}) =>
			judgeWithChat(deps, telemetry, models, request, options),
	};
}

export function openSharedJudge(ctx: ExtensionContext, options: SharedJudgeOptions): SharedJudgeOpen {
	const session = findLiveSession(ctx);
	if (session === undefined) return { kind: "inactive" };
	const baseDeps: JudgeDeps = {
		settings: session.settings,
		registry: session.modelRegistry,
		sessionId: session.sessionId,
		metadataResolver: (provider) => session.agent.metadataForProvider(provider),
		purpose: options.purpose,
		onUsage: journalJudgmentUsage(session.sessionManager),
		telemetry: session.agent.telemetry,
		cache: sharedJudgmentCache(),
		costGate: session.costGate,
	};

	if (options.overrideRole !== undefined) {
		const role = normalizeRoleName(options.overrideRole);
		const bound = resolveOnlineRoleModels(ctx, [role], { settings: session.settings });
		if (bound.length > 0) {
			const prompted = allowedChatJudgeCandidates(bound, session.settings, session.model);
			if (prompted.length === 0) return { kind: "inactive" };
			return { kind: "ready", source: "override", judge: chatJudge(baseDeps, `@${role}`, prompted) };
		}
	}

	const restricted = cfgNoJudge.get(session.settings) || cfgOffline.get(session.settings);
	const rawHostJudge = resolveRoleChain(
		"judge",
		session.settings,
		roleCandidatePool("judge", session.settings, session.modelRegistry),
	).filter((candidate) => candidate.explicit || kindOf(candidate) !== "online");
	const allowedHostJudge = restricted
		? session.model?.provider === undefined
			? []
			: rawHostJudge.filter((candidate) => candidate.model.provider === session.model?.provider)
		: rawHostJudge;
	if (allowedHostJudge.length > 0) {
		const hostChain = resolveJudge({
			...baseDeps,
			...(restricted || options.includeSessionFallback === true ? { sessionModel: session.model } : {}),
		});
		if (hostChain.primaryModel() !== undefined) {
			return {
				kind: "ready",
				source: "host-judge",
				judge: {
					label: hostChain.label,
					judge: <Q extends Questions>(request: JudgmentRequest<Q>, judgeOptions: JudgeOptions = {}) =>
						hostChain.judge(request, judgeOptions),
				},
			};
		}
	}

	if (options.fallbackToSmol !== false) {
		const smol = resolveOnlineRoleModels(ctx, ["tiny", "smol"], { settings: session.settings });
		const prompted = allowedChatJudgeCandidates(smol, session.settings, session.model);
		if (prompted.length > 0) {
			return { kind: "ready", source: "smol-fallback", judge: chatJudge(baseDeps, "@smol", prompted) };
		}
	}

	if (options.includeSessionFallback === true && session.model !== undefined) {
		return {
			kind: "ready",
			source: "session-fallback",
			judge: chatJudge(baseDeps, "@session", [{ role: "session", model: session.model, level: undefined }]),
		};
	}

	return { kind: "inactive" };
}
