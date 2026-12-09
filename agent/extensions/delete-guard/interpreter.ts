import { EMPTY_CARRY } from "../_shared/eval-js-launches.ts";
import type { ArgvWord } from "./classify.ts";
import { classifyJs } from "./eval-js.ts";
import { classifyPy } from "./eval-py.ts";
import { heredocText, STDIN_SCRIPT, type StdinSource, stdinLabel } from "./posix-parse.ts";
import { ALLOW, AMBIGUITY_BUDGET, absurd, block, type Fragment, MAX_DEPTH, SYSTEM_SHELL, tooDeep, type Verdict } from "./verdict.ts";

export type InterpreterKind = "python" | "node" | "bun" | "deno" | "perl" | "ruby";

const PATTERNS: ReadonlyArray<readonly [RegExp, InterpreterKind]> = [
	[/^python(\d+(\.\d+)*)?$/, "python"],
	[/^node\d*$/, "node"],
	[/^bun$/, "bun"],
	[/^deno$/, "deno"],
	[/^perl(\d+(\.\d+)*)?$/, "perl"],
	[/^ruby(\d+(\.\d+)*)?$/, "ruby"],
];

export function interpreterKind(program: string): InterpreterKind | null {
	return PATTERNS.find(([pattern]) => pattern.test(program))?.[1] ?? null;
}

type Step =
	| { readonly kind: "flag" }
	| { readonly kind: "value"; readonly attached: string | null }
	| { readonly kind: "code"; readonly attached: string | null; readonly ends: boolean }
	| { readonly kind: "module" }
	| { readonly kind: "query" }
	| { readonly kind: "unknown" };

type NoScript = "readsStdin" | "exits";

type Spec = {
	readonly operand: "file" | "code";
	readonly option: (word: string) => Step;
};

type Env = {
	readonly kind: InterpreterKind;
	readonly depth: number;
	readonly fragment: Fragment;
	readonly stdin: StdinSource | null;
};

const REMOTE_SPECIFIER = /^(?:data|https?|ftp|blob):/i;

const FLAG: Step = { kind: "flag" };
const QUERY: Step = { kind: "query" };
const UNKNOWN: Step = { kind: "unknown" };

const VERSION_HELP_LONG: ReadonlySet<string> = new Set(["--version", "--help"]);

const PYTHON_QUERY_LONG: ReadonlySet<string> = new Set(["--version", "--help", "--help-all", "--help-env", "--help-xoptions"]);

const attachedRest = (word: string, index: number): string | null => (word.length > index + 1 ? word.slice(index + 1) : null);

function longOption(word: string): { readonly name: string; readonly attached: string | null } {
	const eq = word.indexOf("=");
	return eq === -1 ? { name: word, attached: null } : { name: word.slice(0, eq), attached: word.slice(eq + 1) };
}

const PYTHON: Spec = {
	operand: "file",
	option(word) {
		if (word.startsWith("--")) return PYTHON_QUERY_LONG.has(word) ? QUERY : UNKNOWN;
		let step: Step = FLAG;
		for (let j = 1; j < word.length; j++) {
			const letter = word.charAt(j);
			if (letter === "c") return { kind: "code", attached: attachedRest(word, j), ends: true };
			if (letter === "m") return { kind: "module" };
			if (letter === "W" || letter === "X") return { kind: "value", attached: attachedRest(word, j) };
			if (letter === "V" || letter === "h" || letter === "?") step = QUERY;
		}
		return step;
	},
};

const NODE_VALUE_LONG: ReadonlySet<string> = new Set([
	"--require",
	"--import",
	"--loader",
	"--experimental-loader",
	"--input-type",
	"--conditions",
	"--title",
]);

const NODE: Spec = {
	operand: "file",
	option(word) {
		if (word.startsWith("--")) {
			const { name, attached } = longOption(word);
			if (name === "--eval" || name === "--print") return { kind: "code", attached, ends: false };
			if (NODE_VALUE_LONG.has(name)) return { kind: "value", attached };
			if (attached !== null) return FLAG;
			return VERSION_HELP_LONG.has(name) ? QUERY : UNKNOWN;
		}
		if (word === "-e" || word === "-p") return { kind: "code", attached: null, ends: false };
		let step: Step = FLAG;
		for (let j = 1; j < word.length; j++) {
			const letter = word.charAt(j);
			if (letter === "e") return { kind: "code", attached: attachedRest(word, j), ends: false };
			if (letter === "r" || letter === "C") return { kind: "value", attached: attachedRest(word, j) };
			if (letter === "v" || letter === "h") step = QUERY;
		}
		return step;
	},
};

const DENO_VALUE_LONG: ReadonlySet<string> = new Set([
	"--config",
	"--import-map",
	"--log-level",
	"--ext",
	"--seed",
	"--location",
	"--cert",
	"--lock",
	"--eval-file",
]);

const DENO: Spec = {
	operand: "file",
	option(word) {
		if (word.startsWith("--")) {
			const { name, attached } = longOption(word);
			if (name === "--eval") return { kind: "code", attached, ends: false };
			if (DENO_VALUE_LONG.has(name)) return { kind: "value", attached };
			if (attached !== null) return FLAG;
			return VERSION_HELP_LONG.has(name) ? QUERY : UNKNOWN;
		}
		let step: Step = FLAG;
		for (let j = 1; j < word.length; j++) {
			const letter = word.charAt(j);
			if (letter === "c" || letter === "L") return { kind: "value", attached: attachedRest(word, j) };
			if (letter === "V" || letter === "v" || letter === "h") step = QUERY;
		}
		return step;
	},
};

const DENO_EVAL: Spec = { ...DENO, operand: "code" };

const PERL: Spec = {
	operand: "file",
	option(word) {
		if (word.startsWith("--")) return VERSION_HELP_LONG.has(word) ? QUERY : UNKNOWN;
		let step: Step = FLAG;
		for (let j = 1; j < word.length; j++) {
			const letter = word.charAt(j);
			if (letter === "e" || letter === "E" || letter === "M") {
				return { kind: "code", attached: attachedRest(word, j), ends: false };
			}
			if (letter === "m" || letter === "I") return { kind: "value", attached: attachedRest(word, j) };
			if (letter === "V" && word.charAt(j + 1) === ":") return QUERY;
			if ("ixFDC".includes(letter)) return step;
			if ("vhV".includes(letter)) {
				step = QUERY;
				continue;
			}
			if (letter === "l" || letter === "0") while (j + 1 < word.length && /\d/.test(word.charAt(j + 1))) j++;
		}
		return step;
	},
};

const RUBY: Spec = {
	operand: "file",
	option(word) {
		if (word.startsWith("--")) return VERSION_HELP_LONG.has(word) ? QUERY : UNKNOWN;
		let step: Step = FLAG;
		for (let j = 1; j < word.length; j++) {
			const letter = word.charAt(j);
			if (letter === "e") return { kind: "code", attached: attachedRest(word, j), ends: false };
			if (letter === "r" || letter === "I" || letter === "C" || letter === "E") {
				return { kind: "value", attached: attachedRest(word, j) };
			}
			if ("KFWx".includes(letter)) return step;
			if (letter === "v" || letter === "h") step = QUERY;
			if (letter === "0") while (j + 1 < word.length && /\d/.test(word.charAt(j + 1))) j++;
		}
		return step;
	},
};

const NAMED_DELETE = /\b(?:unlink|rmtree|remove_tree)\b|\b(?:File|FileUtils)(?:\.|::)(?:delete|rm\w*|remove_entry\w*)\b/;

function scanNamedDeletes(code: string, fragment: Fragment): Verdict {
	const match = NAMED_DELETE.exec(code);
	return match === null ? ALLOW : block("delete", fragment, `\`${match[0]}\` deletes files`);
}

function classifyInline(env: Env, code: ArgvWord): Verdict {
	if (!code.literal) return block("nonLiteral", env.fragment, `the ${env.kind} code comes from an expansion`);
	switch (env.kind) {
		case "python":
			return classifyPy(code.text, SYSTEM_SHELL, env.depth + 1);
		case "node":
		case "bun":
		case "deno":
			return classifyJs(code.text, SYSTEM_SHELL, EMPTY_CARRY, env.depth + 1).verdict;
		case "perl":
		case "ruby":
			return scanNamedDeletes(code.text, env.fragment);
		default:
			return absurd(env.kind);
	}
}

function classifyStdin(env: Env): Verdict {
	const stdin = env.stdin;
	if (stdin?.kind === "file") return ALLOW;
	if (stdin?.kind === "heredoc" && stdin.quoted) return classifyInline(env, { text: heredocText(stdin.body), literal: true });
	return block(
		"nonLiteral",
		env.fragment,
		`${env.kind} reads its script from stdin (${stdinLabel(stdin)}); only a file redirect or a quoted here-document is classified`,
	);
}

function finish(env: Env, spec: Spec, codes: readonly ArgvWord[], operand: ArgvWord | "-" | null, noScript: NoScript): Verdict {
	for (const code of codes) {
		const verdict = classifyInline(env, code);
		if (verdict.kind === "block") return verdict;
	}
	if (codes.length > 0) return ALLOW;
	if (operand === null && noScript === "exits") return ALLOW;
	if (spec.operand === "code") {
		return operand === null || operand === "-" ? classifyStdin(env) : classifyInline(env, operand);
	}
	if (operand === null || operand === "-") return classifyStdin(env);
	if (!operand.literal) return block("nonLiteral", env.fragment, `${env.kind} runs a script file from an expansion`);
	if (STDIN_SCRIPT.test(operand.text)) return classifyStdin(env);
	if (REMOTE_SPECIFIER.test(operand.text))
		return block("nonLiteral", env.fragment, `\`${operand.text}\` is a URL, not a local script file`);
	return ALLOW;
}

function walk(
	env: Env,
	spec: Spec,
	args: readonly ArgvWord[],
	start: number,
	codes: readonly ArgvWord[],
	noScript: NoScript,
	budget: number,
): Verdict {
	let i = start;
	let inline = codes;
	let bare = noScript;
	for (;;) {
		const word = args[i];
		if (word === undefined) return finish(env, spec, inline, null, bare);
		if (!word.literal) {
			if (inline.length === 0 || word.text.startsWith("-"))
				return block(
					"nonLiteral",
					env.fragment,
					`${env.kind} has an argument from an expansion that could change its script, so the script cannot be read`,
				);
			i += 1;
			continue;
		}
		if (word.text === "--") return finish(env, spec, inline, args[i + 1] ?? null, bare);
		if (word.text === "-") return finish(env, spec, inline, "-", bare);
		if (!word.text.startsWith("-")) return finish(env, spec, inline, word, bare);
		const step = spec.option(word.text);
		switch (step.kind) {
			case "flag":
				i += 1;
				continue;
			case "query":
				bare = "exits";
				i += 1;
				continue;
			case "module":
				return ALLOW;
			case "value": {
				const value = step.attached !== null ? { text: step.attached, literal: word.literal } : args[i + 1];
				if (value !== undefined && (!value.literal || REMOTE_SPECIFIER.test(value.text)))
					return block("nonLiteral", env.fragment, `the ${env.kind} option \`${word.text}\` takes a value that is not a local literal`);
				i += step.attached === null && value !== undefined ? 2 : 1;
				continue;
			}
			case "code": {
				const code = step.attached !== null ? { text: step.attached, literal: word.literal } : args[i + 1];
				if (code === undefined) return block("nonLiteral", env.fragment, `the ${env.kind} option \`${word.text}\` has no code`);
				inline = [...inline, code];
				if (step.ends) return finish(env, spec, inline, null, bare);
				i += step.attached === null ? 2 : 1;
				continue;
			}
			case "unknown": {
				if (budget <= 0)
					return block(
						"nonLiteral",
						env.fragment,
						`the option \`${word.text}\` may or may not take a value, so the script cannot be read past it`,
					);
				const flag = walk(env, spec, args, i + 1, inline, bare, budget - 1);
				if (flag.kind === "block") return flag;
				return walk(env, spec, args, i + 2, inline, bare, budget - 1);
			}
			default:
				return absurd(step);
		}
	}
}

const DENO_SUBCOMMANDS: ReadonlySet<string> = new Set([
	"add",
	"bench",
	"cache",
	"check",
	"clean",
	"compile",
	"doc",
	"fmt",
	"info",
	"init",
	"install",
	"jupyter",
	"lint",
	"lsp",
	"publish",
	"remove",
	"serve",
	"task",
	"test",
	"uninstall",
	"upgrade",
	"vendor",
	"x",
]);

function classifyDeno(env: Env, args: readonly ArgvWord[]): Verdict {
	const first = args[0];
	if (first !== undefined && !first.literal) return block("nonLiteral", env.fragment, "the deno subcommand comes from an expansion");
	if (first?.text === "eval") return walk(env, DENO_EVAL, args, 1, [], "readsStdin", AMBIGUITY_BUDGET);
	if (first?.text === "run" || first?.text === "repl") return walk(env, DENO, args, 1, [], "readsStdin", AMBIGUITY_BUDGET);
	if (first !== undefined && DENO_SUBCOMMANDS.has(first.text)) return ALLOW;
	return walk(env, DENO, args, 0, [], "readsStdin", AMBIGUITY_BUDGET);
}

export function classifyInterpreter(
	kind: InterpreterKind,
	args: readonly ArgvWord[],
	ctx: { readonly depth: number; readonly fragment: Fragment; readonly stdin: StdinSource | null },
): Verdict {
	if (ctx.depth > MAX_DEPTH) return tooDeep(ctx.fragment);
	const env: Env = { kind, depth: ctx.depth, fragment: ctx.fragment, stdin: ctx.stdin };
	switch (kind) {
		case "python":
			return walk(env, PYTHON, args, 0, [], "readsStdin", AMBIGUITY_BUDGET);
		case "node":
		case "bun":
			return walk(env, NODE, args, 0, [], "readsStdin", AMBIGUITY_BUDGET);
		case "perl":
			return walk(env, PERL, args, 0, [], "readsStdin", AMBIGUITY_BUDGET);
		case "ruby":
			return walk(env, RUBY, args, 0, [], "readsStdin", AMBIGUITY_BUDGET);
		case "deno":
			return classifyDeno(env, args);
		default:
			return absurd(kind);
	}
}
