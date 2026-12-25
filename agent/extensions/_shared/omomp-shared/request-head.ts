import { type Agent, type WireTools, wireModelKey, wireToolsHash } from "@oh-my-pi/pi-agent-core";
import type { ToolChoice } from "@oh-my-pi/pi-ai";
import { carriesToolChanges } from "@oh-my-pi/pi-ai/utils/tool-carry";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { headHashes, type PersistedHead, type PersistedHeadData, persistedHeadOf } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { structuredPatchHunks } from "@oh-my-pi/pi-natives";
import { type CompactHostContext, deliverAfterCompaction, getSharedCompactCoordinator, sessionOf } from "./compact-handoff.ts";
import { createDeltaStream, type Delta, type DeltaStream, hasEffectiveBlock } from "./context-delta.ts";

export const REQUEST_HEAD_SYMBOL = Symbol.for("omomp.shared.requestHead");
export const REQUEST_HEAD_REVISION = 2;
export const REQUEST_HEAD_SOURCE = "omomp.shared/request-head";
export const SENT_HEAD_ENTRY = "omomp.shared/sent-head";

type Blocks = readonly string[];
type Tools = WireTools["tools"];
type Tool = Tools[number];

export type PromptRewrite = (ctx: ExtensionContext, blocks: Blocks) => Blocks | Promise<Blocks>;

interface SentHeadData extends PersistedHeadData {
	readonly sessionId: string;
	readonly read: string[];
}

interface SentHead {
	readonly head: PersistedHead;
	readonly sessionId: string;
	readonly read: Blocks;
}

type Lineage = { readonly kind: "own"; readonly kept: SentHead | undefined } | { readonly kind: "continued"; readonly source: SentHead };

interface Intended {
	readonly base: Blocks;
	readonly model: ExtensionContext["model"];
	readonly blocks: Blocks;
}

interface Edit {
	readonly original: string;
	readonly replacement: string;
}

interface Offered {
	readonly hostBase: Blocks;
	readonly prompt: Blocks;
}

interface LaterRewrite {
	readonly from: Blocks;
	readonly to: Blocks;
}

interface SessionHead {
	readonly deltas: DeltaStream;
	offered: Offered | undefined;
	returned: { readonly prompt: Blocks; readonly rewritten: Blocks } | undefined;
	later: LaterRewrite | undefined;
	intended: Intended | undefined;
	told: Blocks | undefined;
	continuedDelta: Delta | undefined;
	dispatched: { readonly systemPrompt: string[]; readonly wire: WireTools | undefined } | undefined;
	request: "awaited" | "recorded";
	detach: (() => void) | undefined;
}

interface HostRewrites {
	readonly rewrites: Map<string, PromptRewrite>;
	attached: boolean;
}

interface RequestHeadStore {
	readonly hosts: WeakMap<object, HostRewrites>;
	readonly sessions: WeakMap<object, SessionHead>;
	readonly choiceChecked: WeakSet<AgentSession>;
}

type Branch = Pick<ExtensionContext["sessionManager"], "getBranch">;

const PROMPT_PREAMBLE =
	"OMP's system prompt keeps the text an earlier request sent. In this session, read it with these edits, applied in the order listed:";
const TOOLS_PREAMBLE = "The tool list stays as an earlier request declared it. In this session, read it with these changes:";
const ENVIRONMENT = /<project-context>[\s\S]*?<\/project-context>/;

function sameBlocks(left: Blocks, right: Blocks): boolean {
	return left.length === right.length && left.every((block, index) => block === right[index]);
}

function hostKeyOf(pi: ExtensionAPI): object {
	return typeof pi.events === "object" && pi.events !== null ? pi.events : pi;
}

function sentHeadOf(data: unknown): SentHead | undefined {
	const head = persistedHeadOf(data);
	if (head === undefined || typeof data !== "object" || data === null) return undefined;
	const sessionId: unknown = Reflect.get(data, "sessionId");
	const read: unknown = Reflect.get(data, "read");
	if (typeof sessionId !== "string" || !Array.isArray(read) || !read.every((block) => typeof block === "string")) return undefined;
	return { head, sessionId, read };
}

function newestSentHead(session: Branch, accepts: (sent: SentHead) => boolean): SentHead | undefined {
	const branch = session.getBranch();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.type !== "custom" || entry.customType !== SENT_HEAD_ENTRY) continue;
		const sent = sentHeadOf(entry.data);
		if (sent !== undefined && accepts(sent)) return sent;
	}
	return undefined;
}

export function holdsSentHead(session: Branch): boolean {
	return newestSentHead(session, () => true) !== undefined;
}

function compactedSinceReply(ctx: ExtensionContext): boolean {
	const branch = ctx.sessionManager.getBranch();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.type === "compaction") return true;
		if (entry?.type === "message" && entry.message.role === "assistant") return false;
	}
	return false;
}

function prefixIsGone(ctx: ExtensionContext, session: AgentSession): boolean {
	if (compactedSinceReply(ctx)) return true;
	const status = session.getPromptCacheStatus();
	return status?.state === "cold" && status.reason?.kind !== "system-prompt" && status.reason?.kind !== "tools";
}

function lineageOf(ctx: ExtensionContext, session: AgentSession): Lineage {
	if (ctx.agent.kind !== "main") {
		const newest = newestSentHead(ctx.sessionManager, () => true);
		if (newest !== undefined && newest.sessionId !== ctx.sessionManager.getSessionId()) return { kind: "continued", source: newest };
	}
	if (ctx.model === undefined || prefixIsGone(ctx, session)) return { kind: "own", kept: undefined };
	const modelKey = wireModelKey(ctx.model);
	return { kind: "own", kept: newestSentHead(ctx.sessionManager, ({ head }) => head.modelKey === modelKey) };
}

export function continuedPrompt(source: Blocks, own: Blocks): Blocks {
	const environment = own.map((block) => ENVIRONMENT.exec(block)?.[0]).find((found) => found !== undefined) ?? "";
	const at = source.findIndex((block) => ENVIRONMENT.test(block));
	if (at < 0) return environment === "" ? source : [...source, environment];
	return source.map((block, index) => (index === at ? block.replace(ENVIRONMENT, () => environment) : block));
}

function textEdits(before: Blocks, after: Blocks): Edit[] {
	return structuredPatchHunks(before.join("\n\n"), after.join("\n\n"), 1).map((hunk) => {
		const original: string[] = [];
		const replacement: string[] = [];
		for (const line of hunk.lines) {
			const text = line.slice(1);
			if (line.startsWith("-") || line.startsWith(" ")) original.push(text);
			if (line.startsWith("+") || line.startsWith(" ")) replacement.push(text);
		}
		return { original: original.join("\n"), replacement: replacement.join("\n") };
	});
}

function renderEdit({ original, replacement }: Edit): string {
	const passage = `The passage\n<original>\n${original}\n</original>\n`;
	return replacement === ""
		? `${passage}does not apply in this session.`
		: `${passage}reads instead\n<replacement>\n${replacement}\n</replacement>`;
}

function declaration(tool: Tool): Blocks {
	return [tool.description, JSON.stringify(tool.parameters, null, 2)];
}

type Descriptions = ReadonlyMap<string, string>;

function toolChanges(declared: Tools, live: Tools, descriptions: Descriptions): string[] {
	const liveByName = new Map(live.map((tool) => [tool.name, tool]));
	const declaredNames = new Set(declared.map((tool) => tool.name));
	const changes: string[] = [];
	for (const tool of declared) {
		const now = liveByName.get(tool.name);
		if (now === undefined) changes.push(`Tool \`${tool.name}\` is not available; do not call it.`);
		else changes.push(...textEdits(declaration(tool), declaration(now)).map((edit) => `Tool \`${tool.name}\`: ${renderEdit(edit)}`));
	}
	for (const tool of live) {
		if (declaredNames.has(tool.name)) continue;
		const [declared, parameters] = declaration(tool);
		const description = declared || (descriptions.get(tool.name) ?? "");
		changes.push(
			`Tool \`${tool.name}\` is available although the list does not declare it. Call it by name like a declared tool.\n<description>\n${description}\n</description>\n<parameters>\n${parameters}\n</parameters>`,
		);
	}
	return changes;
}

export function headDelta(sent: Blocks, wanted: Blocks, declared: Tools, live: Tools, descriptions: Descriptions): Delta {
	const sections: string[] = [];
	if (!sameBlocks(sent, wanted)) {
		const edits = textEdits(sent, wanted);
		if (edits.length > 0) sections.push([PROMPT_PREAMBLE, ...edits.map(renderEdit)].join("\n\n"));
	}
	const changes = toolChanges(declared, live, descriptions);
	if (changes.length > 0) sections.push([TOOLS_PREAMBLE, ...changes].join("\n\n"));
	return sections.length === 0 ? { kind: "none" } : { kind: "text", body: sections.join("\n\n") };
}

function sameNames(left: Tools, right: Tools): boolean {
	const names = new Set(left.map((tool) => tool.name));
	return names.size === right.length && right.every((tool) => names.has(tool.name));
}

export function forcedToolName(choice: ToolChoice | undefined): string | undefined {
	if (choice === undefined || typeof choice === "string") return undefined;
	switch (choice.type) {
		case "tool":
			return choice.name;
		case "function":
			return "name" in choice ? choice.name : choice.function.name;
		case "computer":
			return undefined;
	}
}

interface Decision {
	readonly prompt: Blocks;
	readonly wanted: Blocks;
	readonly wire: WireTools | undefined;
	readonly delta: Delta;
}

export class SharedRequestHead {
	readonly revision: number = REQUEST_HEAD_REVISION;
	readonly store: RequestHeadStore;

	constructor(store: RequestHeadStore) {
		this.store = store;
	}

	hostRewrites(key: object): HostRewrites {
		let host = this.store.hosts.get(key);
		if (host === undefined) {
			host = { rewrites: new Map(), attached: false };
			this.store.hosts.set(key, host);
		}
		return host;
	}

	#stateOf(ctx: ExtensionContext): SessionHead {
		let state = this.store.sessions.get(ctx.sessionManager);
		if (state === undefined) {
			state = {
				deltas: createDeltaStream(REQUEST_HEAD_SOURCE),
				offered: undefined,
				returned: undefined,
				later: undefined,
				intended: undefined,
				told: undefined,
				continuedDelta: undefined,
				dispatched: undefined,
				request: "recorded",
				detach: undefined,
			};
			this.store.sessions.set(ctx.sessionManager, state);
		}
		return state;
	}

	async #rewritten(key: object, ctx: ExtensionContext, session: AgentSession, state: SessionHead): Promise<Blocks> {
		const hostBase = session.baseSystemPrompt;
		const base = state.offered !== undefined && sameBlocks(state.offered.hostBase, hostBase) ? state.offered.prompt : hostBase;
		const known = state.intended;
		if (known !== undefined && known.model === ctx.model && sameBlocks(known.base, base)) return known.blocks;
		let blocks: Blocks = base;
		for (const rewrite of this.hostRewrites(key).rewrites.values()) blocks = await rewrite(ctx, blocks);
		state.intended = { base: [...base], model: ctx.model, blocks };
		return blocks;
	}

	async #decide(key: object, ctx: ExtensionContext, session: AgentSession, state: SessionHead): Promise<Decision> {
		const { agent } = session;
		const lineage = lineageOf(ctx, session);
		const sent = lineage.kind === "continued" ? lineage.source : lineage.kept;
		const keepsHostCarry = (): boolean => {
			const live = agent.liveWireTools();
			return (
				lineage.kind === "own" &&
				ctx.model !== undefined &&
				carriesToolChanges(ctx.model) &&
				sent?.head.wire !== undefined &&
				live !== undefined &&
				!sameNames(sent.head.wire.tools, live.tools)
			);
		};
		const carried = keepsHostCarry();
		if (session.headChangeHeld && !carried) await session.forceHeadFold();
		const rewritten = await this.#rewritten(key, ctx, session, state);
		const own = state.later !== undefined && sameBlocks(state.later.from, rewritten) ? state.later.to : rewritten;
		const live = agent.liveWireTools();
		state.continuedDelta = undefined;
		if (sent === undefined) return { prompt: own, wanted: own, wire: live, delta: { kind: "none" } };
		const wanted = lineage.kind === "continued" ? continuedPrompt(sent.read, own) : own;
		const wire = carried
			? agent.wireTools
			: sent.head.wire && live && { ...sent.head.wire, modelKey: live.modelKey, dialect: live.dialect };
		const delta = headDelta(
			sent.head.systemPrompt,
			wanted,
			wire?.tools ?? [],
			live?.tools ?? [],
			new Map(agent.state.tools.map((tool) => [tool.name, tool.description])),
		);
		if (lineage.kind === "continued") state.continuedDelta = delta;
		return { prompt: sent.head.systemPrompt, wanted, wire, delta };
	}

	#noteLaterRewrite(agent: Agent, state: SessionHead): void {
		const { returned } = state;
		if (returned === undefined) return;
		state.returned = undefined;
		const current = agent.state.systemPrompt;
		state.later = sameBlocks(current, returned.prompt) ? undefined : { from: returned.rewritten, to: [...current] };
	}

	#apply(agent: Agent, { prompt, wire }: Decision): void {
		if (!sameBlocks(agent.state.systemPrompt, prompt)) agent.setSystemPrompt([...prompt]);
		const pinned = agent.wireTools;
		if (wire === undefined || (pinned !== undefined && pinned.modelKey === wire.modelKey && wireToolsHash(pinned) === wireToolsHash(wire)))
			return;
		agent.setWireTools(wire);
	}

	#rejectUndeclaredChoices(session: AgentSession): void {
		if (this.store.choiceChecked.has(session)) return;
		this.store.choiceChecked.add(session);
		const queue = session.toolChoiceQueue;
		const next = queue.nextToolChoice.bind(queue);
		queue.nextToolChoice = () => {
			const choice = next();
			const forced = forcedToolName(choice);
			const declared = session.agent.wireTools?.tools;
			if (forced === undefined || declared === undefined || declared.some((tool) => tool.name === forced)) return choice;
			queue.reject("unavailable");
			return undefined;
		};
	}

	attach(key: object, ctx: ExtensionContext, report: (error: unknown) => void): void {
		const state = this.#stateOf(ctx);
		const session = sessionOf(ctx);
		if (state.detach !== undefined || session === undefined) return;
		this.#rejectUndeclaredChoices(session);
		const decideHead = async (): Promise<void> => {
			try {
				await session.runToolRegistryMutation(async () => undefined);
				this.#noteLaterRewrite(session.agent, state);
				const decision = await this.#decide(key, ctx, session, state);
				this.#apply(session.agent, decision);
				if (decision.delta.kind === "none") state.told = decision.wanted;
			} catch (error) {
				report(error);
			}
			state.dispatched = { systemPrompt: [...session.agent.state.systemPrompt], wire: session.agent.wireTools };
		};
		let dropLast: (() => void) | undefined;
		const dropFirst = session.agent.addBeforeModelCallHook(() => {
			dropLast?.();
			dropLast = session.agent.addBeforeModelCallHook(decideHead);
		});
		state.detach = () => {
			dropFirst();
			dropLast?.();
		};
	}

	detach(ctx: ExtensionContext): void {
		const state = this.store.sessions.get(ctx.sessionManager);
		state?.detach?.();
		this.store.sessions.delete(ctx.sessionManager);
	}

	turnStarted(ctx: ExtensionContext): void {
		const state = this.#stateOf(ctx);
		state.request = "awaited";
		state.deltas.turnStarted();
	}

	async atPrompt(key: object, ctx: ExtensionContext, offered: Blocks) {
		const session = sessionOf(ctx);
		if (session === undefined) return undefined;
		const state = this.#stateOf(ctx);
		await session.runToolRegistryMutation(async () => undefined);
		state.offered = { hostBase: [...session.baseSystemPrompt], prompt: [...offered] };
		state.intended = undefined;
		const decision = await this.#decide(key, ctx, session, state);
		state.told = decision.wanted;
		const message = state.deltas.atPrompt(ctx, decision.delta);
		if (message !== undefined) getSharedCompactCoordinator().notePrompted(ctx, REQUEST_HEAD_SOURCE);
		const rewritten = await this.#rewritten(key, ctx, session, state);
		const prompt = state.later === undefined ? decision.prompt : rewritten;
		state.returned = { prompt, rewritten };
		return sameBlocks(prompt, offered) ? message : { systemPrompt: [...prompt], ...message };
	}

	dueAfterCompaction(ctx: CompactHostContext): string[] {
		const state = this.store.sessions.get(ctx.sessionManager);
		if (state?.continuedDelta === undefined || hasEffectiveBlock(ctx, REQUEST_HEAD_SOURCE)) return [];
		const due = state.deltas.atPrompt(ctx, state.continuedDelta);
		return due === undefined ? [] : [due.message.content];
	}

	async afterTools(key: object, ctx: ExtensionContext) {
		const session = sessionOf(ctx);
		if (session === undefined) return undefined;
		const state = this.#stateOf(ctx);
		const decision = await this.#decide(key, ctx, session, state);
		state.told = decision.wanted;
		return state.deltas.afterTools(ctx, decision.delta);
	}

	record(pi: ExtensionAPI, ctx: ExtensionContext): void {
		const state = this.#stateOf(ctx);
		const session = sessionOf(ctx);
		if (state.request === "recorded" || state.dispatched === undefined || session === undefined || ctx.model === undefined) return;
		state.request = "recorded";
		if (lineageOf(ctx, session).kind === "continued") return;
		const { systemPrompt, wire } = state.dispatched;
		const read = [...(state.told ?? systemPrompt)];
		const modelKey = wireModelKey(ctx.model);
		const known = newestSentHead(ctx.sessionManager, ({ head }) => head.modelKey === modelKey);
		const { promptHash, toolsHash } = headHashes(systemPrompt, wire);
		if (known?.head.promptHash === promptHash && known.head.toolsHash === toolsHash && sameBlocks(known.read, read)) return;
		const data: SentHeadData = { modelKey, systemPrompt, wire, sessionId: ctx.sessionManager.getSessionId(), read };
		pi.appendEntry(SENT_HEAD_ENTRY, data);
	}
}

function isRequestHead(value: unknown): value is SharedRequestHead {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof Reflect.get(value, "revision") === "number" &&
		typeof Reflect.get(value, "store") === "object"
	);
}

export function getSharedRequestHead(): SharedRequestHead {
	const existing: unknown = Reflect.get(globalThis, REQUEST_HEAD_SYMBOL);
	const current = isRequestHead(existing) ? existing : undefined;
	if (current !== undefined && current.revision >= REQUEST_HEAD_REVISION) return current;
	const created = new SharedRequestHead(current?.store ?? { hosts: new WeakMap(), sessions: new WeakMap(), choiceChecked: new WeakSet() });
	Reflect.set(globalThis, REQUEST_HEAD_SYMBOL, created);
	return created;
}

export function attachRequestHead(pi: ExtensionAPI): void {
	const key = hostKeyOf(pi);
	const host = getSharedRequestHead().hostRewrites(key);
	if (host.attached) return;
	host.attached = true;
	const report = (error: unknown): void =>
		pi.logger.warn("request-head: cannot keep the sent request head", { error: error instanceof Error ? error.message : String(error) });
	const guarded = async <T>(run: () => Promise<T>): Promise<T | undefined> => {
		try {
			return await run();
		} catch (error) {
			report(error);
			return undefined;
		}
	};
	pi.on("session_start", (_event, ctx) => getSharedRequestHead().attach(key, ctx, report));
	deliverAfterCompaction(pi, REQUEST_HEAD_SOURCE, (ctx) => getSharedRequestHead().dueAfterCompaction(ctx), key);
	pi.on("session_shutdown", (_event, ctx) => getSharedRequestHead().detach(ctx));
	pi.on("turn_start", (_event, ctx) => getSharedRequestHead().turnStarted(ctx));
	pi.on("before_agent_start", (event, ctx) => {
		getSharedRequestHead().attach(key, ctx, report);
		if (event.reason === "revive") return undefined;
		return guarded(() => getSharedRequestHead().atPrompt(key, ctx, event.systemPrompt));
	});
	pi.on("tool_result", (_event, ctx) => guarded(() => getSharedRequestHead().afterTools(key, ctx)));
	pi.on("after_provider_response", (_event, ctx) => {
		try {
			getSharedRequestHead().record(pi, ctx);
		} catch (error) {
			report(error);
		}
	});
}

export function registerPromptRewrite(pi: ExtensionAPI, owner: string, rewrite: PromptRewrite): void {
	getSharedRequestHead().hostRewrites(hostKeyOf(pi)).rewrites.set(owner, rewrite);
	attachRequestHead(pi);
}
