import { afterEach, beforeEach } from "bun:test";
import { tmpdir } from "node:os";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import {
	type BeforeAgentStartEvent,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolInfo,
	type ToolResultEvent,
	type ToolResultEventResult,
	type TurnStartEvent,
	z,
} from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { stubExtensionApi, stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import { clearToolTopics } from "../agent/extensions/_shared/omomp-shared/internal-url.ts";
import toolTopics from "../agent/extensions/tool-topics/index.ts";
import { loggerOf, MAIN_AGENT, promptSession, sessionManagerOf } from "./host-fixtures.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

type Handlers = Map<string, Handler[]>;

const toolResultOutput = z.object({ additionalContext: z.string() });

const beforeAgentStartOutput = z.object({ systemPrompt: z.array(z.string()) });

type DeliveredEntry = Extract<SessionEntry, { type: "message" }>;

type NativeTool = Pick<AgentTool, "docTopics">;

type DocTopics = Readonly<Record<string, string>>;

export type NativeTools = Readonly<Record<string, DocTopics>>;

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
	sessionStart(): Promise<void>;
	beforeAgentStart(systemPrompt: readonly string[]): Promise<readonly string[] | undefined>;
	rewrittenPrompt(systemPrompt: readonly string[]): Promise<readonly string[] | undefined>;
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

async function emit(handlers: Handlers, name: string, event: unknown, ctx: ExtensionContext): Promise<unknown[]> {
	const results: unknown[] = [];
	for (const handler of handlers.get(name) ?? []) {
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
	const handlers: Handlers = new Map();
	const entries: DeliveredEntry[] = [];
	const warnings: LoggedWarning[] = [];
	let toolCalls = 0;
	let turns = 0;

	const pi = stubExtensionApi({
		events: new EventBus(),
		on<F extends Handler>(event: string, handler: F) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		logger: loggerOf({
			warn: (message, meta) => {
				warnings.push({ message, meta });
			},
		}),
		getAllTools: (): ToolInfo[] => activeTools.map(toolInfo),
		getActiveTools: (): string[] => [...activeTools],
	});

	const cwd = tmpdir();
	const sessionManager = sessionManagerOf(cwd, {
		getLeafId: () => entries.at(-1)?.id ?? null,
		getEntry: (id) => entries.find((entry) => entry.id === id),
		...(sessionId === undefined ? {} : { getSessionId: () => sessionId }),
	});
	const ctx = stubExtensionContext({
		cwd,
		hasUI: false,
		agent: { ...MAIN_AGENT, id: agentId },
		model: undefined,
		sessionManager,
	});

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
		return result === undefined ? undefined : toolResultOutput.parse(result);
	}

	async function completeTurn(result: ToolResultEventResult | undefined): Promise<void> {
		turns += 1;
		const event: TurnStartEvent = { type: "turn_start", turnIndex: turns, timestamp: 0 };
		await emit(handlers, "turn_start", event, ctx);
		if (result?.additionalContext === undefined) return;
		entries.push(deliveredEntry(`entry-${entries.length}`, entries.at(-1)?.id ?? null, result.additionalContext));
	}

	async function beforeAgentStart(systemPrompt: readonly string[]): Promise<readonly string[] | undefined> {
		const event: BeforeAgentStartEvent = { type: "before_agent_start", reason: "prompt", prompt: "", systemPrompt: [...systemPrompt] };
		const [result] = await emit(handlers, "before_agent_start", event, ctx);
		return result === undefined ? undefined : beforeAgentStartOutput.parse(result).systemPrompt;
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
		async sessionStart() {
			await emit(handlers, "session_start", { type: "session_start" }, ctx);
		},
		beforeAgentStart,
		async rewrittenPrompt(systemPrompt) {
			const registry = AgentRegistry.global();
			const session = promptSession(sessionManager, systemPrompt);
			registry.register({ id: agentId, displayName: agentId, kind: "main", status: "running", session, sessionFile: null });
			try {
				return await beforeAgentStart(systemPrompt);
			} finally {
				registry.unregister(agentId);
			}
		},
	};
}

export function loadToolTopics(options?: ToolTopicsHostOptions): ToolTopicsHost {
	const host = createToolTopicsHost(options);
	toolTopics(host.pi);
	return host;
}

function lookupNativeTool(tools: NativeTools): (name: string) => NativeTool | undefined {
	const built = new Map<string, NativeTool>();
	return (name) => {
		const topics = Object.hasOwn(tools, name) ? tools[name] : undefined;
		if (topics === undefined) return undefined;
		const existing = built.get(name);
		if (existing !== undefined) return existing;
		const tool: NativeTool = { docTopics: () => topics };
		built.set(name, tool);
		return tool;
	};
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
