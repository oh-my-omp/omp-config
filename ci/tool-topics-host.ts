import { afterEach, beforeEach } from "bun:test";
import { tmpdir } from "node:os";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	ReadonlySessionManager,
	ToolInfo,
	ToolResultEvent,
	ToolResultEventResult,
	TurnStartEvent,
} from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter, type ResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { clearToolTopics } from "../agent/extensions/_shared/omomp-shared/internal-url.ts";
import toolTopics from "../agent/extensions/tool-topics/index.ts";

interface HostEvents {
	readonly tool_result: { readonly event: ToolResultEvent; readonly result: ToolResultEventResult };
	readonly before_agent_start: { readonly event: BeforeAgentStartEvent; readonly result: BeforeAgentStartEventResult };
	readonly turn_start: { readonly event: TurnStartEvent; readonly result: undefined };
}

type HostEventName = keyof HostEvents;

type HostHandler<K extends HostEventName> = ExtensionHandler<HostEvents[K]["event"], HostEvents[K]["result"]>;

type HostHandlers = { [K in HostEventName]: HostHandler<K>[] };

type DeliveredEntry = Extract<SessionEntry, { type: "message" }>;

type NativeTool = Pick<AgentTool, "docTopics">;

type DocTopics = Readonly<Record<string, string>>;

export type NativeTools = Readonly<Record<string, DocTopics>>;

export type ToolSessionRef = NonNullable<ResolveContext["session"]>;

export interface LoggedWarning {
	readonly message: string;
	readonly meta: unknown;
}

export interface ToolCall {
	readonly toolName: string;
	readonly text: string;
	readonly input?: Record<string, unknown>;
	readonly isError?: boolean;
}

export interface ToolTopicsHostOptions {
	readonly sessionId?: string;
	readonly agentId?: string;
	readonly activeTools?: readonly string[];
}

export interface ToolTopicsHost {
	readonly pi: ExtensionAPI;
	readonly warnings: readonly LoggedWarning[];
	toolResult(call: ToolCall): Promise<ToolResultEventResult | undefined>;
	completeTurn(result: ToolResultEventResult | undefined): Promise<void>;
	fire(call: ToolCall): Promise<string[]>;
	runTurn(call: ToolCall): Promise<string[]>;
	beforeAgentStart(systemPrompt: readonly string[]): Promise<readonly string[] | undefined>;
}

const INJECTED_TOPIC = /<tool-topic-injection rule="[^"]*" topic="([^"]+)">/g;

function resetProcessState(): void {
	clearToolTopics();
	InternalUrlRouter.resetForTests();
}

export function isolateToolTopicsState(): void {
	beforeEach(resetProcessState);
	afterEach(resetProcessState);
}

export function injectedTopics(result: ToolResultEventResult | undefined): string[] {
	return [...(result?.additionalContext ?? "").matchAll(INJECTED_TOPIC)].map((match) => match[1] ?? "");
}

async function emit<K extends HostEventName>(
	handlers: HostHandlers,
	name: K,
	event: HostEvents[K]["event"],
	ctx: ExtensionContext,
): Promise<HostEvents[K]["result"][]> {
	const results: HostEvents[K]["result"][] = [];
	for (const handler of handlers[name]) {
		const result = await handler(event, ctx);
		if (result !== undefined) results.push(result);
	}
	return results;
}

function toolInfo(name: string): ToolInfo {
	return {
		name,
		description: "",
		parameters: {},
		sourceInfo: { path: "<builtin>", source: "builtin", scope: "user", origin: "top-level" },
	};
}

function deliveredEntry(id: string, parentId: string | null, text: string): DeliveredEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: new Date(0).toISOString(),
		message: { role: "developer", content: [{ type: "text", text }], timestamp: 0 },
	};
}

export function createToolTopicsHost(options: ToolTopicsHostOptions = {}): ToolTopicsHost {
	const { sessionId, agentId = "Main", activeTools = [] } = options;
	const handlers: HostHandlers = { tool_result: [], before_agent_start: [], turn_start: [] };
	const entries: DeliveredEntry[] = [];
	const warnings: LoggedWarning[] = [];
	let toolCalls = 0;
	let turns = 0;

	function on<K extends HostEventName>(event: K, handler: HostHandler<K>): void {
		handlers[event].push(handler);
	}

	const logger: Pick<ExtensionAPI["logger"], "warn" | "info" | "error"> = {
		warn: (message, meta) => {
			warnings.push({ message, meta });
		},
		info: () => {},
		error: () => {},
	};
	const piMembers = {
		on,
		logger,
		getAllTools: (): ToolInfo[] => activeTools.map(toolInfo),
		getActiveTools: (): string[] => [...activeTools],
	};
	// SAFETY: tool-topics reads only on, logger.warn/info/error, getAllTools and getActiveTools from the extension API
	const pi = piMembers as unknown as ExtensionAPI;

	const sessionManager: Pick<ReadonlySessionManager, "getLeafId" | "getEntry"> & Partial<Pick<ReadonlySessionManager, "getSessionId">> = {
		getLeafId: () => entries.at(-1)?.id ?? null,
		getEntry: (id) => entries.find((entry) => entry.id === id),
		...(sessionId === undefined ? {} : { getSessionId: () => sessionId }),
	};
	const agent: ExtensionContext["agent"] = { kind: "main", id: agentId, name: "main", depth: 0 };
	const ctxMembers = { cwd: tmpdir(), hasUI: false, agent, sessionManager };
	// SAFETY: tool-topics reads only cwd, hasUI, agent.kind, agent.id and sessionManager.getLeafId/getEntry/getSessionId/getSessionFile from the context
	const ctx = ctxMembers as unknown as ExtensionContext;

	async function toolResult({ toolName, text, input = {}, isError = false }: ToolCall): Promise<ToolResultEventResult | undefined> {
		toolCalls += 1;
		const event: ToolResultEvent = {
			type: "tool_result",
			toolCallId: `call-${toolCalls}`,
			toolName,
			input,
			content: [{ type: "text", text }],
			isError,
			details: undefined,
		};
		const [result] = await emit(handlers, "tool_result", event, ctx);
		return result;
	}

	async function completeTurn(result: ToolResultEventResult | undefined): Promise<void> {
		turns += 1;
		await emit(handlers, "turn_start", { type: "turn_start", turnIndex: turns, timestamp: 0 }, ctx);
		if (result?.additionalContext === undefined) return;
		entries.push(deliveredEntry(`entry-${entries.length}`, entries.at(-1)?.id ?? null, result.additionalContext));
	}

	return {
		pi,
		warnings,
		toolResult,
		completeTurn,
		async fire(call) {
			return injectedTopics(await toolResult(call));
		},
		async runTurn(call) {
			const result = await toolResult(call);
			await completeTurn(result);
			return injectedTopics(result);
		},
		async beforeAgentStart(systemPrompt) {
			const event: BeforeAgentStartEvent = { type: "before_agent_start", reason: "prompt", prompt: "", systemPrompt: [...systemPrompt] };
			const [result] = await emit(handlers, "before_agent_start", event, ctx);
			return result?.systemPrompt;
		},
	};
}

export function loadToolTopics(options?: ToolTopicsHostOptions): ToolTopicsHost {
	const host = createToolTopicsHost(options);
	toolTopics(host.pi);
	return host;
}

function lookupNativeTool(tools: NativeTools): (name: string) => NativeTool | undefined {
	return (name) => {
		const topics = Object.hasOwn(tools, name) ? tools[name] : undefined;
		return topics === undefined ? undefined : { docTopics: () => topics };
	};
}

export function toolSession(tools: NativeTools): ToolSessionRef {
	const members = { getToolByName: lookupNativeTool(tools) };
	// SAFETY: the help:// handler and tool-topics read only getToolByName from a tool session
	return members as unknown as ToolSessionRef;
}

export async function withRegisteredSession<T>(
	registration: { readonly id: string; readonly sessionId: string; readonly tools: NativeTools },
	body: () => Promise<T>,
): Promise<T> {
	const members = { sessionManager: { getSessionId: () => registration.sessionId }, getToolByName: lookupNativeTool(registration.tools) };
	// SAFETY: tool-topics reads only sessionManager.getSessionId and getToolByName from a registered session
	const session = members as unknown as AgentSessionHandle;
	const registry = AgentRegistry.global();
	registry.register({ id: registration.id, displayName: registration.id, kind: "main", status: "running", session, sessionFile: null });
	try {
		return await body();
	} finally {
		registry.unregister(registration.id);
	}
}
