import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	type ExtensionContext,
	type Settings,
	type ToolDefinition,
} from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { findLiveSession, type ModelSlot, modelLabel, resolveModelSlot, type ThinkingChoice } from "./model-policy.ts";
import { omompTool } from "./tool-entry.ts";

type CreateOptions = Parameters<typeof createAgentSession>[0];
type PreparedExtension = NonNullable<NonNullable<CreateOptions>["preloadedPreparedExtensions"]>[number];

export type IsolatedAgentHook = NonNullable<PreparedExtension["factory"]>;

export interface IsolatedAgentSpec {
	readonly agentId: string;
	readonly slot: ModelSlot;
	readonly cwd?: string;
	readonly agentDir?: string;
	readonly settings?: Settings;
	readonly systemPrompt?: string | string[] | ((defaultPrompt: string[]) => string | string[]);
	readonly appendSystemPrompt?: string;
	readonly toolNames?: readonly string[];
	readonly customTools?: readonly ToolDefinition[];
	readonly allowRestrictedCustomTools?: boolean;
	readonly hooks?: readonly IsolatedAgentHook[];
	readonly preparedExtensions?: readonly PreparedExtension[];
	readonly defaultThinkingLevel?: ThinkingChoice;
	readonly isolatedRegistry?: boolean;
	readonly noContextFiles?: boolean;
}

export type IsolatedAgentResult =
	| { readonly kind: "text"; readonly text: string; readonly model: string }
	| { readonly kind: "no-model" }
	| { readonly kind: "canceled" }
	| { readonly kind: "provider-error"; readonly message: string }
	| { readonly kind: "failed"; readonly message: string };

export interface IsolatedAgentHandle {
	readonly session: AgentSession;
	readonly model: Model<Api>;
	readonly role: string;
	prompt(text: string, options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number }): Promise<IsolatedAgentResult>;
	dispose(): Promise<void>;
}

export type OpenIsolatedAgentResult =
	| { readonly kind: "ok"; readonly agent: IsolatedAgentHandle }
	| { readonly kind: "no-model" }
	| { readonly kind: "failed"; readonly message: string };

type FinalAnswer = {
	readonly stopReason: AssistantMessage["stopReason"] | undefined;
	readonly errorMessage: string;
	readonly text: string;
};

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function assistantText(message: AssistantMessage): string {
	return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

function finalAnswer(messages: readonly AgentMessage[]): FinalAnswer {
	const last = messages.findLast((message): message is AssistantMessage => message.role === "assistant");
	return {
		stopReason: last?.stopReason,
		errorMessage: last?.errorMessage ?? "",
		text: last === undefined ? "" : assistantText(last),
	};
}

function promptSignal(signal: AbortSignal | undefined, timeoutMs: number | undefined): AbortSignal | undefined {
	const timeout = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
	if (timeout === undefined) return signal;
	if (signal === undefined) return timeout;
	return AbortSignal.any([signal, timeout]);
}

async function runTurn(
	session: AgentSession,
	model: Model<Api>,
	text: string,
	options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
): Promise<IsolatedAgentResult> {
	const signal = promptSignal(options?.signal, options?.timeoutMs);
	if (signal?.aborted) return { kind: "canceled" };

	let partial = "";
	const final: { answer: FinalAnswer | null } = { answer: null };
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "message_update") {
			const update = event.assistantMessageEvent;
			if (update.type === "text_delta") partial += update.delta;
		} else if (event.type === "agent_end") {
			final.answer = finalAnswer(event.messages);
		}
	});

	const { promise: aborted, resolve: resolveAborted } = Promise.withResolvers<"canceled">();
	const onAbort = (): void => {
		void session.abort();
		resolveAborted("canceled");
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	try {
		const run = session.prompt(text).then(
			() => "done" as const,
			(error: unknown) => ({ error }),
		);
		const outcome = await Promise.race([run, aborted]);
		if (outcome === "canceled") return { kind: "canceled" };
		if (outcome !== "done") return { kind: "failed", message: errorText(outcome.error) };
	} finally {
		signal?.removeEventListener("abort", onAbort);
		unsubscribe();
	}

	const answer = final.answer;
	if (answer !== null && answer.stopReason === "error") {
		return { kind: "provider-error", message: answer.errorMessage };
	}
	return {
		kind: "text",
		text: (answer === null ? "" : answer.text.trim()) || partial.trim(),
		model: modelLabel(model),
	};
}

export async function openIsolatedAgent(ctx: ExtensionContext, spec: IsolatedAgentSpec): Promise<OpenIsolatedAgentResult> {
	const host = findLiveSession(ctx);
	const settings = spec.settings ?? host?.settings;
	const chosen = resolveModelSlot(ctx, spec.slot, { settings })[0];
	if (chosen === undefined) return { kind: "no-model" };

	const cwd = spec.cwd ?? ctx.cwd;
	const inlineExtensions: PreparedExtension[] = (spec.hooks ?? []).map((factory, index) => ({
		path: `<inline-${index}>`,
		resolvedPath: `<inline-${index}>`,
		factory,
		error: null,
	}));
	const preloadedPreparedExtensions = [...(spec.preparedExtensions ?? []), ...inlineExtensions];
	const thinkingLevel = chosen.level ?? spec.defaultThinkingLevel;

	let session: AgentSession;
	try {
		const createOptions: NonNullable<CreateOptions> = {
			cwd,
			...(spec.agentDir === undefined ? {} : { agentDir: spec.agentDir }),
			...(settings === undefined ? {} : { settings }),
			modelRegistry: ctx.modelRegistry,
			model: chosen.model,
			...(thinkingLevel === undefined ? {} : { thinkingLevel }),
			...(host?.costGate === undefined ? {} : { costGate: host.costGate }),
			...(spec.systemPrompt === undefined ? {} : { systemPrompt: spec.systemPrompt }),
			...(spec.appendSystemPrompt === undefined ? {} : { appendSystemPrompt: spec.appendSystemPrompt }),
			sessionManager: SessionManager.inMemory(cwd),
			toolNames: [...(spec.toolNames ?? [])],
			restrictToolNames: true,
			...(spec.allowRestrictedCustomTools === undefined ? {} : { allowRestrictedCustomTools: spec.allowRestrictedCustomTools }),
			...(spec.customTools !== undefined && spec.customTools.length > 0 ? { customTools: [] } : {}),
			cacheWarming: "off",
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			taskDepth: 1,
			agentId: spec.agentId,
			...(spec.isolatedRegistry === true
				? {
						bindProcessState: false,
						agentRegistry: new AgentRegistry(),
					}
				: {}),
			...(spec.noContextFiles === true
				? {
						skipPythonPreflight: true,
						skills: [],
						rules: [],
						contextFiles: [],
						noContextFiles: true,
						promptTemplates: [],
						slashCommands: [],
					}
				: {}),
			preloadedPreparedExtensions,
		};
		if (spec.customTools !== undefined && createOptions.customTools !== undefined) {
			for (const tool of spec.customTools) createOptions.customTools.push(omompTool(tool));
		}
		({ session } = await createAgentSession(createOptions));
	} catch (error) {
		return { kind: "failed", message: errorText(error) };
	}

	return {
		kind: "ok",
		agent: {
			session,
			model: chosen.model,
			role: chosen.role,
			prompt: (text, options) => runTurn(session, chosen.model, text, options),
			dispose: async () => {
				await session.dispose().catch(() => undefined);
			},
		},
	};
}

export async function runIsolatedAgent(
	ctx: ExtensionContext,
	spec: IsolatedAgentSpec & { readonly prompt: string; readonly signal?: AbortSignal; readonly timeoutMs?: number },
): Promise<IsolatedAgentResult> {
	if (spec.signal?.aborted) return { kind: "canceled" };
	const opened = await openIsolatedAgent(ctx, spec);
	if (opened.kind !== "ok") return opened;
	if (spec.signal?.aborted) {
		await opened.agent.dispose();
		return { kind: "canceled" };
	}
	try {
		return await opened.agent.prompt(spec.prompt, { signal: spec.signal, timeoutMs: spec.timeoutMs });
	} finally {
		await opened.agent.dispose();
	}
}
