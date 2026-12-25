import { instrumentedCompleteSimple, resolveTelemetry, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Effort, Message, Model, Tool, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import {
	type AgentSession,
	type AskToolDetails,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
	z,
	type zod,
} from "@oh-my-pi/pi-coding-agent";
import { resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { MODEL_ROLE_IDS, roleCandidatePool } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { kindOf } from "@oh-my-pi/pi-coding-agent/judgment";
import { journalCompletion } from "@oh-my-pi/pi-coding-agent/session/model-usage-journal";
import { defineStatefulHarnessHandoff, getSharedCompactCoordinator, registerCompactHandoff, sessionOf } from "./compact-handoff.ts";

export const USER_INTENT_SYMBOL = Symbol.for("omomp.shared.userIntent");
export const USER_INTENT_REVISION = 2;
export const USER_INTENT_ENTRY = "omomp.shared/user-intent";
export const USER_INTENT_SOURCE = "omomp.shared/user-intent";
export const USER_INTENT_ROLE = "user-intent";
export const USER_INTENT_SCHEMA_VERSION = 1;

export type UserIntentExtensionAPI = Pick<ExtensionAPI, "on" | "appendEntry"> &
	Partial<Pick<ExtensionAPI, "sendMessage">> & {
		readonly events?: unknown;
		readonly logger?: {
			readonly warn?: (message: string, context?: Record<string, unknown>) => void;
			readonly info?: (message: string, context?: Record<string, unknown>) => void;
		};
	};

export interface AskAnswerRecord {
	readonly question: string;
	readonly answer: string;
}

export type RawHumanTurn =
	| { readonly kind: "user"; readonly entryId: string; readonly text: string }
	| { readonly kind: "ask"; readonly entryId: string; readonly answers: readonly AskAnswerRecord[] };

export interface UserIntentAnchor {
	readonly entryId: string;
	readonly quote: string;
}

export type UserIntentGroupStatus = "active" | "completed" | "superseded";

export interface UserIntentGroup {
	readonly id: string;
	readonly topic: string;
	readonly status: UserIntentGroupStatus;
	readonly summary: string;
	readonly anchors: readonly UserIntentAnchor[];
}

export interface UserIntentRuling {
	readonly id: string;
	readonly summary: string;
	readonly anchors: readonly UserIntentAnchor[];
}

export interface UserIntentOpenQuestion {
	readonly id: string;
	readonly question: string;
	readonly entryId?: string;
}

export interface UserIntentSnapshot {
	readonly version: 1;
	readonly coveredThroughEntryId: string;
	readonly groups: readonly UserIntentGroup[];
	readonly rulings: readonly UserIntentRuling[];
	readonly openQuestions: readonly UserIntentOpenQuestion[];
}

export interface UserIntentView {
	readonly snapshot: UserIntentSnapshot | null;
	readonly tail: readonly RawHumanTurn[];
	readonly latestHumanEntryId: string | null;
}

export interface ReadUserIntentOptions {
	readonly untilEntryId?: string;
}

export interface UserIntentDeltaTurn {
	readonly turn: RawHumanTurn;
	readonly precedingAssistant: string | null;
	readonly followingAssistant: string | null;
}

export interface UserIntentDelta {
	readonly turns: readonly UserIntentDeltaTurn[];
	readonly targetEntryId: string | null;
	readonly rawChars: number;
}

export type UserIntentThinkingLevel = "off" | Effort;

export interface UserIntentRoleModel {
	readonly role: string;
	readonly model: Model;
	readonly level: UserIntentThinkingLevel | undefined;
}

export interface SessionQueryBridge {
	readonly description: string;
	readonly parameters: Tool["parameters"];
	readonly execute: (params: Record<string, unknown>, signal: AbortSignal) => Promise<string>;
}

export interface UserIntentPorts {
	readonly complete?: typeof instrumentedCompleteSimple;
	readonly resolveModels?: (ctx: ExtensionContext, roles: readonly string[]) => readonly UserIntentRoleModel[];
	readonly resolveSessionQuery?: (ctx: ExtensionContext) => SessionQueryBridge | undefined;
	readonly apiKey?: (session: AgentSession, model: Model, signal: AbortSignal) => Promise<string | undefined>;
}

export interface UserIntentReconcileConfig {
	readonly role?: string;
	readonly defaultEffort?: Exclude<UserIntentThinkingLevel, "off">;
	readonly minTurns?: number;
	readonly minChars?: number;
	readonly maxSteps?: number;
	readonly backgroundTimeoutMs?: number;
	readonly compactTimeoutMs?: number;
	readonly nearbyAssistantChars?: number;
	readonly ports?: UserIntentPorts;
}

export type UserIntentReconcileOutcome =
	| { readonly kind: "committed"; readonly snapshot: UserIntentSnapshot; readonly toolCalls: number }
	| { readonly kind: "noop" }
	| { readonly kind: "stale" }
	| { readonly kind: "skipped"; readonly reason: string }
	| { readonly kind: "failed"; readonly reason: string };

const DEFAULT_MIN_TURNS = 3;
const DEFAULT_MIN_CHARS = 1200;
const DEFAULT_MAX_STEPS = 6;
const DEFAULT_BACKGROUND_TIMEOUT_MS = 45_000;
const DEFAULT_COMPACT_TIMEOUT_MS = 15_000;
const DEFAULT_NEARBY_ASSISTANT_CHARS = 1200;
const DEFAULT_EFFORT: Effort = ThinkingLevel.Low;
const MAX_WINDOW_RADIUS = 6;
const MAX_SEARCH_LIMIT = 20;
const MAX_TOOL_OUTPUT_CHARS = 8000;

const HOST_BLOCK_RE = /<\s*(irc|system-[a-z][a-z-]*|attachment|file|skill)(?![\w-])[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;
const HOST_OPEN_RE = /<\s*(?:irc|system-[a-z][a-z-]*)(?![\w-])[^>]*>?/i;
const HOST_CLOSE_RE = /<\s*\/\s*(?:irc|system-[a-z][a-z-]*|attachment|file|skill)(?![\w-])[^>]*>/gi;
const WIRE_REFERENCE_RE = /\$\$(?:IMG|VID|ATT|MDL|SEC)\d+\$\$/g;
const SECRET_PLACEHOLDER_RE = /\$\$(?:[A-Z0-9]+_)?[A-Z0-9]{4,}(?::[ULCM])?\$\$/g;

const NON_HUMAN_ASK_SOURCES = new Set(["proxy", "solver", "subagent", "afk-proxy", "afk-solver", "afk-subagent"]);
const ALLOWED_EFFORTS: readonly Effort[] = [
	ThinkingLevel.Minimal,
	ThinkingLevel.Low,
	ThinkingLevel.Medium,
	ThinkingLevel.High,
	ThinkingLevel.XHigh,
	ThinkingLevel.Max,
];

const anchorSchema = z.object({
	entryId: z.string().min(1),
	quote: z.string().min(1),
});

const groupSchema = z.object({
	id: z.string().min(1),
	topic: z.string().min(1),
	status: z.enum(["active", "completed", "superseded"]),
	summary: z.string().min(1),
	anchors: z.array(anchorSchema),
});

const rulingSchema = z.object({
	id: z.string().min(1),
	summary: z.string().min(1),
	anchors: z.array(anchorSchema),
});

const openQuestionSchema = z.object({
	id: z.string().min(1),
	question: z.string().min(1),
	entryId: z.string().min(1).optional(),
});

const commitPayloadSchema = z.object({
	groups: z.array(groupSchema),
	rulings: z.array(rulingSchema),
	openQuestions: z.array(openQuestionSchema),
});

const snapshotSchema: zod.ZodLikeSchema<UserIntentSnapshot> = z.object({
	version: z.literal(USER_INTENT_SCHEMA_VERSION),
	coveredThroughEntryId: z.string().min(1),
	groups: z.array(groupSchema),
	rulings: z.array(rulingSchema),
	openQuestions: z.array(openQuestionSchema),
});

const hostAskDetailsSchema: zod.ZodLikeSchema<AskToolDetails> = z.object({
	answers: z.array(z.object({ name: z.string(), question: z.string(), answer: z.string() })),
	notes: z.array(z.object({ name: z.string(), question: z.string(), option: z.string(), value: z.string(), text: z.string() })).optional(),
	timedOut: z.boolean().optional(),
});

const legacyQuestionSchema = z.object({
	question: z.string(),
	selectedOptions: z.array(z.string()),
	customInput: z.string().optional(),
});

const legacyBatchSchema = z.object({ results: z.array(legacyQuestionSchema) });

const readBranchWindowParams = z.object({
	entryId: z.string().min(1).describe("Entry ID on the main branch to inspect around"),
	before: z.number().int().min(0).max(MAX_WINDOW_RADIUS).optional().describe("Number of preceding entries to include (0-6)"),
	after: z.number().int().min(0).max(MAX_WINDOW_RADIUS).optional().describe("Number of following entries to include (0-6)"),
});

const searchBranchParams = z.object({
	query: z.string().min(1).describe("Case-insensitive substring to search for on the current main branch"),
	role: z.enum(["all", "user", "assistant", "ask"]).optional().describe("Filter matching entries by role"),
	limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional().describe("Maximum matches to return (1-20)"),
});

const commitToolParams = z.object({
	groups: z
		.array(
			z.object({
				id: z.string().min(1).describe("Stable short identifier for the intent group"),
				topic: z.string().min(1).describe("Concise topic label"),
				status: z.enum(["active", "completed", "superseded"]).describe("Lifecycle status of this intent group"),
				summary: z.string().min(1).describe("Distilled user intent for this group"),
				anchors: z
					.array(
						z.object({
							entryId: z.string().min(1).describe("Source branch entryId"),
							quote: z.string().min(1).describe("Verbatim key quote preserving qualifiers"),
						}),
					)
					.describe("Verbatim source quotes anchoring key scope and qualifiers"),
			}),
		)
		.describe("Reconciled intent groups; drop trivial chatter and merge duplicates"),
	rulings: z
		.array(
			z.object({
				id: z.string().min(1).describe("Stable short identifier for the standing ruling"),
				summary: z.string().min(1).describe("Cross-cutting constraint, non-goal, or override that still applies"),
				anchors: z
					.array(
						z.object({
							entryId: z.string().min(1).describe("Source branch entryId"),
							quote: z.string().min(1).describe("Verbatim user phrasing with qualifiers intact"),
						}),
					)
					.describe("Verbatim source quotes"),
			}),
		)
		.describe("Cross-cutting user rulings, explicit overrides, and non-goals"),
	openQuestions: z
		.array(
			z.object({
				id: z.string().min(1).describe("Stable short identifier"),
				question: z.string().min(1).describe("Unresolved question from or to the user"),
				entryId: z.string().min(1).optional().describe("Originating branch entryId if known"),
			}),
		)
		.describe("Unresolved questions still waiting on user or assistant closure"),
});

const RECONCILER_SYSTEM_PROMPT = [
	"You are a dedicated user-intent reconciler for an AI coding assistant's main session.",
	"Your sole responsibility is maintaining an accurate, compact, structured projection of the human user's real intents, goal shifts, standing rulings/constraints, and open questions.",
	"Input gives you: (1) the previous reconciled snapshot (if any), and (2) incremental human user messages and answered `ask` forms since that snapshot, paired with brief nearby assistant replies for disambiguation.",
	"Rules:",
	"- Group related requests into coherent `groups`, merge duplicates, mark finished topics `completed`, mark replaced directions `superseded`, and drop pure chatter or redundant restatements.",
	"- Preserve every active explicit constraint, scope qualifier, preference, override, and non-goal in `rulings` or `groups`, quoting exact human phrasing with `entryId` in `anchors`.",
	"- Never invent requirements that the user did not state, and never treat assistant suggestions as user decisions unless the human explicitly accepted them.",
	"- Later human turns and `ask` answers refine or override earlier ones.",
	"- When a user turn contains ambiguous pronouns, references earlier turns, or leaves completion status unclear, call `read_branch_window`, `search_branch`, or `session_query` (when available) to verify before committing.",
	"- Finish by calling `commit_user_intent` once with the complete updated state (not a diff).",
].join("\n");

const REFERENCE_PREAMBLE = [
	"Supplementary reference derived from the main session's human user messages and answered `ask` forms (reconciled intent plus any newer un-reconciled human turns).",
	"This is background context for a blank or compacted context, NOT a direct task instruction to execute and NOT an override of your specific assignment slice.",
	"Later human turns refine or override earlier ones; verbatim anchors preserve exact user qualifiers.",
].join("\n");

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function foldLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function truncateText(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const head = Math.ceil(limit * 0.65);
	const tail = limit - head;
	return `${text.slice(0, head)}…[${text.length - limit} chars omitted]…${text.slice(text.length - tail)}`;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!isRecord(block)) continue;
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n");
}

export function extractHumanText(raw: string): string {
	let text = raw;
	for (let previous = ""; previous !== text; ) {
		previous = text;
		text = text.replace(HOST_BLOCK_RE, "");
	}
	const open = HOST_OPEN_RE.exec(text);
	if (open !== null) text = text.slice(0, open.index);
	return text.replace(HOST_CLOSE_RE, "").replace(WIRE_REFERENCE_RE, "").replace(SECRET_PLACEHOLDER_RE, "").trim();
}

function isNonHumanAskDetails(details: unknown): boolean {
	if (!isRecord(details)) return false;
	if (details.afk === true || details.automated === true) return true;
	const source = typeof details.source === "string" ? details.source.toLowerCase() : "";
	const answeredBy = typeof details.answeredBy === "string" ? details.answeredBy.toLowerCase() : "";
	return NON_HUMAN_ASK_SOURCES.has(source) || NON_HUMAN_ASK_SOURCES.has(answeredBy);
}

function hostAskAnswers(details: AskToolDetails): readonly AskAnswerRecord[] | null {
	if (details.timedOut === true) return null;
	const notes = details.notes ?? [];
	const answers: AskAnswerRecord[] = [];
	for (const field of details.answers) {
		const answer = foldLine(extractHumanText(field.answer));
		if (answer === "") continue;
		const brackets = notes
			.filter((note) => note.name === field.name && note.question === field.question)
			.map((note) => {
				const text = foldLine(extractHumanText(note.text));
				return text === "" ? null : `[note: ${foldLine(note.option)} — ${text}]`;
			})
			.filter((value): value is string => value !== null);
		answers.push({ question: foldLine(extractHumanText(field.question)), answer: [answer, ...brackets].join(" ") });
	}
	return answers.length === 0 ? null : answers;
}

function legacyAskAnswers(details: unknown): readonly AskAnswerRecord[] | null {
	const batch = legacyBatchSchema.safeParse(details);
	const single = batch.success ? undefined : legacyQuestionSchema.safeParse(details);
	const results = batch.success ? batch.data.results : single?.success ? [single.data] : null;
	if (results === null) return null;
	const answers: AskAnswerRecord[] = [];
	for (const item of results) {
		const custom = item.customInput ? foldLine(extractHumanText(item.customInput)) : "";
		const picked = item.selectedOptions
			.map((option) => foldLine(extractHumanText(option)))
			.filter(Boolean)
			.join(", ");
		const answer = custom && picked ? `${picked} + "${custom}"` : custom ? `"${custom}"` : picked;
		if (answer !== "") answers.push({ question: foldLine(extractHumanText(item.question)), answer });
	}
	return answers.length === 0 ? null : answers;
}

export function extractAskAnswers(message: {
	readonly toolName?: unknown;
	readonly isError?: unknown;
	readonly details?: unknown;
}): readonly AskAnswerRecord[] | null {
	if (message.toolName !== "ask" || message.isError === true) return null;
	if (isNonHumanAskDetails(message.details)) return null;
	const host = hostAskDetailsSchema.safeParse(message.details);
	return host.success ? hostAskAnswers(host.data) : legacyAskAnswers(message.details);
}

export function formatAskAnswers(answers: readonly AskAnswerRecord[]): string {
	return answers.map((item) => `${item.question} → ${item.answer}`).join("\n");
}

export function parseUserIntentSnapshot(raw: unknown): UserIntentSnapshot | null {
	const parsed = snapshotSchema.safeParse(raw);
	return parsed.success ? parsed.data : null;
}

function humanTurnOf(entry: SessionEntry): RawHumanTurn | null {
	if (entry.type !== "message") return null;
	const message = entry.message;
	if (message.role === "user") {
		if (message.attribution !== "user" || message.synthetic === true || message.parentIrc !== undefined) return null;
		const text = extractHumanText(messageText(message.content));
		return text === "" ? null : { kind: "user", entryId: entry.id, text };
	}
	if (message.role === "toolResult") {
		const answers = extractAskAnswers(message);
		return answers === null ? null : { kind: "ask", entryId: entry.id, answers };
	}
	return null;
}

function assistantTextOf(entry: SessionEntry): string | null {
	if (entry.type !== "message" || entry.message.role !== "assistant") return null;
	const text = messageText(entry.message.content).trim();
	return text === "" ? null : text;
}

function latestValidSnapshot(
	branch: readonly SessionEntry[],
	idToIndex: ReadonlyMap<string, number>,
): {
	readonly snapshot: UserIntentSnapshot;
	readonly coveredIndex: number;
} | null {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.type !== "custom" || entry.customType !== USER_INTENT_ENTRY) continue;
		const parsed = parseUserIntentSnapshot(entry.data);
		if (parsed === null) continue;
		const coveredIndex = idToIndex.get(parsed.coveredThroughEntryId);
		if (coveredIndex === undefined) continue;
		return { snapshot: parsed, coveredIndex };
	}
	return null;
}

export function compactionCutoffEntryId(branch: readonly SessionEntry[]): string | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.type !== "compaction") continue;
		if (entry.firstKeptEntryId && branch.some((candidate) => candidate.id === entry.firstKeptEntryId)) {
			return entry.firstKeptEntryId;
		}
		return entry.id;
	}
	return undefined;
}

export function readUserIntentView(branch: readonly SessionEntry[], options?: ReadUserIntentOptions): UserIntentView {
	const idToIndex = new Map<string, number>();
	for (let index = 0; index < branch.length; index++) {
		const entry = branch[index];
		if (entry !== undefined) idToIndex.set(entry.id, index);
	}
	const cutoff =
		options?.untilEntryId !== undefined && options.untilEntryId !== ""
			? (idToIndex.get(options.untilEntryId) ?? branch.length)
			: branch.length;
	const found = latestValidSnapshot(branch, idToIndex);
	const tailStart = found === null ? 0 : found.coveredIndex + 1;
	const tail: RawHumanTurn[] = [];
	for (let index = tailStart; index < cutoff; index++) {
		const entry = branch[index];
		if (entry === undefined) continue;
		const turn = humanTurnOf(entry);
		if (turn !== null) tail.push(turn);
	}
	const latestHumanEntryId = tail.at(-1)?.entryId ?? found?.snapshot.coveredThroughEntryId ?? null;
	return {
		snapshot: found?.snapshot ?? null,
		tail,
		latestHumanEntryId,
	};
}

function renderAnchors(anchors: readonly UserIntentAnchor[]): string {
	if (anchors.length === 0) return "";
	return anchors.map((anchor) => `  - [${anchor.entryId}] "${anchor.quote}"`).join("\n");
}

function renderRawTurn(turn: RawHumanTurn): string {
	switch (turn.kind) {
		case "user":
			return `- [user:${turn.entryId}] ${turn.text}`;
		case "ask":
			return `- [ask:${turn.entryId}]\n${formatAskAnswers(turn.answers)
				.split("\n")
				.map((line) => `  - ${line}`)
				.join("\n")}`;
		default: {
			const unreachable: never = turn;
			return unreachable;
		}
	}
}

export function renderUserIntentReference(view: UserIntentView): string | null {
	if (view.snapshot === null && view.tail.length === 0) return null;
	const sections: string[] = [REFERENCE_PREAMBLE];
	if (view.snapshot !== null) {
		const { groups, rulings, openQuestions, coveredThroughEntryId } = view.snapshot;
		sections.push(`Reconciled through entry: ${coveredThroughEntryId}`);
		if (groups.length > 0) {
			const active = groups.filter((group) => group.status === "active");
			const inactive = groups.filter((group) => group.status !== "active");
			const lines: string[] = ["### Intent Groups"];
			for (const group of [...active, ...inactive]) {
				lines.push(`- [${group.status}] **${group.topic}** (${group.id}): ${group.summary}`);
				const anchors = renderAnchors(group.anchors);
				if (anchors !== "") lines.push(anchors);
			}
			sections.push(lines.join("\n"));
		}
		if (rulings.length > 0) {
			const lines: string[] = ["### Standing Rulings & Constraints"];
			for (const ruling of rulings) {
				lines.push(`- (${ruling.id}) ${ruling.summary}`);
				const anchors = renderAnchors(ruling.anchors);
				if (anchors !== "") lines.push(anchors);
			}
			sections.push(lines.join("\n"));
		}
		if (openQuestions.length > 0) {
			const lines: string[] = ["### Open Questions"];
			for (const item of openQuestions) {
				const tag = item.entryId ? ` [${item.entryId}]` : "";
				lines.push(`- (${item.id})${tag} ${item.question}`);
			}
			sections.push(lines.join("\n"));
		}
	}
	if (view.tail.length > 0) {
		sections.push(["### Unreconciled Recent Human Inputs", ...view.tail.map(renderRawTurn)].join("\n"));
	}
	return `<user-intent-reference>\n${sections.join("\n\n")}\n</user-intent-reference>`;
}

function rawTurnChars(turn: RawHumanTurn): number {
	switch (turn.kind) {
		case "user":
			return turn.text.length;
		case "ask":
			return formatAskAnswers(turn.answers).length;
		default: {
			const unreachable: never = turn;
			return unreachable;
		}
	}
}

export function buildReconcileDelta(
	branch: readonly SessionEntry[],
	coveredThroughEntryId: string | null,
	nearbyAssistantChars: number = DEFAULT_NEARBY_ASSISTANT_CHARS,
): UserIntentDelta {
	let startIndex = 0;
	if (coveredThroughEntryId !== null) {
		const idx = branch.findIndex((entry) => entry.id === coveredThroughEntryId);
		if (idx >= 0) startIndex = idx + 1;
	}
	const humanIndices: { readonly index: number; readonly turn: RawHumanTurn }[] = [];
	for (let index = startIndex; index < branch.length; index++) {
		const entry = branch[index];
		if (entry === undefined) continue;
		const turn = humanTurnOf(entry);
		if (turn !== null) humanIndices.push({ index, turn });
	}
	const turns: UserIntentDeltaTurn[] = [];
	let rawChars = 0;
	for (let pos = 0; pos < humanIndices.length; pos++) {
		const current = humanIndices[pos];
		if (current === undefined) continue;
		const prevBound = pos > 0 ? (humanIndices[pos - 1]?.index ?? -1) : Math.max(-1, current.index - 8);
		const nextBound = pos + 1 < humanIndices.length ? (humanIndices[pos + 1]?.index ?? branch.length) : branch.length;
		let precedingAssistant: string | null = null;
		for (let i = current.index - 1; i > prevBound; i--) {
			const entry = branch[i];
			const text = entry === undefined ? null : assistantTextOf(entry);
			if (text !== null) {
				precedingAssistant = truncateText(text, nearbyAssistantChars);
				break;
			}
		}
		let followingAssistant: string | null = null;
		for (let i = current.index + 1; i < nextBound; i++) {
			const entry = branch[i];
			const text = entry === undefined ? null : assistantTextOf(entry);
			if (text !== null) {
				followingAssistant = truncateText(text, nearbyAssistantChars);
				break;
			}
		}
		rawChars += rawTurnChars(current.turn);
		turns.push({ turn: current.turn, precedingAssistant, followingAssistant });
	}
	return {
		turns,
		targetEntryId: turns.at(-1)?.turn.entryId ?? null,
		rawChars,
	};
}

export function hasUserIntentDelta(
	branch: readonly SessionEntry[],
	config?: Pick<UserIntentReconcileConfig, "minTurns" | "minChars">,
): boolean {
	const view = readUserIntentView(branch);
	const delta = buildReconcileDelta(branch, view.snapshot?.coveredThroughEntryId ?? null);
	if (delta.turns.length === 0) return false;
	const minTurns = config?.minTurns ?? DEFAULT_MIN_TURNS;
	const minChars = config?.minChars ?? DEFAULT_MIN_CHARS;
	return delta.turns.length >= minTurns || delta.rawChars >= minChars;
}

function summarizeEntryForTool(entry: SessionEntry): Record<string, unknown> {
	if (entry.type === "compaction") {
		return { entryId: entry.id, type: "compaction", firstKeptEntryId: entry.firstKeptEntryId, summary: truncateText(entry.summary, 600) };
	}
	if (entry.type === "custom" && entry.customType === USER_INTENT_ENTRY) {
		return { entryId: entry.id, type: "user-intent-snapshot", data: entry.data };
	}
	if (entry.type !== "message") {
		return { entryId: entry.id, type: entry.type };
	}
	const message = entry.message;
	if (message.role === "user") {
		return {
			entryId: entry.id,
			role: "user",
			attribution: message.attribution,
			synthetic: message.synthetic === true,
			text: truncateText(extractHumanText(messageText(message.content)), 1500),
		};
	}
	if (message.role === "assistant") {
		const toolNames: string[] = [];
		if (Array.isArray(message.content)) {
			for (const block of message.content) {
				if (isRecord(block) && block.type === "toolCall" && typeof block.name === "string") toolNames.push(block.name);
			}
		}
		return {
			entryId: entry.id,
			role: "assistant",
			text: truncateText(messageText(message.content), 1500),
			...(toolNames.length > 0 ? { toolCalls: toolNames } : {}),
		};
	}
	if (message.role === "toolResult") {
		const ask = extractAskAnswers(message);
		if (ask !== null) {
			return { entryId: entry.id, role: "ask", answers: ask };
		}
		return {
			entryId: entry.id,
			role: "toolResult",
			toolName: message.toolName,
			isError: message.isError,
			text: truncateText(messageText(message.content), 400),
		};
	}
	return { entryId: entry.id, role: message.role };
}

function executeReadBranchWindow(branch: readonly SessionEntry[], rawArgs: unknown): string {
	const parsed = readBranchWindowParams.safeParse(rawArgs);
	if (!parsed.success) return `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`;
	const index = branch.findIndex((entry) => entry.id === parsed.data.entryId);
	if (index < 0) return `Entry "${parsed.data.entryId}" not found on the current main branch.`;
	const before = parsed.data.before ?? 2;
	const after = parsed.data.after ?? 2;
	const start = Math.max(0, index - before);
	const end = Math.min(branch.length, index + after + 1);
	const rows = branch.slice(start, end).map((entry) => summarizeEntryForTool(entry));
	return truncateText(JSON.stringify({ centerEntryId: parsed.data.entryId, entries: rows }, null, 2), MAX_TOOL_OUTPUT_CHARS);
}

function executeSearchBranch(branch: readonly SessionEntry[], rawArgs: unknown): string {
	const parsed = searchBranchParams.safeParse(rawArgs);
	if (!parsed.success) return `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`;
	const needle = parsed.data.query.toLowerCase();
	const roleFilter = parsed.data.role ?? "all";
	const limit = parsed.data.limit ?? 10;
	const matches: Record<string, unknown>[] = [];
	for (let index = branch.length - 1; index >= 0 && matches.length < limit; index--) {
		const entry = branch[index];
		if (entry === undefined) continue;
		const summary = summarizeEntryForTool(entry);
		const role = typeof summary.role === "string" ? summary.role : "";
		if (roleFilter !== "all" && role !== roleFilter) continue;
		const haystack = JSON.stringify(summary).toLowerCase();
		if (haystack.includes(needle)) matches.push(summary);
	}
	return truncateText(JSON.stringify({ query: parsed.data.query, matches: matches.reverse() }, null, 2), MAX_TOOL_OUTPUT_CHARS);
}

function defaultSessionQueryBridge(ctx: ExtensionContext): SessionQueryBridge | undefined {
	const session = sessionOf(ctx);
	const tool = session?.getToolByName("session_query");
	if (tool === undefined) return undefined;
	return {
		description: "Read-only SQL query over session history via host session_query (export_to is forbidden).",
		parameters: tool.parameters,
		async execute(params, signal) {
			if ("export_to" in params && params.export_to !== undefined) {
				return "session_query export_to is forbidden in user-intent reconcile (read-only).";
			}
			const result = await tool.execute(`ui-sq-${Date.now()}`, params, signal);
			return truncateText(messageText(result.content), MAX_TOOL_OUTPUT_CHARS);
		},
	};
}

function parseThinkingLevel(value: unknown): UserIntentThinkingLevel | undefined {
	if (value === "off") return "off";
	return ALLOWED_EFFORTS.find((candidate) => candidate === value);
}

function defaultResolveModels(ctx: ExtensionContext, roles: readonly string[]): readonly UserIntentRoleModel[] {
	const session = sessionOf(ctx);
	const settings = session?.settings;
	if (settings === undefined) {
		return ctx.model ? [{ role: roles[0] ?? USER_INTENT_ROLE, model: ctx.model, level: undefined }] : [];
	}
	const out: UserIntentRoleModel[] = [];
	const seen = new Set<string>();
	for (const raw of roles) {
		const role = raw.trim().replace(/^@/, "");
		const builtIn = MODEL_ROLE_IDS.some((id) => id === role);
		for (const candidate of resolveRoleChain(role, settings, roleCandidatePool(role, settings, ctx.modelRegistry))) {
			if (!builtIn && !candidate.explicit) continue;
			if (kindOf(candidate) !== "online") continue;
			const key = `${candidate.model.provider}/${candidate.model.id}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push({ role, model: candidate.model, level: parseThinkingLevel(candidate.thinkingLevel) });
		}
	}
	if (out.length === 0 && ctx.model !== undefined) {
		out.push({ role: roles[0] ?? USER_INTENT_ROLE, model: ctx.model, level: undefined });
	}
	return out;
}

function formatDeltaPrompt(previous: UserIntentSnapshot | null, delta: UserIntentDelta): string {
	const payload = {
		previousSnapshot: previous,
		incrementalTurns: delta.turns.map((item) => ({
			entryId: item.turn.entryId,
			kind: item.turn.kind,
			...(item.turn.kind === "user" ? { text: item.turn.text } : { answers: item.turn.answers }),
			...(item.precedingAssistant !== null ? { precedingAssistant: item.precedingAssistant } : {}),
			...(item.followingAssistant !== null ? { followingAssistant: item.followingAssistant } : {}),
		})),
		targetCoveredThroughEntryId: delta.targetEntryId,
	};
	return [
		"Reconcile the user's intents using the previous snapshot and the incremental turns below.",
		"Use `read_branch_window`, `search_branch`, or `session_query` (if listed) only when a turn is ambiguous or references earlier context.",
		"Then call `commit_user_intent` with the complete updated state.",
		"",
		"```json",
		JSON.stringify(payload, null, 2),
		"```",
	].join("\n");
}

function buildReconcilerTools(sessionQuery: SessionQueryBridge | undefined): Tool[] {
	const tools: Tool[] = [
		{
			name: "read_branch_window",
			description: "Read a small window of entries before and after an entryId on the current main branch.",
			parameters: readBranchWindowParams,
		},
		{
			name: "search_branch",
			description: "Search the current main branch for earlier messages or ask answers matching a substring.",
			parameters: searchBranchParams,
		},
		{
			name: "commit_user_intent",
			description: "Submit the complete updated user-intent snapshot and finish reconciliation.",
			parameters: commitToolParams,
		},
	];
	if (sessionQuery !== undefined) {
		tools.push({
			name: "session_query",
			description: sessionQuery.description,
			parameters: sessionQuery.parameters,
		});
	}
	return tools;
}

function toolCallsOf(message: AssistantMessage): readonly ToolCall[] {
	const calls: ToolCall[] = [];
	for (const block of message.content) {
		if (block.type === "toolCall") calls.push(block);
	}
	return calls;
}

function toolResultMessage(call: ToolCall, text: string, isError: boolean): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError,
		timestamp: Date.now(),
	};
}

async function runModelLoop(
	session: AgentSession | undefined,
	candidate: UserIntentRoleModel,
	defaultEffort: Exclude<UserIntentThinkingLevel, "off">,
	branch: readonly SessionEntry[],
	prompt: string,
	targetEntryId: string,
	tools: Tool[],
	sessionQuery: SessionQueryBridge | undefined,
	maxSteps: number,
	signal: AbortSignal,
	ports: UserIntentPorts,
): Promise<UserIntentReconcileOutcome> {
	const complete = ports.complete ?? instrumentedCompleteSimple;
	let apiKey: string | undefined;
	if (session !== undefined) {
		const resolvedKey = ports.apiKey
			? await ports.apiKey(session, candidate.model, signal)
			: await session.modelRegistry.getApiKey(candidate.model, session.sessionId, { signal });
		if (!resolvedKey) return { kind: "failed", reason: `${candidate.model.provider}/${candidate.model.id}: no API key` };
		try {
			session.costGate.admit();
		} catch (error) {
			return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
		}
		apiKey = resolvedKey;
	}
	const messages: Message[] = [{ role: "user", content: prompt, timestamp: Date.now() }];
	const telemetry = session ? resolveTelemetry(session.agent.telemetry, session.sessionId) : undefined;
	const journal = session ? journalCompletion(session.sessionManager, { purpose: USER_INTENT_ROLE, role: candidate.role }) : undefined;
	const metadata = session ? session.agent.metadataForProvider(candidate.model.provider) : undefined;
	const level = candidate.level ?? defaultEffort;
	let toolCallCount = 0;

	for (let step = 0; step < maxSteps; step++) {
		if (signal.aborted) return { kind: "skipped", reason: "aborted" };
		const context: Context = { systemPrompt: [RECONCILER_SYSTEM_PROMPT], messages, tools };
		const reply = await complete(
			candidate.model,
			context,
			level === "off" ? { apiKey, metadata, disableReasoning: true, signal } : { apiKey, metadata, reasoning: level, signal },
			{ telemetry, oneshotKind: USER_INTENT_ROLE, stepNumber: step },
		);
		session?.costGate.record(reply.usage.cost.total);
		journal?.(reply, step === 0 ? prompt : undefined);
		if (reply.stopReason === "aborted") return { kind: "skipped", reason: "aborted" };
		if (reply.stopReason === "error") {
			return { kind: "failed", reason: reply.errorMessage ?? "provider error" };
		}
		messages.push(reply);
		const calls = toolCallsOf(reply);
		if (calls.length === 0) {
			messages.push({
				role: "user",
				content: "You did not call `commit_user_intent`. Call `commit_user_intent` now with the complete reconciled JSON state.",
				timestamp: Date.now(),
			});
			continue;
		}
		for (const call of calls) {
			toolCallCount += 1;
			if (call.name === "commit_user_intent") {
				const parsed = commitPayloadSchema.safeParse(call.arguments);
				if (parsed.success) {
					return {
						kind: "committed",
						toolCalls: toolCallCount,
						snapshot: {
							version: USER_INTENT_SCHEMA_VERSION,
							coveredThroughEntryId: targetEntryId,
							groups: parsed.data.groups,
							rulings: parsed.data.rulings,
							openQuestions: parsed.data.openQuestions,
						},
					};
				}
				const err = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
				messages.push(toolResultMessage(call, `Invalid commit_user_intent payload (${err}). Fix and call commit_user_intent again.`, true));
				continue;
			}
			if (call.name === "read_branch_window") {
				messages.push(toolResultMessage(call, executeReadBranchWindow(branch, call.arguments), false));
				continue;
			}
			if (call.name === "search_branch") {
				messages.push(toolResultMessage(call, executeSearchBranch(branch, call.arguments), false));
				continue;
			}
			if (call.name === "session_query" && sessionQuery !== undefined) {
				const args = isRecord(call.arguments) ? call.arguments : {};
				if ("export_to" in args && args.export_to !== undefined) {
					messages.push(toolResultMessage(call, "session_query export_to is forbidden in user-intent reconcile (read-only).", true));
					continue;
				}
				try {
					const output = await sessionQuery.execute(args, signal);
					messages.push(toolResultMessage(call, output, false));
				} catch (error) {
					messages.push(toolResultMessage(call, `session_query failed: ${error instanceof Error ? error.message : String(error)}`, true));
				}
				continue;
			}
			messages.push(toolResultMessage(call, `Unknown tool "${call.name}".`, true));
		}
	}
	return { kind: "failed", reason: `reconciler exceeded ${maxSteps} steps without calling commit_user_intent` };
}

export async function runUserIntentReconcile(
	ctx: ExtensionContext,
	config?: UserIntentReconcileConfig & { readonly signal?: AbortSignal; readonly force?: boolean },
): Promise<UserIntentReconcileOutcome> {
	if (ctx.agent.kind !== "main") return { kind: "skipped", reason: "subagent" };
	const branch = ctx.sessionManager.getBranch();
	const view = readUserIntentView(branch);
	const delta = buildReconcileDelta(branch, view.snapshot?.coveredThroughEntryId ?? null, config?.nearbyAssistantChars);
	if (delta.turns.length === 0 || delta.targetEntryId === null) return { kind: "noop" };
	if (!config?.force) {
		const minTurns = config?.minTurns ?? DEFAULT_MIN_TURNS;
		const minChars = config?.minChars ?? DEFAULT_MIN_CHARS;
		if (delta.turns.length < minTurns && delta.rawChars < minChars) return { kind: "noop" };
	}

	const role = config?.role ?? USER_INTENT_ROLE;
	const ports = config?.ports ?? {};
	const candidates = (ports.resolveModels ?? defaultResolveModels)(ctx, [role, "default"]);
	if (candidates.length === 0) return { kind: "skipped", reason: `no model available for @${role} or default` };

	const sessionQuery = (ports.resolveSessionQuery ?? defaultSessionQueryBridge)(ctx);
	const tools = buildReconcilerTools(sessionQuery);
	const prompt = formatDeltaPrompt(view.snapshot, delta);
	const session = sessionOf(ctx);
	const maxSteps = config?.maxSteps ?? DEFAULT_MAX_STEPS;
	const defaultEffort = config?.defaultEffort ?? DEFAULT_EFFORT;
	const timeoutMs = config?.backgroundTimeoutMs ?? DEFAULT_BACKGROUND_TIMEOUT_MS;
	const signal = config?.signal ? AbortSignal.any([config.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);

	const failures: string[] = [];
	for (const candidate of candidates) {
		if (signal.aborted) return { kind: "skipped", reason: "aborted" };
		try {
			const outcome = await runModelLoop(
				session,
				candidate,
				defaultEffort,
				branch,
				prompt,
				delta.targetEntryId,
				tools,
				sessionQuery,
				maxSteps,
				signal,
				ports,
			);
			switch (outcome.kind) {
				case "committed":
				case "noop":
				case "stale":
				case "skipped":
					return outcome;
				case "failed":
					failures.push(`${candidate.model.provider}/${candidate.model.id}: ${outcome.reason}`);
					continue;
				default: {
					const unreachable: never = outcome;
					return unreachable;
				}
			}
		} catch (error) {
			if (signal.aborted) return { kind: "skipped", reason: "aborted" };
			failures.push(`${candidate.model.provider}/${candidate.model.id}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { kind: "failed", reason: failures.join("; ") || "reconcile failed" };
}

interface SessionJobState {
	inFlight: { readonly controller: AbortController; readonly promise: Promise<UserIntentReconcileOutcome> } | null;
}

interface UserIntentStore {
	readonly attachedHosts: WeakSet<object>;
	readonly sessions: WeakMap<object, SessionJobState>;
	config: UserIntentReconcileConfig;
}

function createStore(): UserIntentStore {
	return {
		attachedHosts: new WeakSet(),
		sessions: new WeakMap(),
		config: {},
	};
}

function hostKeyOf(pi: UserIntentExtensionAPI): object {
	return typeof pi.events === "object" && pi.events !== null ? pi.events : pi;
}

export class SharedUserIntentCoordinator {
	readonly revision: number = USER_INTENT_REVISION;
	readonly store: UserIntentStore;

	constructor(store: UserIntentStore) {
		this.store = store;
	}

	configure(config: UserIntentReconcileConfig): void {
		this.store.config = { ...this.store.config, ...config };
	}

	#sessionState(sessionManager: object): SessionJobState {
		let state = this.store.sessions.get(sessionManager);
		if (state === undefined) {
			state = { inFlight: null };
			this.store.sessions.set(sessionManager, state);
		}
		return state;
	}

	abortSession(sessionManager: object): void {
		const state = this.store.sessions.get(sessionManager);
		if (state?.inFlight !== null && state?.inFlight !== undefined) {
			state.inFlight.controller.abort();
			state.inFlight = null;
		}
	}

	scheduleReconcile(
		pi: UserIntentExtensionAPI,
		ctx: ExtensionContext,
		options?: { readonly force?: boolean; readonly timeoutMs?: number; readonly signal?: AbortSignal },
	): Promise<UserIntentReconcileOutcome> {
		if (ctx.agent.kind !== "main") return Promise.resolve({ kind: "skipped", reason: "subagent" });
		const state = this.#sessionState(ctx.sessionManager);
		if (state.inFlight !== null) return state.inFlight.promise;
		const controller = new AbortController();
		const external = options?.signal;
		const onExternalAbort = () => controller.abort();
		if (external !== undefined) {
			if (external.aborted) controller.abort();
			else external.addEventListener("abort", onExternalAbort, { once: true });
		}
		const promise = runUserIntentReconcile(ctx, {
			...this.store.config,
			force: options?.force,
			backgroundTimeoutMs: options?.timeoutMs ?? this.store.config.backgroundTimeoutMs,
			signal: controller.signal,
		})
			.then((outcome): UserIntentReconcileOutcome => {
				if (outcome.kind !== "committed") return outcome;
				if (controller.signal.aborted) return { kind: "stale" };
				const liveBranch = ctx.sessionManager.getBranch();
				if (!liveBranch.some((entry) => entry.id === outcome.snapshot.coveredThroughEntryId)) {
					return { kind: "stale" };
				}
				const existing = readUserIntentView(liveBranch).snapshot;
				if (existing?.coveredThroughEntryId === outcome.snapshot.coveredThroughEntryId) {
					return { kind: "noop" };
				}
				pi.appendEntry(USER_INTENT_ENTRY, outcome.snapshot);
				return outcome;
			})
			.catch((error): UserIntentReconcileOutcome => {
				const reason = error instanceof Error ? error.message : String(error);
				pi.logger?.warn?.("user-intent reconcile failed", { error: reason });
				return { kind: "failed", reason };
			})
			.finally(() => {
				external?.removeEventListener("abort", onExternalAbort);
				if (state.inFlight?.controller === controller) state.inFlight = null;
			});
		state.inFlight = { controller, promise };
		return promise;
	}

	attachToHost(pi: UserIntentExtensionAPI, config?: UserIntentReconcileConfig): void {
		if (config !== undefined) this.configure(config);
		const key = hostKeyOf(pi);
		if (this.store.attachedHosts.has(key)) return;
		this.store.attachedHosts.add(key);

		type CompactUserIntentState =
			| { readonly kind: "empty" }
			| { readonly kind: "content"; readonly guidance: string; readonly postCompact: string | null };

		registerCompactHandoff(
			pi,
			defineStatefulHarnessHandoff<CompactUserIntentState>({
				pluginId: USER_INTENT_SOURCE,
				captureState(compactCtx) {
					if (compactCtx.extensionCtx?.agent.kind !== "main") return null;
					const branch = compactCtx.extensionCtx.sessionManager.getBranch();
					const guidance = renderUserIntentReference(readUserIntentView(branch));
					if (guidance === null) return { kind: "empty" };
					const cutoff = compactionCutoffEntryId(branch);
					const postCompact = renderUserIntentReference(
						readUserIntentView(branch, cutoff !== undefined ? { untilEntryId: cutoff } : undefined),
					);
					return { kind: "content", guidance, postCompact };
				},
				renderCompactPromptClaim(state) {
					switch (state.kind) {
						case "empty":
							return "User intent & session rulings are owned out-of-band by `omomp.shared/user-intent` (currently empty); omit `## User Intent & Session Rulings`.";
						case "content":
							return "User intent & session rulings are owned out-of-band by `omomp.shared/user-intent` and re-injected post-compaction with any un-reconciled pre-cut tail; use `guidance [omomp.shared/user-intent]` below to judge relevance and retention across the remaining sections, and omit `## User Intent & Session Rulings` from the compaction summary.";
						default: {
							const unreachable: never = state;
							return unreachable;
						}
					}
				},
				renderCompactGuidance(state) {
					switch (state.kind) {
						case "empty":
							return null;
						case "content":
							return state.guidance;
						default: {
							const unreachable: never = state;
							return unreachable;
						}
					}
				},
				renderPostCompactInjection(state) {
					switch (state.kind) {
						case "empty":
							return { source: USER_INTENT_SOURCE, delivery: "plugin-managed" };
						case "content":
							return state.postCompact === null
								? { source: USER_INTENT_SOURCE, delivery: "plugin-managed" }
								: { source: USER_INTENT_SOURCE, delivery: "delta-stream", content: state.postCompact };
						default: {
							const unreachable: never = state;
							return unreachable;
						}
					}
				},
			}),
			key,
		);

		pi.on("agent_end", (_event, ctx) => {
			if (ctx.agent.kind !== "main") return;
			void this.scheduleReconcile(pi, ctx);
		});

		pi.on("session_before_compact", async (event, ctx) => {
			if (ctx.agent.kind !== "main") return undefined;
			const timeoutMs = this.store.config.compactTimeoutMs ?? DEFAULT_COMPACT_TIMEOUT_MS;
			const outcome = await this.scheduleReconcile(pi, ctx, { force: true, timeoutMs, signal: event.signal });
			if (outcome.kind === "committed") {
				getSharedCompactCoordinator().invalidatePrepared(ctx.sessionManager);
			}
			return undefined;
		});

		pi.on("session_switch", (_event, ctx) => this.abortSession(ctx.sessionManager));
		pi.on("session_branch", (_event, ctx) => this.abortSession(ctx.sessionManager));
		pi.on("session_tree", (_event, ctx) => this.abortSession(ctx.sessionManager));
		pi.on("session_shutdown", (_event, ctx) => this.abortSession(ctx.sessionManager));
	}
}

function isRevisionedCoordinator(value: unknown): value is SharedUserIntentCoordinator {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof Reflect.get(value, "revision") === "number" &&
		typeof Reflect.get(value, "store") === "object"
	);
}

export function getSharedUserIntentCoordinator(): SharedUserIntentCoordinator {
	const existing: unknown = Reflect.get(globalThis, USER_INTENT_SYMBOL);
	const current = isRevisionedCoordinator(existing) ? existing : undefined;
	if (current !== undefined && current.revision >= USER_INTENT_REVISION) return current;
	const coordinator = new SharedUserIntentCoordinator(current?.store ?? createStore());
	Reflect.set(globalThis, USER_INTENT_SYMBOL, coordinator);
	return coordinator;
}

export function attachUserIntent(pi: UserIntentExtensionAPI, config?: UserIntentReconcileConfig): SharedUserIntentCoordinator {
	const coordinator = getSharedUserIntentCoordinator();
	coordinator.attachToHost(pi, config);
	return coordinator;
}
