import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	completeSimple,
	type Effort,
	type Model,
	streamSimple,
} from "@oh-my-pi/pi-ai";
import type { Settings } from "@oh-my-pi/pi-coding-agent";
import {
	findLiveSession,
	type ModelPolicyContext,
	type ModelSlot,
	modelLabel,
	type RoleModel,
	reasoningOptionsFor,
	resolveExplicitRoleChain,
	resolveModelSlot,
} from "./model-policy.ts";

export interface SharedCompletionRequest<T = string> {
	readonly slot: ModelSlot;
	readonly systemPrompt: string;
	readonly prompt: string;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
	readonly defaultEffort?: Effort;
	readonly maxTokens?: number;
	readonly settings?: Settings;
	readonly parse?: (text: string) => T | undefined;
}

export interface SharedCompletionFailure {
	readonly model: string;
	readonly reason: string;
}

export type SharedCompletionResult<T = string> =
	| {
			readonly kind: "ok";
			readonly value: T;
			readonly text: string;
			readonly model: string;
			readonly role: string;
			readonly failures: readonly SharedCompletionFailure[];
	  }
	| { readonly kind: "no-model" }
	| { readonly kind: "deadline" }
	| { readonly kind: "cancelled" }
	| { readonly kind: "all-failed"; readonly failures: readonly SharedCompletionFailure[] }
	| { readonly kind: "error"; readonly error: string };

export interface SharedStreamRequest {
	readonly slot: ModelSlot;
	readonly systemPrompt: string;
	readonly prompt: string;
	readonly signal?: AbortSignal;
	readonly defaultEffort?: Effort;
	readonly maxTokens?: number;
	readonly settings?: Settings;
	readonly discover?: (providers: readonly string[]) => Promise<void>;
}

export type SharedStreamResult =
	| {
			readonly kind: "ok";
			readonly events: AssistantMessageEventStream;
			readonly model: Model<Api>;
			readonly role: string;
	  }
	| { readonly kind: "no-model" }
	| { readonly kind: "cancelled" }
	| { readonly kind: "all-failed"; readonly failures: readonly SharedCompletionFailure[] }
	| { readonly kind: "error"; readonly error: string };

function textOf(content: AssistantMessage["content"]): string {
	return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function combinedSignal(
	timeoutMs: number | undefined,
	cancel: AbortSignal | undefined,
): {
	readonly signal: AbortSignal | undefined;
	readonly deadline: AbortSignal | undefined;
} {
	const deadline = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
	if (deadline === undefined) return { signal: cancel, deadline: undefined };
	if (cancel === undefined) return { signal: deadline, deadline };
	return { signal: AbortSignal.any([cancel, deadline]), deadline };
}

function stopState(cancel: AbortSignal | undefined, deadline: AbortSignal | undefined): "cancelled" | "deadline" | null {
	if (cancel?.aborted) return "cancelled";
	if (deadline?.aborted) return "deadline";
	return null;
}

async function resolveCandidates(
	ctx: ModelPolicyContext,
	slot: ModelSlot,
	settings: Settings | undefined,
	discover?: (providers: readonly string[]) => Promise<void>,
): Promise<RoleModel[]> {
	if (slot.kind === "explicit-role" && discover !== undefined) {
		return resolveExplicitRoleChain(ctx, slot.role, { settings, discover });
	}
	return resolveModelSlot(ctx, slot, { settings });
}

export async function runSharedCompletion<T = string>(
	ctx: ModelPolicyContext,
	request: SharedCompletionRequest<T>,
): Promise<SharedCompletionResult<T>> {
	const { signal, deadline } = combinedSignal(request.timeoutMs, request.signal);
	const halted = stopState(request.signal, deadline);
	if (halted !== null) return { kind: halted };

	const session = findLiveSession(ctx);
	const settings = request.settings ?? session?.settings;
	const sessionId = session?.sessionId ?? ctx.sessionManager.getSessionId();
	const failures: SharedCompletionFailure[] = [];

	try {
		const candidates = await resolveCandidates(ctx, request.slot, settings);
		if (candidates.length === 0) return { kind: "no-model" };

		for (const candidate of candidates) {
			const stopped = stopState(request.signal, deadline);
			if (stopped !== null) return { kind: stopped };
			const label = modelLabel(candidate.model);
			try {
				const key = await ctx.modelRegistry.getApiKey(candidate.model, sessionId, { signal });
				if (!key) {
					failures.push({ model: label, reason: "no credentials" });
					continue;
				}
				const apiKey = ctx.modelRegistry.resolver(candidate.model, sessionId);
				const reasoning = reasoningOptionsFor(candidate.level, request.defaultEffort);
				const maxTokens =
					request.maxTokens === undefined ? undefined : Math.min(request.maxTokens, candidate.model.maxTokens ?? request.maxTokens);
				const reply = await completeSimple(
					candidate.model,
					{
						systemPrompt: [request.systemPrompt],
						messages: [{ role: "user", content: request.prompt, timestamp: Date.now() }],
					},
					{
						apiKey,
						signal,
						...reasoning,
						...(maxTokens === undefined ? {} : { maxTokens }),
					},
				);
				if (reply.stopReason === "aborted") {
					const postStop = stopState(request.signal, deadline);
					if (postStop !== null) return { kind: postStop };
					failures.push({ model: label, reason: "aborted" });
					continue;
				}
				if (reply.stopReason === "error") {
					failures.push({ model: label, reason: reply.errorMessage ?? "provider error" });
					continue;
				}
				const text = textOf(reply.content);
				if (request.parse === undefined) {
					// SAFETY: When request.parse is omitted, callers use the default T = string.
					return { kind: "ok", value: text as unknown as T, text, model: label, role: candidate.role, failures };
				}
				const parsed = request.parse(text);
				if (parsed === undefined) {
					failures.push({ model: label, reason: "unparseable answer" });
					continue;
				}
				return { kind: "ok", value: parsed, text, model: label, role: candidate.role, failures };
			} catch (error) {
				const postStop = stopState(request.signal, deadline);
				if (postStop !== null) return { kind: postStop };
				failures.push({ model: label, reason: errorText(error) });
			}
		}
		return { kind: "all-failed", failures };
	} catch (error) {
		const postStop = stopState(request.signal, deadline);
		if (postStop !== null) return { kind: postStop };
		return { kind: "error", error: errorText(error) };
	}
}

export async function streamSharedCompletion(ctx: ModelPolicyContext, request: SharedStreamRequest): Promise<SharedStreamResult> {
	if (request.signal?.aborted) return { kind: "cancelled" };
	const session = findLiveSession(ctx);
	const settings = request.settings ?? session?.settings;
	const sessionId = session?.sessionId ?? ctx.sessionManager.getSessionId();
	const failures: SharedCompletionFailure[] = [];

	try {
		const candidates = await resolveCandidates(ctx, request.slot, settings, request.discover);
		if (candidates.length === 0) return { kind: "no-model" };

		for (const candidate of candidates) {
			if (request.signal?.aborted) return { kind: "cancelled" };
			const label = modelLabel(candidate.model);
			try {
				const key = await ctx.modelRegistry.getApiKey(candidate.model, sessionId, { signal: request.signal });
				if (!key) {
					failures.push({ model: label, reason: "no credentials" });
					continue;
				}
				const apiKey = ctx.modelRegistry.resolver(candidate.model, sessionId);
				const reasoning = reasoningOptionsFor(candidate.level, request.defaultEffort);
				const maxTokens =
					request.maxTokens === undefined ? undefined : Math.min(request.maxTokens, candidate.model.maxTokens ?? request.maxTokens);
				const events = streamSimple(
					candidate.model,
					{
						systemPrompt: [request.systemPrompt],
						messages: [{ role: "user", content: request.prompt, timestamp: Date.now() }],
					},
					{
						apiKey,
						signal: request.signal,
						...reasoning,
						...(maxTokens === undefined ? {} : { maxTokens }),
					},
				);
				return { kind: "ok", events, model: candidate.model, role: candidate.role };
			} catch (error) {
				if (request.signal?.aborted) return { kind: "cancelled" };
				failures.push({ model: label, reason: errorText(error) });
			}
		}
		return { kind: "all-failed", failures };
	} catch (error) {
		if (request.signal?.aborted) return { kind: "cancelled" };
		return { kind: "error", error: errorText(error) };
	}
}
