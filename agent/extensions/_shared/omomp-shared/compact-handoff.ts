import path from "node:path";
import type { AgentMessage, CompactionPreparation, FileOperations, SessionEntry } from "@oh-my-pi/pi-agent-core";
import type {
	AgentSession,
	ExtensionAPI,
	ExtensionContext,
	SessionBeforeCompactEvent,
	SessionCompactEvent,
	SessionCompactingEvent,
	SessionCompactingResult,
} from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { INTERRUPTED_THINKING_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createDeltaStream, type DeltaStream, hasEffectiveBlock, SHARED_CARRIER_TYPE } from "./context-delta.ts";

export const COMPACT_REGISTRY_SYMBOL = Symbol.for("omomp.shared.compactRegistry");
export const COMPACT_HANDOFF_REVISION = 10;
export const OMP_SNAPCOMPACT_FILE_LIMIT = 20;

export type CompactHostContext = Pick<ExtensionContext, "cwd" | "sessionManager" | "model" | "agent">;

export type CompactExtensionAPI = Pick<ExtensionAPI, "on"> &
	Partial<Pick<ExtensionAPI, "sendMessage">> & {
		readonly events?: unknown;
		readonly logger?: { readonly warn?: (message: string, context?: Record<string, unknown>) => void };
	};

export interface CompactPluginContext {
	readonly cwd: string;
	readonly branchEntries: readonly SessionEntry[];
	readonly messagesToSummarize: readonly AgentMessage[];
	readonly extensionCtx?: CompactHostContext;
	readonly runtimeFlags?: Readonly<Record<string, unknown>>;
}

export type PostCompactInjectionSpec =
	| {
			readonly source: string;
			readonly delivery: "delta-stream";
			readonly content: string;
	  }
	| {
			readonly source: string;
			readonly delivery: "plugin-managed";
			readonly content?: string;
	  };

export interface StatefulHarnessHandoff<TState> {
	readonly kind: "stateful-handoff";
	readonly pluginId: string;
	readonly inactiveClaim?: string;
	captureState(ctx: CompactPluginContext): TState | null;
	renderCompactPromptClaim(state: TState): string;
	renderCompactGuidance?(state: TState): string | null;
	renderPostCompactInjection(state: TState): PostCompactInjectionSpec;
}

export interface StatelessNoiseGuard {
	readonly kind: "stateless-noise-guard";
	readonly pluginId: string;
	renderNoiseGuardDirective(ctx: CompactPluginContext): string | null;
}

export type CompactContribution<TState = unknown> = StatefulHarnessHandoff<TState> | StatelessNoiseGuard;

export function defineStatefulHarnessHandoff<TState>(spec: Omit<StatefulHarnessHandoff<TState>, "kind">): StatefulHarnessHandoff<TState> {
	return { kind: "stateful-handoff", ...spec };
}

export function defineStatelessNoiseGuard(spec: Omit<StatelessNoiseGuard, "kind">): StatelessNoiseGuard {
	return { kind: "stateless-noise-guard", ...spec };
}

export interface NormalizedPathResult {
	readonly path: string | null;
	readonly hadQuery: boolean;
	readonly filteredReason: "url-scheme" | "ephemeral-or-external" | null;
}

export interface FileOpsPruneReport {
	readonly totalInputPaths: number;
	readonly strippedQueryCount: number;
	readonly filteredNoiseCount: number;
	readonly keptUniqueCandidateCount: number;
	readonly selectedCount: number;
	readonly repoSourcePathsSelected: readonly string[];
	readonly selectedPaths: readonly string[];
}

export interface CapturedHandoffRecord {
	readonly pluginId: string;
	readonly claim: string;
	readonly guidance?: string;
	readonly injection: PostCompactInjectionSpec;
}

export interface CapturedNoiseGuardRecord {
	readonly pluginId: string;
	readonly directive: string;
}

export interface PreparedCompactHandoff {
	readonly fileOpsPruneReport: FileOpsPruneReport;
	readonly activeHandoffs: readonly CapturedHandoffRecord[];
	readonly inactiveStatefulPluginIds: readonly string[];
	readonly noiseGuards: readonly CapturedNoiseGuardRecord[];
	readonly compactingResult: SessionCompactingResult;
}

export const CORE_HARNESS_PROVIDED_CLAIMS: readonly string[] = [
	"`omp` Core System Prompt, `<project-context>` (`<workstation>`, root `AGENTS.md`/`CLAUDE.md`, live git branch and uncommitted status), tool schemas, and `<skills>` — sent out-of-band on every turn; NEVER restate coding/tool-discipline rules or summarize uncommitted working-tree git state.",
	`\`omp\` Core \`<files>\` — deterministically rendered by \`@oh-my-pi/snapcompact\` from the pruned top-${OMP_SNAPCOMPACT_FILE_LIMIT} repo-scoped \`preparation.fileOps\`; NEVER write prose file inventories.`,
	"`omp` Core `<eval-state-context>`, approved `<plan>` (`plan-mode-reference.md`), and live runtime handles (background job IDs, OS PIDs, `proc://`, `agent://`, `history://` running/idle statuses) — owned by the host runtime; NEVER dump eval kernel variables, copy approved plan bodies, or list ephemeral job IDs, PIDs, or running/idle statuses from the prefix as active.",
	"`omp` Core Kept Tail (`firstKeptEntryId..leaf`) — this request stops at the compaction cut, and newer turns after the cut are replayed verbatim directly after the summary; summarize ONLY facts established in the messages above, and NEVER guess current working-tree state or issue next-step commands.",
];

export const COMPACTION_PROMPT = `Write a high-density factual ledger of the conversation prefix above. This request ends at the compaction cut; newer turns after the cut are replayed verbatim immediately after your summary, and live working-tree, task, terminal, and subagent states are re-injected by the harness and active plugins. Record ONLY durable facts established in the messages above.

When a \`<previous-summary>\` block appears above, update that summary with the new conversation prefix instead of starting over:
- Collapse newly merged/landed milestones to 1 line (\`<issue/PR> @ <sha> — <residual caveat>\`) and drop obsolete symbol-by-symbol inventories.
- Drop any legacy sections from \`<previous-summary>\` outside the 4-section schema below (including constraints/preferences, additional notes, progress/next-steps, kept-tail handoff sections, uncommitted dirty-tree claims, Todo lists, Subagent rosters, PTY tables, or hook-nag reflections).
- Preserve all still-valid human rulings (verbatim with every qualifier — unless \`harness-provided [omomp.shared/user-intent]\` is present, in which case omit them and drop any prior \`## User Intent & Session Rulings\` section), domain dead ends, and every code anchor or verified command invocation template still needed by unmerged work even when not re-executed in the newest window.
- Carry every Governing Source entry whose derived artifact has not landed forward with its full item copy and departures; collapse it to one line once the derived artifact lands.

Every \`<additional-context>\` line that starts with \`harness-provided\` names state the harness and active plugins ALREADY own (or confirm empty at compaction) and manage out-of-band: do NOT summarize, mirror, or restate any of it. Every line that starts with \`noise-guard\` is an attribution rule: synthetic \`[Developer]\` / hook messages in the transcript are automated harness supervision, NOT human user input. Every entry that starts with \`guidance\` supplies authoritative reconciled context (such as reconciled user intent, active vs superseded topics, standing rulings, and open questions) to guide what matters in the remaining sections: use it to judge relevance, keep decisions, domain dead ends, code anchors, verified invocations, and milestones that serve active goals or open questions, and drop details tied only to superseded work — while still obeying the matching \`harness-provided\` exclusion (do NOT copy, restate, or mirror the \`guidance\` block itself into the summary).

<critical>
- Do NOT call any tools.
- Output ONLY the 4-section markdown summary directly — NO XML wrapper tags (\`<analysis>\`, \`<summary>\`), NO preamble, NO closing remarks. (Use your native reasoning channel for planning; your visible output is persisted verbatim.)
- Use ONLY the 4 headings below (omit a heading only if genuinely empty).
- NEVER add any other \`##\` heading (such as constraints/preferences, additional notes, progress, next steps, or kept-tail handoff), and NEVER add an unbounded symbol-by-symbol inventory. A Governing Source item copy is bounded by its source and is not such an inventory.
- Obey every \`harness-provided\` exclusion, every \`noise-guard\` attribution rule, and every \`guidance\` scoping cue listed in \`<additional-context>\` above.
- Write in concise, objective past/declarative statements ("Implemented X", "\`ghc ev run …\` produced record Y") — NEVER first person ("I tried...") and NEVER imperative instructions or next-step orders to future turns.
- The compaction mechanism is invisible: NEVER mention compaction, context limits, watchdogs, turn-judges, tool-policy nags, or plans to apologize/reflect.
- Strictly preserve exact file paths, symbol signatures, line anchors, verified CLI command templates, commit SHAs, branch/worktree names of landed work, and unresolved domain error messages.
- Preserve every real human request, override, and unanswered human question verbatim in Section 1 with all parenthetical notes and conditions intact — UNLESS \`<additional-context>\` includes \`harness-provided [omomp.shared/user-intent]\`, in which case omit Section 1 completely because \`omomp.shared/user-intent\` owns and re-injects user intent out-of-band.
</critical>

<output-schema>
## User Intent & Session Rulings
- OMIT THIS ENTIRE SECTION when \`<additional-context>\` includes \`harness-provided [omomp.shared/user-intent]\`.
- Strictly real human \`role: "user"\` turns, answered \`ask\` tool decisions, and human review/artifact rulings.
- Capture goal shifts, explicit overrides, non-goals, and any unanswered question posed to/by the human user — ALWAYS quote explicit user rulings verbatim in their original phrasing/language with every parenthetical note, scope qualifier, and condition intact (never paraphrase away qualifiers).
- If this summarized range contains no human messages (and \`<previous-summary>\` carries none), write "None in this summarized range." NEVER assert session-wide absence such as "No other human rulings exist."
- STRICT ATTRIBUTION EXCLUSION: Every \`noise-guard\` rule overrides how a turn looks in the transcript — NEVER include automated lint nags (even when serialized as bare unprefixed text), static repo rules, skill protocols, or system-prompt tool rules.

## Decisions & Domain Dead Ends
- **[Decision / Domain Dead End]**: Task-specific architectural or implementation choices made, OR hypotheses about the target codebase, runtime, or external environment that were tested and falsified.
- **[Governing Source]**: When the human asked for an artifact (issue or PR body, document, config, code) to be built from a source the human requested, approved, or designated as the plan (for example, the human had a design written on a whiteboard and then asked for issues that implement it), record \`<derived artifact> ← <source locator>\`: the exact path, URL, or ID of that source and the verified \`read\` or CLI form that retrieves its full current text. Material consulted along the way (related issues, docs, earlier trees) is not a Governing Source. Under the entry, copy every item the derived artifact must carry (the source's item IDs and decided content, one line each, in the source's own wording) and state which derived parts were drafted or published in this range. Record each place where a draft drops, narrows, or contradicts a source item as \`Departure: <item> — <how>\`, with whether the human approved it. The copy reflects the source as of its last read in the transcript; the source stays authoritative.
- STRICT GUARDRAIL EXCLUSION: Refusals, interrupts, or reminders from harness/plugin rules (\`delete-guard\`, TTSR rules, \`bashInterceptor\`, \`tool-policy-nag\`, \`task-split-check\`, \`isolation-nudge\`, \`ghc lint\` format rules, subagent tier policies, model fallback chains) are standing rules re-injected on every turn, NOT domain dead ends — NEVER record them, and NEVER record workarounds that bypass a harness guardrail.

## Code Anchors & Verified Invocations
- High-cost exploration findings: non-obvious \`path:line\` invariants, symbol signatures, wire/JSON/SQL contracts, and baseline file traits (such as comment-free files or exact export surfaces).
- Verified task-specific CLI, evidence-capture, GUI-driver, test-harness, and probe command templates established in this range — preserve exact subcommands, required flags (e.g. \`--issue\`, \`--result\`, \`--face\`, \`--step\`, \`--shows\`, \`--checkout\`), socket/config paths, and script invocations verbatim.
- Retain still-needed code anchors and verified invocation templates from \`<previous-summary>\` until their consuming work is merged. Omit obvious files and raw file inventories (covered by host \`<files>\`).

## Landed Milestones & Executed Verifications
- Landed milestones: STRICTLY 1 line per merged PR or landed commit (\`<issue/PR> @ <sha> — <residual caveat if any>\`); drop function-by-function inventories once merged.
- Executed verification & gate ledger: past-tense record of checks, e2e runs, \`ghc ev\` records, and review gates executed in this range (exact command run, artifact/record ID, and observed outcome), strictly distinguishing recorded \`ghc ev\` artifacts on disk from \`ghc gate\` review \`PASS\`/\`FAIL\` verdicts.
- NEVER record uncommitted working-tree/branch dirty state, live background job ID/PID/todo/subagent running status, or next-step action instructions.
</output-schema>`;

function contextLine(kind: "harness-provided" | "noise-guard", source: string, text: string): string {
	return `${kind} [${source}] ${text.replace(/\s+/g, " ").trim()}`;
}

function guidanceBlock(source: string, text: string): string {
	return `guidance [${source}]\n${text.trim()}`;
}

const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const QUERY_STRING_RE = /\?.*$/;
const JQ_SUFFIX_RE = /:jq:[\s\S]*$/i;
const LINE_RANGE_RE = /:\d+(?:-\d+)?$/;
const EXCLUDED_PATH_PATTERNS: readonly RegExp[] = [
	/^\/(?:private\/)?tmp(?:\/|$)/,
	/^\/var\/folders(?:\/|$)/,
	/(?:^|\/)\.claude(?:\/|$)/,
	/(?:^|\/)\.local\/state\/ghc(?:\/|$)/,
	/(?:^|\/)\.omp(?:\/|$)/,
];

export function normalizeFilePath(rawPath: string, cwd?: string): NormalizedPathResult {
	const trimmed = rawPath.trim();
	if (!trimmed) return { path: null, hadQuery: false, filteredReason: "ephemeral-or-external" };
	if (URL_SCHEME_RE.test(trimmed)) {
		return { path: null, hadQuery: trimmed.includes("?") || JQ_SUFFIX_RE.test(trimmed), filteredReason: "url-scheme" };
	}
	const hadQuery = QUERY_STRING_RE.test(trimmed) || JQ_SUFFIX_RE.test(trimmed);
	let clean = trimmed.replace(QUERY_STRING_RE, "").replace(JQ_SUFFIX_RE, "").replace(LINE_RANGE_RE, "");
	for (const re of EXCLUDED_PATH_PATTERNS) {
		if (re.test(clean)) return { path: null, hadQuery, filteredReason: "ephemeral-or-external" };
	}
	if (cwd && path.isAbsolute(clean)) {
		const rel = path.relative(cwd, clean);
		if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) clean = rel;
	}
	return { path: clean.replace(/^\.\//, ""), hadQuery, filteredReason: null };
}

interface CandidateFileOp {
	readonly path: string;
	readonly wasRead: boolean;
	readonly wasEdited: boolean;
	readonly wasWritten: boolean;
	readonly recencyIndex: number;
	readonly isRepoRelative: boolean;
	readonly isDotPath: boolean;
}

function tierOf(op: CandidateFileOp): number {
	const isModified = op.wasEdited || op.wasWritten;
	if (isModified && op.isRepoRelative && !op.isDotPath) return 0;
	if (isModified && op.isRepoRelative && op.isDotPath) return 1;
	if (!isModified && op.isRepoRelative && !op.isDotPath) return 2;
	if (!isModified && op.isRepoRelative && op.isDotPath) return 3;
	return isModified ? 4 : 5;
}

function buildRecencyMap(messages: readonly AgentMessage[], cwd?: string): Map<string, number> {
	const recency = new Map<string, number>();
	let tick = 0;
	for (const msg of messages) {
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const block of msg.content) {
			if (typeof block !== "object" || block === null || block.type !== "toolCall") continue;
			if (block.name !== "read" && block.name !== "edit" && block.name !== "write") continue;
			const args = block.arguments as Record<string, unknown> | undefined;
			const rawPath = typeof args?.path === "string" ? args.path : typeof args?.file_path === "string" ? args.file_path : undefined;
			if (!rawPath) continue;
			const norm = normalizeFilePath(rawPath, cwd);
			if (norm.path) {
				tick += 1;
				recency.set(norm.path, tick);
			}
		}
	}
	return recency;
}

export function dropUnreplayedTurnsInPlace(preparation: CompactionPreparation): void {
	const { messagesToSummarize, turnPrefixMessages, recentMessages, recentEntryIds } = preparation;
	const sequence = [...messagesToSummarize, ...turnPrefixMessages, ...recentMessages];
	const kept = sequence.slice();
	for (let i = kept.length - 1; i >= 0; i--) {
		const message = kept[i];
		if (message?.role !== "assistant") continue;
		if (message.stopReason !== "aborted" && message.stopReason !== "error") continue;
		const next = kept[i + 1];
		if (next?.role === "custom" && next.customType === INTERRUPTED_THINKING_MESSAGE_TYPE) continue;
		const droppedToolCallIds = new Set<string>();
		for (const block of message.content) {
			if (block.type === "toolCall") droppedToolCallIds.add(block.id);
		}
		kept.splice(i, 1);
		if (droppedToolCallIds.size === 0) continue;
		for (let j = kept.length - 1; j >= i; j--) {
			const candidate = kept[j];
			if (candidate?.role === "toolResult" && droppedToolCallIds.has(candidate.toolCallId)) kept.splice(j, 1);
		}
	}
	if (kept.length === sequence.length) return;
	const survivors = new Set(kept);
	const recentSurvives = recentMessages.map((message) => survivors.has(message));
	retainInPlace(messagesToSummarize, (message) => survivors.has(message));
	retainInPlace(turnPrefixMessages, (message) => survivors.has(message));
	retainInPlace(recentMessages, (message) => survivors.has(message));
	if (recentEntryIds) retainInPlace(recentEntryIds, (_, index) => recentSurvives[index] === true);
}

function retainInPlace<T>(items: T[], keep: (item: T, index: number) => boolean): void {
	let write = 0;
	items.forEach((item, read) => {
		if (keep(item, read)) items[write++] = item;
	});
	items.length = write;
}

export function prunePreparationFileOpsInPlace(
	fileOps: FileOperations,
	messages: readonly AgentMessage[],
	cwd?: string,
	limit: number = OMP_SNAPCOMPACT_FILE_LIMIT,
): FileOpsPruneReport {
	const recencyMap = buildRecencyMap(messages, cwd);
	const totalInputPaths = fileOps.read.size + fileOps.edited.size + fileOps.written.size;
	let strippedQueryCount = 0;
	let filteredNoiseCount = 0;
	let fallbackTick = 0;
	const candidates = new Map<string, CandidateFileOp>();

	const ingest = (raw: string, kind: "read" | "edited" | "written") => {
		const norm = normalizeFilePath(raw, cwd);
		if (norm.hadQuery) strippedQueryCount += 1;
		if (norm.path === null) {
			filteredNoiseCount += 1;
			return;
		}
		fallbackTick += 1;
		const p = norm.path;
		const existing = candidates.get(p);
		const msgTick = recencyMap.get(p);
		const recencyIndex = msgTick !== undefined ? 1_000_000 + msgTick : fallbackTick;
		candidates.set(p, {
			path: p,
			wasRead: (existing?.wasRead ?? false) || kind === "read",
			wasEdited: (existing?.wasEdited ?? false) || kind === "edited",
			wasWritten: (existing?.wasWritten ?? false) || kind === "written",
			recencyIndex: existing ? Math.max(existing.recencyIndex, recencyIndex) : recencyIndex,
			isRepoRelative: !path.isAbsolute(p),
			isDotPath: p.startsWith("."),
		});
	};

	for (const p of fileOps.read) ingest(p, "read");
	for (const p of fileOps.edited) ingest(p, "edited");
	for (const p of fileOps.written) ingest(p, "written");

	const ranked = [...candidates.values()].sort(
		(a, b) => tierOf(a) - tierOf(b) || b.recencyIndex - a.recencyIndex || a.path.localeCompare(b.path),
	);
	const selected = ranked.slice(0, limit);

	fileOps.read.clear();
	fileOps.edited.clear();
	fileOps.written.clear();
	for (const item of selected) {
		if (item.wasRead) fileOps.read.add(item.path);
		if (item.wasEdited) fileOps.edited.add(item.path);
		if (item.wasWritten) fileOps.written.add(item.path);
	}

	const selectedPaths = selected.map((s) => s.path);
	return {
		totalInputPaths,
		strippedQueryCount,
		filteredNoiseCount,
		keptUniqueCandidateCount: ranked.length,
		selectedCount: selected.length,
		repoSourcePathsSelected: selectedPaths.filter((p) => !path.isAbsolute(p) && !p.startsWith(".")),
		selectedPaths,
	};
}

// Never splice before or inside an Anthropic native compaction fold (`session-context.ts:735-739`);
// splitting `compactionSummary` from its directly following retained assistant + toolResult turn breaks signed thinking.
export function computeSafePostCompactInsertIndex(messages: readonly AgentMessage[]): number {
	const idx = messages.findLastIndex((m) => m.role === "compactionSummary");
	if (idx < 0) return 0;
	let insertAt = idx + 1;
	const summaryMsg = messages[idx];
	const payload =
		typeof summaryMsg === "object" && summaryMsg !== null && "providerPayload" in summaryMsg
			? (summaryMsg as { readonly providerPayload?: { readonly type?: string } }).providerPayload
			: undefined;
	if (payload?.type === "anthropicCompaction") {
		if (messages[insertAt]?.role === "assistant") insertAt += 1;
		while (messages[insertAt]?.role === "toolResult") insertAt += 1;
	}
	return insertAt;
}

type ErasedContribution =
	| {
			readonly kind: "stateful-handoff";
			readonly pluginId: string;
			readonly evaluate: (ctx: CompactPluginContext) => CapturedHandoffRecord | null;
			readonly evaluateInactive?: (ctx: CompactPluginContext) => string | null;
	  }
	| {
			readonly kind: "stateless-noise-guard";
			readonly pluginId: string;
			readonly evaluate: (ctx: CompactPluginContext) => CapturedNoiseGuardRecord | null;
	  };

function eraseContribution<TState>(contribution: CompactContribution<TState>): ErasedContribution {
	if (contribution.kind === "stateful-handoff") {
		const inactive = contribution.inactiveClaim?.trim() ?? "";
		return {
			kind: "stateful-handoff",
			pluginId: contribution.pluginId,
			evaluate(ctx) {
				const state = contribution.captureState(ctx);
				if (state === null) return null;
				const rawGuidance = contribution.renderCompactGuidance?.(state)?.trim() ?? "";
				return {
					pluginId: contribution.pluginId,
					claim: contribution.renderCompactPromptClaim(state).trim(),
					...(rawGuidance.length > 0 ? { guidance: rawGuidance } : {}),
					injection: contribution.renderPostCompactInjection(state),
				};
			},
			evaluateInactive: () => (inactive.length > 0 ? inactive : null),
		};
	}
	return {
		kind: "stateless-noise-guard",
		pluginId: contribution.pluginId,
		evaluate(ctx) {
			const directive = contribution.renderNoiseGuardDirective(ctx);
			if (!directive || directive.trim().length === 0) return null;
			return { pluginId: contribution.pluginId, directive: directive.trim() };
		},
	};
}

type BarrierKind = "auto" | "manual";

type PreparedSnapshotState =
	| { readonly kind: "empty" }
	| { readonly kind: "invalidated"; readonly fileOpsPruneReport: FileOpsPruneReport }
	| { readonly kind: "ready"; readonly prepared: PreparedCompactHandoff }
	| { readonly kind: "served"; readonly prepared: PreparedCompactHandoff };

type AutoCompactionReason = "threshold" | "overflow" | "idle" | "incomplete";

interface DeliveryPhase {
	phase: "idle" | "preparing" | "running";
	reason: AutoCompactionReason | undefined;
	registered: boolean;
	readonly prompted: Set<string>;
}

type DueBlocks = (ctx: CompactHostContext) => readonly string[];

interface SessionCompactionState {
	barrier: BarrierKind | null;
	deferredCallbacks: Map<string, () => void>;
	fileOpsPruneCount: number;
	preparedState?: PreparedSnapshotState;
	prepared?: PreparedCompactHandoff;
	delivery?: DeliveryPhase;
}

interface CompactHandoffStore {
	readonly contributions: Map<string, ErasedContribution>;
	readonly deltaStreams: Map<string, DeltaStream>;
	readonly attachedEvents: WeakMap<object, Set<string>>;
	readonly prunedPreparations: WeakSet<object>;
	readonly sessionStates: WeakMap<object, SessionCompactionState>;
	readonly runtimeFlagsBySession: WeakMap<object, Readonly<Record<string, unknown>>>;
}

function createStore(): CompactHandoffStore {
	return {
		contributions: new Map(),
		deltaStreams: new Map(),
		attachedEvents: new WeakMap(),
		prunedPreparations: new WeakSet(),
		sessionStates: new WeakMap(),
		runtimeFlagsBySession: new WeakMap(),
	};
}

const EMPTY_PRUNE_REPORT: FileOpsPruneReport = {
	totalInputPaths: 0,
	strippedQueryCount: 0,
	filteredNoiseCount: 0,
	keptUniqueCandidateCount: 0,
	selectedCount: 0,
	repoSourcePathsSelected: [],
	selectedPaths: [],
};

function guarded<T>(pi: CompactExtensionAPI, hookName: string, run: () => T): T | undefined {
	try {
		return run();
	} catch (error) {
		pi.logger?.warn?.(`compact-handoff ${hookName} hook failed`, {
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

export class SharedCompactCoordinator {
	readonly revision: number = COMPACT_HANDOFF_REVISION;
	readonly store: CompactHandoffStore;

	constructor(store: CompactHandoffStore) {
		this.store = store;
	}

	register<TState>(contribution: CompactContribution<TState>): void {
		this.store.contributions.set(contribution.pluginId, eraseContribution(contribution));
	}

	registerStrict<TState>(contribution: CompactContribution<TState>): void {
		if (this.store.contributions.has(contribution.pluginId)) {
			throw new Error(`Duplicate CompactContribution registration for pluginId="${contribution.pluginId}"`);
		}
		this.register(contribution);
	}

	resetForTest(): void {
		this.store.contributions.clear();
		this.store.deltaStreams.clear();
	}

	listPluginIds(): readonly string[] {
		return [...this.store.contributions.keys()];
	}

	setRuntimeFlags(sessionManager: object, flags: Readonly<Record<string, unknown>>): void {
		this.store.runtimeFlagsBySession.set(sessionManager, flags);
	}

	getLastPrepared(sessionManager: object): PreparedCompactHandoff | undefined {
		const st = this.store.sessionStates.get(sessionManager);
		if (!st) return undefined;
		const ps = this.#readPreparedState(st);
		switch (ps.kind) {
			case "empty":
			case "invalidated":
				return undefined;
			case "ready":
			case "served":
				return ps.prepared;
			default: {
				const _exhaustive: never = ps;
				return _exhaustive;
			}
		}
	}

	invalidatePrepared(sessionManager: object): void {
		const st = this.store.sessionStates.get(sessionManager);
		if (!st) return;
		const ps = this.#readPreparedState(st);
		switch (ps.kind) {
			case "ready":
			case "served":
				st.preparedState = { kind: "invalidated", fileOpsPruneReport: ps.prepared.fileOpsPruneReport };
				st.prepared = undefined;
				return;
			case "empty":
			case "invalidated":
				return;
			default: {
				const _exhaustive: never = ps;
				void _exhaustive;
			}
		}
	}

	getFileOpsPruneCount(sessionManager: object): number {
		return this.store.sessionStates.get(sessionManager)?.fileOpsPruneCount ?? 0;
	}

	isCompacting(sessionManager: object): boolean {
		return (this.store.sessionStates.get(sessionManager)?.barrier ?? null) !== null;
	}

	enterCompactionBarrier(sessionManager: object, signal?: AbortSignal, kind: BarrierKind = "manual"): void {
		const st = this.#getSessionState(sessionManager);
		if (st.barrier !== "auto") st.barrier = kind;
		if (!signal) return;
		if (signal.aborted) {
			this.releaseCompactionBarrier(sessionManager);
			return;
		}
		signal.addEventListener("abort", () => this.releaseCompactionBarrier(sessionManager), { once: true });
	}

	deferDuringCompaction(sessionManager: object, key: string, fn: () => void): boolean {
		const st = this.#getSessionState(sessionManager);
		if (st.barrier === null) {
			fn();
			return false;
		}
		st.deferredCallbacks.set(key, fn);
		return true;
	}

	releaseCompactionBarrier(sessionManager: object): number {
		const st = this.store.sessionStates.get(sessionManager);
		if (!st) return 0;
		st.barrier = null;
		if (st.deferredCallbacks.size === 0) return 0;
		const queued = [...st.deferredCallbacks.values()];
		st.deferredCallbacks.clear();
		for (const fn of queued) fn();
		return queued.length;
	}

	#getSessionState(sessionManager: object): SessionCompactionState {
		let state = this.store.sessionStates.get(sessionManager);
		if (!state) {
			state = {
				barrier: null,
				deferredCallbacks: new Map(),
				fileOpsPruneCount: 0,
				preparedState: { kind: "empty" },
			};
			this.store.sessionStates.set(sessionManager, state);
		}
		return state;
	}

	#readPreparedState(st: SessionCompactionState): PreparedSnapshotState {
		if (st.preparedState) return st.preparedState;
		const migrated: PreparedSnapshotState = st.prepared ? { kind: "served", prepared: st.prepared } : { kind: "empty" };
		st.preparedState = migrated;
		return migrated;
	}

	#deliveryPhase(sessionManager: object): DeliveryPhase {
		const st = this.#getSessionState(sessionManager);
		st.delivery ??= { phase: "idle", reason: undefined, registered: false, prompted: new Set() };
		return st.delivery;
	}

	notePhase(ctx: CompactHostContext, phase: DeliveryPhase["phase"]): void {
		const delivery = this.#deliveryPhase(ctx.sessionManager);
		delivery.phase = phase;
		if (phase !== "preparing") delivery.prompted.clear();
	}

	notePrompted(ctx: CompactHostContext, source: string): void {
		this.#deliveryPhase(ctx.sessionManager).prompted.add(source);
	}

	noteAutoCompaction(ctx: CompactHostContext, reason: AutoCompactionReason): void {
		this.#deliveryPhase(ctx.sessionManager).reason = reason;
	}

	dueMessage(sources: ReadonlyMap<string, DueBlocks>, ctx: CompactHostContext, skipped: ReadonlySet<string>) {
		if (!branchCompacted(ctx)) return undefined;
		const blocks: string[] = [];
		for (const [source, due] of sources) if (!skipped.has(source)) blocks.push(...due(ctx));
		if (blocks.length === 0) return undefined;
		return { customType: SHARED_CARRIER_TYPE, content: blocks.join("\n\n"), display: false, attribution: "agent" as const };
	}

	queueForNextStep(sources: ReadonlyMap<string, DueBlocks>, ctx: CompactHostContext): void {
		const queue = sessionOf(ctx)?.yieldQueue;
		if (queue === undefined) return;
		const delivery = this.#deliveryPhase(ctx.sessionManager);
		if (!delivery.registered) {
			delivery.registered = true;
			queue.register<true>(POST_COMPACT_QUEUE, {
				skipIdleFlush: true,
				build: () => {
					const message = getSharedCompactCoordinator().dueMessage(sources, ctx, NOTHING_SKIPPED);
					return message === undefined ? null : { role: "custom", ...message, timestamp: Date.now() };
				},
			});
		}
		queue.enqueue(POST_COMPACT_QUEUE, true);
	}

	steerAfterCompaction(pi: CompactExtensionAPI, sources: ReadonlyMap<string, DueBlocks>, ctx: CompactHostContext): void {
		const delivery = this.#deliveryPhase(ctx.sessionManager);
		const { reason } = delivery;
		delivery.reason = undefined;
		const retries = reason === "overflow" || reason === "incomplete";
		const beforeFirstRequest = delivery.phase === "preparing" && reason === "threshold";
		if (!retries && !beforeFirstRequest) return;
		const message = this.dueMessage(sources, ctx, delivery.prompted);
		if (message !== undefined) pi.sendMessage?.(message, { deliverAs: "steer" });
	}

	#getDeltaStream(source: string): DeltaStream {
		let stream = this.store.deltaStreams.get(source);
		if (!stream) {
			stream = createDeltaStream(source);
			this.store.deltaStreams.set(source, stream);
		}
		return stream;
	}

	handleAutoCompactionStart(ctx: CompactHostContext): void {
		this.enterCompactionBarrier(ctx.sessionManager, undefined, "auto");
	}

	handleBeforeCompact(event: SessionBeforeCompactEvent, ctx: CompactHostContext): undefined {
		this.enterCompactionBarrier(ctx.sessionManager, event.signal);
		const st = this.#getSessionState(ctx.sessionManager);
		const prev = this.#readPreparedState(st);
		dropUnreplayedTurnsInPlace(event.preparation);
		const prefixMessages = [...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages];

		let fileOpsPruneReport: FileOpsPruneReport;
		if (!this.store.prunedPreparations.has(event.preparation)) {
			this.store.prunedPreparations.add(event.preparation);
			fileOpsPruneReport = prunePreparationFileOpsInPlace(event.preparation.fileOps, prefixMessages, ctx.cwd);
			st.fileOpsPruneCount += 1;
		} else {
			switch (prev.kind) {
				case "empty":
					fileOpsPruneReport = EMPTY_PRUNE_REPORT;
					break;
				case "invalidated":
					fileOpsPruneReport = prev.fileOpsPruneReport;
					break;
				case "ready":
				case "served":
					fileOpsPruneReport = prev.prepared.fileOpsPruneReport;
					break;
				default: {
					const _exhaustive: never = prev;
					return _exhaustive;
				}
			}
		}

		const prepared = this.prepareSnapshot(
			{
				cwd: ctx.cwd,
				branchEntries: event.branchEntries,
				messagesToSummarize: prefixMessages,
				extensionCtx: ctx,
				runtimeFlags: this.store.runtimeFlagsBySession.get(ctx.sessionManager),
			},
			fileOpsPruneReport,
		);
		st.prepared = prepared;
		st.preparedState = { kind: "ready", prepared };
		return undefined;
	}

	handleCompacting(event: SessionCompactingEvent, ctx: CompactHostContext): SessionCompactingResult {
		this.enterCompactionBarrier(ctx.sessionManager);
		const st = this.#getSessionState(ctx.sessionManager);
		const ps = this.#readPreparedState(st);
		switch (ps.kind) {
			case "ready":
				st.preparedState = { kind: "served", prepared: ps.prepared };
				return ps.prepared.compactingResult;
			case "invalidated":
			case "empty":
			case "served": {
				const pruneReport = ps.kind === "invalidated" ? ps.fileOpsPruneReport : EMPTY_PRUNE_REPORT;
				const prepared = this.prepareSnapshot(
					{
						cwd: ctx.cwd,
						branchEntries: ctx.sessionManager.getEntries(),
						messagesToSummarize: event.messages,
						extensionCtx: ctx,
						runtimeFlags: this.store.runtimeFlagsBySession.get(ctx.sessionManager),
					},
					pruneReport,
				);
				st.prepared = prepared;
				st.preparedState = { kind: "served", prepared };
				return prepared.compactingResult;
			}
			default: {
				const _exhaustive: never = ps;
				return _exhaustive;
			}
		}
	}

	handleSessionCompact(_event: SessionCompactEvent, ctx: CompactHostContext): void {
		this.releaseCompactionBarrier(ctx.sessionManager);
	}

	handleAutoCompactionEnd(ctx: CompactHostContext): void {
		this.releaseCompactionBarrier(ctx.sessionManager);
	}

	handleAgentStart(ctx: CompactHostContext): void {
		if (this.store.sessionStates.get(ctx.sessionManager)?.barrier === "manual") {
			this.releaseCompactionBarrier(ctx.sessionManager);
		}
	}

	dueHandoffs(ctx: CompactHostContext): string[] {
		if (!branchCompacted(ctx)) return [];
		const liveCtx: CompactPluginContext = {
			cwd: ctx.cwd,
			branchEntries: ctx.sessionManager.getEntries(),
			messagesToSummarize: [],
			extensionCtx: ctx,
			runtimeFlags: this.store.runtimeFlagsBySession.get(ctx.sessionManager),
		};
		const deliveredBlocks: string[] = [];
		for (const entry of this.store.contributions.values()) {
			if (entry.kind !== "stateful-handoff") continue;
			const captured = entry.evaluate(liveCtx);
			if (captured === null || captured.injection.delivery !== "delta-stream") continue;
			if (hasEffectiveBlock(ctx, captured.injection.source)) continue;
			const stream = this.#getDeltaStream(captured.injection.source);
			const res = stream.atPrompt(ctx, { kind: "text", body: captured.injection.content });
			if (res) deliveredBlocks.push(res.message.content);
		}
		return deliveredBlocks;
	}

	handleBeforeAgentStart(ctx: CompactHostContext) {
		const deliveredBlocks = this.dueHandoffs(ctx);
		if (deliveredBlocks.length === 0) return undefined;
		this.notePrompted(ctx, HANDOFF_SOURCE);
		return {
			message: {
				customType: SHARED_CARRIER_TYPE,
				content: deliveredBlocks.join("\n\n"),
				display: false,
				attribution: "agent" as const,
			},
		};
	}

	attachToHost(pi: CompactExtensionAPI, hostKey?: object): void {
		const key = hostKey ?? (typeof pi.events === "object" && pi.events !== null ? pi.events : pi);
		const attached = this.store.attachedEvents.get(key) ?? new Set<string>();
		this.store.attachedEvents.set(key, attached);
		const claim = (event: string): boolean => {
			if (attached.has(event)) return false;
			attached.add(event);
			return true;
		};

		if (claim("auto_compaction_start")) {
			pi.on("auto_compaction_start", (_event, ctx) =>
				guarded(pi, "auto_compaction_start", () => getSharedCompactCoordinator().handleAutoCompactionStart(ctx)),
			);
		}
		if (claim("session_before_compact")) {
			pi.on("session_before_compact", (event, ctx) =>
				guarded(pi, "session_before_compact", () => getSharedCompactCoordinator().handleBeforeCompact(event, ctx)),
			);
		}
		if (claim("session.compacting")) {
			pi.on("session.compacting", (event, ctx) =>
				guarded(pi, "session.compacting", () => getSharedCompactCoordinator().handleCompacting(event, ctx)),
			);
		}
		if (claim("session_compact")) {
			pi.on("session_compact", (event, ctx) =>
				guarded(pi, "session_compact", () => getSharedCompactCoordinator().handleSessionCompact(event, ctx)),
			);
		}
		if (claim("auto_compaction_end")) {
			pi.on("auto_compaction_end", (_event, ctx) =>
				guarded(pi, "auto_compaction_end", () => getSharedCompactCoordinator().handleAutoCompactionEnd(ctx)),
			);
		}
		if (claim("agent_start")) {
			pi.on("agent_start", (_event, ctx) => guarded(pi, "agent_start", () => getSharedCompactCoordinator().handleAgentStart(ctx)));
		}
		if (claim("before_agent_start")) {
			pi.on("before_agent_start", (_event, ctx) =>
				guarded(pi, "before_agent_start", () => getSharedCompactCoordinator().handleBeforeAgentStart(ctx)),
			);
		}
		deliverAfterCompaction(pi, HANDOFF_SOURCE, (ctx) => getSharedCompactCoordinator().dueHandoffs(ctx), key);
	}

	prepareSnapshot(ctx: CompactPluginContext, fileOpsPruneReport: FileOpsPruneReport): PreparedCompactHandoff {
		const activeHandoffs: CapturedHandoffRecord[] = [];
		const inactiveStatefulPluginIds: string[] = [];
		const inactiveClaims: { readonly pluginId: string; readonly claim: string }[] = [];
		const noiseGuards: CapturedNoiseGuardRecord[] = [];

		for (const entry of this.store.contributions.values()) {
			if (entry.kind === "stateful-handoff") {
				const captured = entry.evaluate(ctx);
				if (captured === null) {
					inactiveStatefulPluginIds.push(entry.pluginId);
					const emptyClaim = entry.evaluateInactive?.(ctx) ?? null;
					if (emptyClaim !== null && emptyClaim.trim().length > 0) {
						inactiveClaims.push({ pluginId: entry.pluginId, claim: emptyClaim.trim() });
					}
				} else {
					activeHandoffs.push(captured);
				}
			} else {
				const guard = entry.evaluate(ctx);
				if (guard !== null) noiseGuards.push(guard);
			}
		}

		const guidanceItems = activeHandoffs.flatMap((handoff) =>
			handoff.guidance !== undefined && handoff.guidance.trim().length > 0 ? [guidanceBlock(handoff.pluginId, handoff.guidance)] : [],
		);
		const context = [
			...CORE_HARNESS_PROVIDED_CLAIMS.map((claim) => contextLine("harness-provided", "omp-core", claim)),
			...activeHandoffs.map((handoff) => contextLine("harness-provided", handoff.pluginId, handoff.claim)),
			...inactiveClaims.map((item) => contextLine("harness-provided", item.pluginId, item.claim)),
			...noiseGuards.map((guard) => contextLine("noise-guard", guard.pluginId, guard.directive)),
			...guidanceItems,
		];

		return {
			fileOpsPruneReport,
			activeHandoffs,
			inactiveStatefulPluginIds,
			noiseGuards,
			compactingResult: { prompt: COMPACTION_PROMPT, context },
		};
	}
}

const HANDOFF_SOURCE = "omomp.shared/compact-handoff";
const POST_COMPACT_QUEUE = "omomp.shared/post-compact";
const NOTHING_SKIPPED: ReadonlySet<string> = new Set();
const DUE_SOURCES_SYMBOL = Symbol.for("omomp.shared.postCompactSources");

export function sessionOf(ctx: Pick<ExtensionContext, "sessionManager">): AgentSession | undefined {
	const file = ctx.sessionManager.getSessionFile();
	for (const { session } of AgentRegistry.global().list()) {
		if (!session || !isLocalAgentSession(session)) continue;
		if (session.sessionManager === ctx.sessionManager) return session;
		if (file && session.sessionManager.getSessionFile() === file) return session;
	}
	return undefined;
}

function branchCompacted(ctx: CompactHostContext): boolean {
	return ctx.sessionManager.getBranch().some((entry) => entry.type === "compaction");
}

function dueSources(): WeakMap<WeakKey, Map<string, DueBlocks>> {
	const existing: unknown = Reflect.get(globalThis, DUE_SOURCES_SYMBOL);
	if (existing instanceof WeakMap) return existing;
	const created = new WeakMap<WeakKey, Map<string, DueBlocks>>();
	Reflect.set(globalThis, DUE_SOURCES_SYMBOL, created);
	return created;
}

export function deliverAfterCompaction(pi: CompactExtensionAPI, source: string, due: DueBlocks, hostKey: object): void {
	const hosts = dueSources();
	const known = hosts.get(hostKey);
	if (known !== undefined) {
		known.set(source, due);
		return;
	}
	const sources = new Map([[source, due]]);
	hosts.set(hostKey, sources);
	pi.on("before_agent_start", (_event, ctx) => {
		getSharedCompactCoordinator().notePhase(ctx, "preparing");
	});
	pi.on("turn_start", (_event, ctx) => getSharedCompactCoordinator().notePhase(ctx, "running"));
	pi.on("agent_end", (_event, ctx) => getSharedCompactCoordinator().notePhase(ctx, "idle"));
	pi.on("auto_compaction_start", (event, ctx) => getSharedCompactCoordinator().noteAutoCompaction(ctx, event.reason));
	pi.on("session_before_compact", (_event, ctx) => {
		guarded(pi, "session_before_compact", () => getSharedCompactCoordinator().queueForNextStep(sources, ctx));
		return undefined;
	});
	pi.on("session_compact", (_event, ctx) => {
		guarded(pi, "session_compact", () => getSharedCompactCoordinator().steerAfterCompaction(pi, sources, ctx));
	});
}

function isRevisionedCoordinator(value: unknown): value is SharedCompactCoordinator {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof Reflect.get(value, "revision") === "number" &&
		typeof Reflect.get(value, "store") === "object"
	);
}

export function getSharedCompactCoordinator(): SharedCompactCoordinator {
	const existing: unknown = Reflect.get(globalThis, COMPACT_REGISTRY_SYMBOL);
	const current = isRevisionedCoordinator(existing) ? existing : undefined;
	if (current && current.revision >= COMPACT_HANDOFF_REVISION) return current;
	const coordinator = new SharedCompactCoordinator(current?.store ?? createStore());
	Reflect.set(globalThis, COMPACT_REGISTRY_SYMBOL, coordinator);
	return coordinator;
}

export function registerCompactHandoff<TState>(
	pi: CompactExtensionAPI,
	contribution: CompactContribution<TState>,
	hostKey?: object,
): SharedCompactCoordinator {
	const coordinator = getSharedCompactCoordinator();
	coordinator.register(contribution);
	coordinator.attachToHost(pi, hostKey);
	return coordinator;
}

export const registerCompactContribution = registerCompactHandoff;

export function isCompacting(sessionManager: object): boolean {
	return getSharedCompactCoordinator().isCompacting(sessionManager);
}

export function enterCompactionBarrier(sessionManager: object, signal?: AbortSignal): void {
	getSharedCompactCoordinator().enterCompactionBarrier(sessionManager, signal);
}

export function deferDuringCompaction(sessionManager: object, key: string, fn: () => void): boolean {
	return getSharedCompactCoordinator().deferDuringCompaction(sessionManager, key, fn);
}

export function releaseCompactionBarrier(sessionManager: object): number {
	return getSharedCompactCoordinator().releaseCompactionBarrier(sessionManager);
}
