// Placing this
// file in `extensions/` would load it with the native batch, and the config
// entry would be dropped as a duplicate path.

import * as fs from "node:fs";
import type { Agent } from "@oh-my-pi/pi-agent-core";
import { resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { type ExtensionAPI, type ExtensionContext, z } from "@oh-my-pi/pi-coding-agent";
import { errorText } from "../../extensions/_shared/errors.ts";
import { tr } from "../../extensions/_shared/i18n.ts";
import { createDeltaStream, type Delta } from "../../extensions/_shared/omomp-shared/context-delta.ts";
import {
	CONDITION_KEYS,
	type ConditionProblem,
	conditionsApply,
	parseSessionConditions,
	type SessionConditions,
} from "../../extensions/_shared/prompt-conditions.ts";
import { promptRebuildSettled, rewriteBasePrompt } from "../../extensions/_shared/prompt-rebuild.ts";
import { discoverSpecFiles } from "../../extensions/_shared/spec-files.ts";
import {
	type Edit,
	headToRepeat,
	promptEdits,
	recordSentHead,
	renderEdit,
	type SentRequest,
	samePrompt,
	sessionOf,
} from "./sent-prompt.ts";
import { keepSentTools, sameToolSet } from "./sent-tools.ts";

const FILE_PATTERN = /^REPLACE-SYSTEM-.+\.ya?ml$/i;
const DIGIT = /^[0-9]$/;

const mappingSchema = z.record(z.string(), z.unknown()).refine((value) => !Array.isArray(value));
const CONDITION_KEY_SET: ReadonlySet<string> = new Set(CONDITION_KEYS);

type Matcher =
	| { readonly kind: "literal"; readonly text: string }
	| { readonly kind: "regex"; readonly pattern: RegExp; readonly tokens: readonly Token[] };

type Token =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "match" }
	| { readonly kind: "before" }
	| { readonly kind: "after" }
	| { readonly kind: "group"; readonly digits: string }
	| { readonly kind: "named"; readonly name: string; readonly fallback: readonly Token[] };

interface Rule {
	readonly label: string;
	readonly matcher: Matcher;
	readonly replace: string;
	readonly conditions: SessionConditions;
}

type Parse<T> = { readonly kind: "ok"; readonly value: T } | { readonly kind: "invalid"; readonly reason: string };

const PREAMBLE = "OMP's system prompt keeps its original text. In this session, read it with these edits, applied in the order listed:";

const reported = new Set<string>();

function describeProblem(problem: ConditionProblem): string {
	switch (problem.kind) {
		case "missing":
			return tr(`${problem.key} is missing`, `缺少 ${problem.key}`);
		case "empty":
			return tr(`${problem.key} lists nothing`, `${problem.key} 未列出任何值`);
		case "relative":
			return tr(
				`${problem.key} pattern "${problem.pattern}" must be absolute or start with ~/`,
				`${problem.key} 模式“${problem.pattern}”必须是绝对路径或以 ~/ 开头`,
			);
		case "badRegex":
			return tr(`${problem.key} is not a valid regex: ${problem.detail}`, `${problem.key} 不是有效正则表达式：${problem.detail}`);
		case "badChoice":
			return tr(
				`${problem.key} may list only ${problem.allowed.join(", ")}, not "${problem.value}"`,
				`${problem.key} 只能列出 ${problem.allowed.join("、")}，不能是“${problem.value}”`,
			);
		case "badInject":
			return tr(`${problem.key} is not accepted here`, `此处不接受 ${problem.key}`);
		default: {
			const unreachable: never = problem;
			return unreachable;
		}
	}
}

function parseMatcher(record: Readonly<Record<string, unknown>>, at: string, replace: string): Parse<Matcher> {
	const { literal, regex } = record;
	if ((literal === undefined) === (regex === undefined)) {
		return { kind: "invalid", reason: tr(`${at}: set exactly one of literal and regex`, `${at}：literal 与 regex 必须且只能设置一个`) };
	}
	if (literal !== undefined) {
		if (typeof literal !== "string" || literal === "") {
			return { kind: "invalid", reason: tr(`${at}: literal must be a non-empty string`, `${at}：literal 必须是非空字符串`) };
		}
		return { kind: "ok", value: { kind: "literal", text: literal } };
	}
	if (typeof regex !== "string" || regex === "") {
		return { kind: "invalid", reason: tr(`${at}: regex must be a non-empty string`, `${at}：regex 必须是非空字符串`) };
	}
	try {
		return { kind: "ok", value: { kind: "regex", pattern: new RegExp(regex, "g"), tokens: parseTemplate(replace) } };
	} catch (error) {
		const detail = errorText(error);
		return { kind: "invalid", reason: tr(`${at}: invalid regex: ${detail}`, `${at}：正则无效：${detail}`) };
	}
}

function parseRule(value: unknown, path: string, index: number): Parse<Rule> {
	const at = `[${index}]`;
	const mapping = mappingSchema.safeParse(value);
	if (!mapping.success) return { kind: "invalid", reason: tr(`${at} is not a mapping`, `${at} 不是映射`) };
	const record = mapping.data;
	const fields: Record<string, string> = {};
	for (const [key, raw] of Object.entries(record)) {
		if (key === "literal" || key === "regex" || key === "replace") continue;
		if (!CONDITION_KEY_SET.has(key)) return { kind: "invalid", reason: tr(`${at}: unknown key ${key}`, `${at}：未知键 ${key}`) };
		if (typeof raw !== "string") return { kind: "invalid", reason: tr(`${at}: ${key} must be a string`, `${at}：${key} 必须是字符串`) };
		fields[key] = raw;
	}
	if (typeof record.replace !== "string") {
		return { kind: "invalid", reason: tr(`${at}: replace must be a string`, `${at}：replace 必须是字符串`) };
	}
	const matcher = parseMatcher(record, at, record.replace);
	if (matcher.kind === "invalid") return matcher;
	const conditions = parseSessionConditions(fields, { kind: "default", targets: [{ kind: "all" }] }, "yaml");
	if (conditions.kind === "invalid") return { kind: "invalid", reason: `${at}: ${describeProblem(conditions.problem)}` };
	const shown = matcher.value.kind === "literal" ? `literal ${JSON.stringify(matcher.value.text)}` : `regex ${matcher.value.pattern}`;
	return {
		kind: "ok",
		value: { label: `${path}${at} ${shown}`, matcher: matcher.value, replace: record.replace, conditions: conditions.value },
	};
}

interface ParsedFile {
	readonly signature: string;
	readonly parsed: Parse<readonly Rule[]>;
}

function unreadable(error: unknown): Parse<readonly Rule[]> {
	const detail = errorText(error);
	return { kind: "invalid", reason: tr(`unreadable or not YAML: ${detail}`, `无法读取或不是 YAML：${detail}`) };
}

function parseRuleText(text: string, path: string): Parse<readonly Rule[]> {
	let data: unknown;
	try {
		data = Bun.YAML.parse(text.replace(/^\uFEFF/, ""));
	} catch (error) {
		return unreadable(error);
	}
	if (!Array.isArray(data))
		return { kind: "invalid", reason: tr("the file must be a YAML sequence of rules", "文件必须是规则组成的 YAML 序列") };
	const rules: Rule[] = [];
	for (const [index, value] of data.entries()) {
		const rule = parseRule(value, path, index);
		if (rule.kind === "invalid") return rule;
		rules.push(rule.value);
	}
	return { kind: "ok", value: rules };
}

async function loadRuleFile(path: string, parsedFiles: Map<string, ParsedFile>): Promise<Parse<readonly Rule[]>> {
	let signature: string;
	try {
		const stats = await fs.promises.stat(path);
		signature = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
	} catch (error) {
		parsedFiles.delete(path);
		return unreadable(error);
	}
	const cached = parsedFiles.get(path);
	if (cached?.signature === signature) return cached.parsed;
	let parsed: Parse<readonly Rule[]>;
	try {
		parsed = parseRuleText(await fs.promises.readFile(path, "utf8"), path);
	} catch (error) {
		parsedFiles.delete(path);
		return unreadable(error);
	}
	parsedFiles.set(path, { signature, parsed });
	return parsed;
}

function warn(pi: ExtensionAPI, ctx: ExtensionContext, key: string, english: string, chinese: string): void {
	if (reported.has(key)) return;
	reported.add(key);
	pi.logger.warn(english);
	const notice = tr(english, chinese);
	if (ctx.hasUI) ctx.ui.notify(notice, "warning");
	else process.stderr.write(`${notice}\n`);
}

function parseTemplate(template: string): readonly Token[] {
	const tokens: Token[] = [];
	let text = "";
	let at = 0;
	const flush = (): void => {
		if (text === "") return;
		tokens.push({ kind: "text", text });
		text = "";
	};
	while (at < template.length) {
		const char = template.charAt(at);
		const next = template.charAt(at + 1);
		if (char !== "$" || next === "") {
			text += char;
			at += 1;
			continue;
		}
		switch (next) {
			case "$":
				text += "$";
				at += 2;
				continue;
			case "&":
				flush();
				tokens.push({ kind: "match" });
				at += 2;
				continue;
			case "`":
				flush();
				tokens.push({ kind: "before" });
				at += 2;
				continue;
			case "'":
				flush();
				tokens.push({ kind: "after" });
				at += 2;
				continue;
			case "<": {
				const close = template.indexOf(">", at + 2);
				if (close < 0) {
					text += "$";
					at += 1;
					continue;
				}
				flush();
				const name = template.slice(at + 2, close);
				tokens.push({ kind: "named", name, fallback: parseTemplate(`<${name}>`) });
				at = close + 1;
				continue;
			}
			default: {
				if (!DIGIT.test(next)) {
					text += "$";
					at += 1;
					continue;
				}
				const second = template.charAt(at + 2);
				const digits = DIGIT.test(second) ? `${next}${second}` : next;
				flush();
				tokens.push({ kind: "group", digits });
				at += 1 + digits.length;
				continue;
			}
		}
	}
	flush();
	return tokens;
}

function isNamedCaptures(value: unknown): value is Readonly<Record<string, string | undefined>> {
	return typeof value === "object" && value !== null;
}

function textAt(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function expand(tokens: readonly Token[], args: readonly unknown[], block: string): string {
	const last = args[args.length - 1];
	const groups = isNamedCaptures(last) ? last : undefined;
	const captures = args.length - 3 - (groups === undefined ? 0 : 1);
	const offsetArg = args[captures + 1];
	const offset = typeof offsetArg === "number" ? offsetArg : 0;
	const matched = textAt(args[0]);
	let out = "";
	for (const token of tokens) {
		switch (token.kind) {
			case "text":
				out += token.text;
				break;
			case "match":
				out += matched;
				break;
			case "before":
				out += block.slice(0, offset);
				break;
			case "after":
				out += block.slice(offset + matched.length);
				break;
			case "group": {
				const two = token.digits.length === 2 ? Number(token.digits) : 0;
				if (two > 0 && two <= captures) {
					out += textAt(args[two]);
					break;
				}
				const one = Number(token.digits.charAt(0));
				if (one > 0 && one <= captures) {
					out += textAt(args[one]);
					if (token.digits.length === 2) out += token.digits.charAt(1);
					break;
				}
				out += `$${token.digits}`;
				break;
			}
			case "named":
				out += groups === undefined ? `$${expand(token.fallback, args, block)}` : (groups[token.name] ?? "");
				break;
			default: {
				const unreachable: never = token;
				return unreachable;
			}
		}
	}
	return out;
}

function replaceIn(block: string, rule: Rule): { readonly text: string; readonly hits: number } {
	const matcher = rule.matcher;
	switch (matcher.kind) {
		case "literal": {
			const pieces = block.split(matcher.text);
			if (pieces.length === 1) return { text: block, hits: 0 };
			return { text: pieces.join(rule.replace), hits: pieces.length - 1 };
		}
		case "regex": {
			let hits = 0;
			const text = block.replace(matcher.pattern, (...args: unknown[]): string => {
				hits += 1;
				return expand(matcher.tokens, args, block);
			});
			return { text, hits };
		}
		default: {
			const unreachable: never = matcher;
			return unreachable;
		}
	}
}

function applyRule(blocks: readonly string[], rule: Rule): { readonly blocks: readonly string[]; readonly hits: number } {
	let hits = 0;
	let next: string[] | undefined;
	for (const [index, block] of blocks.entries()) {
		const applied = replaceIn(block, rule);
		hits += applied.hits;
		if (applied.hits === 0) continue;
		next ??= [...blocks];
		next[index] = applied.text;
	}
	return { blocks: next ?? blocks, hits };
}

async function applyRules(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	systemPrompt: readonly string[],
	parsedFiles: Map<string, ParsedFile>,
): Promise<readonly string[]> {
	let blocks = systemPrompt;
	const delegation = ctx.model === undefined ? undefined : resolveDelegationBias(ctx.model);
	const files = await Promise.all(
		discoverSpecFiles(FILE_PATTERN, import.meta.dir, ctx.cwd).map(async (path) => ({
			path,
			parsed: await loadRuleFile(path, parsedFiles),
		})),
	);
	for (const { path, parsed } of files) {
		if (parsed.kind === "invalid") {
			warn(
				pi,
				ctx,
				`${path}\0${parsed.reason}`,
				`system-prompt-replace: skipped ${path}: ${parsed.reason}`,
				`system-prompt-replace：跳过 ${path}：${parsed.reason}`,
			);
			continue;
		}
		for (const rule of parsed.value) {
			if (!conditionsApply(rule.conditions, ctx, delegation)) continue;
			const result = applyRule(blocks, rule);
			blocks = result.blocks;
			if (result.hits === 0 && ctx.agent.kind === "main") {
				warn(
					pi,
					ctx,
					rule.label,
					`system-prompt-replace: ${rule.label} found no target in the system prompt`,
					`system-prompt-replace：系统提示词中未找到 ${rule.label} 的目标`,
				);
			}
		}
	}
	return blocks;
}

interface Wanted {
	readonly base: readonly string[];
	readonly model: ExtensionContext["model"];
	readonly blocks: readonly string[];
	readonly laterEdits: readonly Edit[];
	readonly from: "base" | "other-extension";
}

function promptDelta(sent: readonly string[], wanted: Wanted): Delta {
	const edits = samePrompt(sent, wanted.blocks) ? wanted.laterEdits : [...promptEdits(sent, wanted.blocks), ...wanted.laterEdits];
	return edits.length === 0 ? { kind: "none" } : { kind: "text", body: [PREAMBLE, ...edits.map(renderEdit)].join("\n\n") };
}

export default function systemPromptReplace(pi: ExtensionAPI): void {
	const deltas = createDeltaStream("omp-config/system-prompt-replace");
	const parsedFiles = new Map<string, ParsedFile>();
	const tools = keepSentTools(pi);
	let wanted: Wanted | undefined;
	let offered: readonly string[] | undefined;
	let dispatched: SentRequest | undefined;
	let compared: { readonly sent: readonly string[]; readonly wanted: Wanted; readonly delta: Delta } | undefined;
	let detach: (() => void) | undefined;
	let request: "awaited" | "recorded" = "recorded";

	const currentWanted = async (ctx: ExtensionContext): Promise<Wanted> => {
		const base = sessionOf(ctx)?.baseSystemPrompt ?? ctx.getSystemPrompt();
		if (wanted !== undefined && wanted.model === ctx.model && (wanted.from === "other-extension" || samePrompt(wanted.base, base))) {
			return wanted;
		}
		const blocks = await applyRules(pi, ctx, rewriteBasePrompt(ctx, base), parsedFiles);
		wanted = { base, model: ctx.model, blocks, laterEdits: [], from: "base" };
		return wanted;
	};

	const deltaFrom = (sent: readonly string[], current: Wanted): Delta => {
		if (compared === undefined || compared.wanted !== current || !samePrompt(compared.sent, sent)) {
			compared = { sent, wanted: current, delta: promptDelta(sent, current) };
		}
		return compared.delta;
	};

	const send = (agent: Agent, prompt: readonly string[]): void => {
		if (samePrompt(agent.state.systemPrompt, prompt)) return;
		// CACHE-PREFIX-EXEMPT(system-prompt): repeats the last request's system prompt while its cached prefix lasts and sends what changed as a delta
		agent.setSystemPrompt([...prompt]);
	};

	const foldHeldChange = async (ctx: ExtensionContext): Promise<boolean> => {
		const session = sessionOf(ctx);
		if (!session?.headChangeHeld) return false;
		const head = headToRepeat(ctx);
		const live = session.agent.liveWireTools();
		if (head?.wire === undefined || live === undefined || !sameToolSet(head.wire, live)) return false;
		const before = session.baseSystemPrompt;
		await session.forceHeadFold();
		send(session.agent, head.systemPrompt);
		tools.settle(session.agent, head.wire);
		return !samePrompt(before, session.baseSystemPrompt);
	};

	const noteLaterRewrite = (agent: Agent, ctx: ExtensionContext): void => {
		const left = offered;
		offered = undefined;
		const current = agent.state.systemPrompt;
		if (left === undefined || wanted === undefined || samePrompt(current, left)) return;
		if (samePrompt(current, sessionOf(ctx)?.baseSystemPrompt ?? current)) return;
		wanted = samePrompt(left, wanted.blocks)
			? { ...wanted, blocks: current, from: "other-extension" }
			: { ...wanted, laterEdits: promptEdits(left, current), from: "other-extension" };
	};

	const keepHead = async (agent: Agent, ctx: ExtensionContext): Promise<void> => {
		try {
			noteLaterRewrite(agent, ctx);
			await foldHeldChange(ctx);
			const repeated = headToRepeat(ctx);
			if (repeated === undefined) await promptRebuildSettled(ctx);
			send(agent, repeated?.systemPrompt ?? (await currentWanted(ctx)).blocks);
			tools.settle(agent, repeated?.wire);
		} catch (error) {
			pi.logger.warn("system-prompt-replace: cannot keep the sent request head", { error: errorText(error) });
		}
		dispatched = { systemPrompt: agent.state.systemPrompt, wire: agent.wireTools };
	};

	const attach = (ctx: ExtensionContext): void => {
		const agent = sessionOf(ctx)?.agent;
		if (detach === undefined && agent !== undefined) detach = agent.addBeforeModelCallHook(() => keepHead(agent, ctx));
	};

	pi.on("session_start", (_event, ctx) => attach(ctx));
	pi.on("session_shutdown", () => {
		detach?.();
		detach = undefined;
	});
	pi.on("turn_start", () => {
		request = "awaited";
		deltas.turnStarted();
	});
	// CACHE-PREFIX-EXEMPT(system-prompt): repeats the last request's system prompt while its cached prefix lasts and sends what changed as a delta
	pi.on("before_agent_start", async (event, ctx) => {
		attach(ctx);
		if (event.reason === "revive") return;
		try {
			await promptRebuildSettled(ctx);
			if (await foldHeldChange(ctx)) return { systemPrompt: [...event.systemPrompt] };
			const base = sessionOf(ctx)?.baseSystemPrompt ?? event.systemPrompt;
			const blocks = await applyRules(pi, ctx, event.systemPrompt, parsedFiles);
			const from = samePrompt(rewriteBasePrompt(ctx, base), event.systemPrompt) ? "base" : "other-extension";
			wanted = { base, model: ctx.model, blocks, laterEdits: [], from };
			const sent = headToRepeat(ctx)?.systemPrompt ?? blocks;
			offered = sent;
			const told = deltas.atPrompt(ctx, deltaFrom(sent, wanted));
			return samePrompt(sent, event.systemPrompt) ? told : { systemPrompt: [...sent], ...told };
		} catch (error) {
			pi.logger.warn("system-prompt-replace: cannot deliver edits", { error: errorText(error) });
		}
	});
	pi.on("after_provider_response", (_event, ctx) => {
		if (request === "recorded" || dispatched === undefined) return;
		request = "recorded";
		try {
			recordSentHead(pi, ctx, dispatched);
		} catch (error) {
			pi.logger.warn("system-prompt-replace: cannot record the sent request head", { error: errorText(error) });
		}
	});
	pi.on("tool_result", async (_event, ctx) => {
		try {
			await foldHeldChange(ctx);
			const sent = dispatched?.systemPrompt ?? ctx.getSystemPrompt();
			return deltas.afterTools(ctx, deltaFrom(sent, await currentWanted(ctx)));
		} catch (error) {
			pi.logger.warn("system-prompt-replace: cannot deliver edits", { error: errorText(error) });
		}
	});
	tools.deliver();
}
