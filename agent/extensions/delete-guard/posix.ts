import {
	EXTENSION_SHADOWABLE_STRING_FLAGS,
	flagConsumesValue,
	OPTIONAL_VALUE_FLAGS,
	STRING_VALUE_FLAGS,
	VALUELESS_FLAGS,
} from "@oh-my-pi/pi-coding-agent/cli/flag-tables";
import type { ArgvWord } from "./classify.ts";
import { classifyNestedProgram, programName, SHELLS } from "./nested.ts";
import {
	heredocText,
	parsePosix,
	type Script,
	type SimpleCommand,
	STDIN_SCRIPT,
	type StdinSource,
	stdinLabel,
	UNKNOWN,
	type Word,
} from "./posix-parse.ts";
import { ALLOW, AMBIGUITY_BUDGET, absurd, block, type Fragment, MAX_DEPTH, tooDeep, type Verdict } from "./verdict.ts";

const DELETE_COMMANDS: ReadonlySet<string> = new Set(["rm", "unlink", "rmdir", "shred"]);

const OMP_SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh"]);

const OMP_PROFILE_FLAGS: ReadonlySet<string> = new Set(["--profile", "--alias"]);

const INLINE_LONG_VALUE = /^--[^=\0]+=/;

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;

const RESERVED: ReadonlySet<string> = new Set([
	"!",
	"{",
	"}",
	"if",
	"then",
	"elif",
	"else",
	"fi",
	"do",
	"done",
	"while",
	"until",
	"esac",
	"coproc",
]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

type Flags = ReadonlySet<string>;

type Assignments = "none" | "any" | "oneField";

type PrefixSpec = {
	readonly values: Flags;
	readonly flags: Flags;
	readonly queries: Flags;
	readonly nonLiteral: Flags;
	readonly positional: number;
	readonly assignments: Assignments;
	readonly numeric: boolean;
};

const set = (...names: readonly string[]): Flags => new Set(names);

const NONE = set();
const HELP = set("--help", "--version");

const spec = (fields: Partial<PrefixSpec>): PrefixSpec => ({
	values: NONE,
	flags: NONE,
	queries: HELP,
	nonLiteral: NONE,
	positional: 0,
	assignments: "none",
	numeric: false,
	...fields,
});

const PREFIXES: ReadonlyMap<string, PrefixSpec> = new Map(
	Object.entries({
		sudo: spec({
			values: set(
				"-u",
				"-g",
				"-p",
				"-C",
				"-U",
				"-r",
				"-t",
				"-T",
				"-D",
				"-R",
				"--user",
				"--group",
				"--prompt",
				"--close-from",
				"--other-user",
				"--role",
				"--type",
				"--command-timeout",
				"--chdir",
				"--chroot",
				"--host",
			),
			flags: set(
				"-A",
				"-b",
				"-B",
				"-E",
				"-H",
				"-i",
				"-k",
				"-n",
				"-N",
				"-P",
				"-S",
				"-s",
				"--askpass",
				"--background",
				"--bell",
				"--preserve-env",
				"--set-home",
				"--login",
				"--reset-timestamp",
				"--non-interactive",
				"--no-update",
				"--preserve-groups",
				"--stdin",
				"--shell",
			),
			queries: set("-l", "-V", "-v", "-K", "-e", "--list", "--version", "--validate", "--remove-timestamp", "--edit", "--help"),
			assignments: "oneField",
		}),
		doas: spec({ values: set("-u", "-C"), flags: set("-n", "-s", "-L"), queries: NONE }),
		command: spec({ flags: set("-p"), queries: set("-v", "-V") }),
		builtin: spec({ queries: NONE }),
		exec: spec({ values: set("-a"), flags: set("-c", "-l"), queries: NONE }),
		env: spec({
			values: set("-u", "-C", "-a", "--unset", "--chdir", "--argv0"),
			flags: set(
				"-i",
				"-0",
				"-v",
				"--ignore-environment",
				"--null",
				"--debug",
				"--block-signal",
				"--default-signal",
				"--ignore-signal",
				"--list-signal-handling",
			),
			nonLiteral: set("-S", "--split-string"),
			assignments: "any",
		}),
		nice: spec({ values: set("-n", "--adjustment"), numeric: true }),
		nohup: spec({}),
		time: spec({
			values: set("-f", "-o", "--format", "--output"),
			flags: set("-p", "-a", "-v", "-q", "--append", "--verbose", "--quiet", "--portability"),
			queries: set("-V", "--help", "--version"),
			assignments: "any",
		}),
		timeout: spec({
			values: set("-s", "-k", "--signal", "--kill-after"),
			flags: set("-v", "-f", "--verbose", "--foreground", "--preserve-status"),
			positional: 1,
		}),
		stdbuf: spec({ values: set("-i", "-o", "-e", "--input", "--output", "--error") }),
		busybox: spec({ queries: set("--list", "--list-full", "--install", "--help") }),
		xargs: spec({
			values: set(
				"-a",
				"-d",
				"-E",
				"-I",
				"-L",
				"-n",
				"-P",
				"-s",
				"--arg-file",
				"--delimiter",
				"--max-args",
				"--max-procs",
				"--max-chars",
				"--process-slot-var",
			),
			flags: set(
				"-0",
				"-o",
				"-p",
				"-r",
				"-t",
				"-x",
				"-e",
				"-i",
				"-l",
				"--null",
				"--open-tty",
				"--interactive",
				"--no-run-if-empty",
				"--verbose",
				"--exit",
				"--eof",
				"--replace",
				"--max-lines",
			),
			queries: set("--help", "--version"),
		}),
	}),
);

const FIND_EXEC: ReadonlySet<string> = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

type Context = {
	readonly depth: number;
	readonly stdin: StdinSource | null;
	readonly fragment: Fragment;
};

function classifyNested(text: string, depth: number, fragment: Fragment): Verdict {
	return depth > MAX_DEPTH ? tooDeep(fragment) : classifyPosix(text, depth);
}

function classifyScriptWord(ctx: Context, word: Word, what: string): Verdict {
	if (!word.literal) return block("nonLiteral", ctx.fragment, `the ${what} \`${word.raw}\` is not a literal script`);
	return classifyNested(word.text, ctx.depth + 1, ctx.fragment);
}

function skipsAssignment(assignments: Assignments, word: Word): boolean {
	switch (assignments) {
		case "none":
			return false;
		case "any":
			return ASSIGNMENT.test(word.text) || (word.literal && word.text === "-");
		case "oneField":
			return word.field !== null && ASSIGNMENT.test(word.field);
		default:
			return absurd(assignments);
	}
}

function resolvePrefix(ctx: Context, words: readonly Word[], start: number, prefix: PrefixSpec, budget: number): Verdict {
	let j = start;
	let options = true;
	while (j < words.length) {
		const word = words[j];
		if (word === undefined) break;
		const text = word.text;
		if (options && word.literal && text === "--") {
			options = false;
			j++;
			continue;
		}
		if (skipsAssignment(prefix.assignments, word)) {
			j++;
			continue;
		}
		if (prefix.assignments === "oneField" && word.field === null && ASSIGNMENT.test(text))
			return block(
				"nonLiteral",
				ctx.fragment,
				`the assignment \`${word.raw}\` has an expansion that may split into multiple arguments, so it may produce the command name`,
			);
		if (!options || !text.startsWith("-") || text === "-") break;
		if (!word.literal)
			return block("nonLiteral", ctx.fragment, `the option \`${word.raw}\` comes from an expansion, so the command it runs is unknown`);
		if (prefix.numeric && /^-\d+$/.test(text)) {
			j++;
			continue;
		}
		let consumed: number | null = null;
		if (text.startsWith("--")) {
			const name = text.split("=")[0] ?? text;
			if (prefix.queries.has(name)) return ALLOW;
			if (prefix.nonLiteral.has(name)) return block("nonLiteral", ctx.fragment, `\`${name}\` builds the command line from a string`);
			if (text.includes("=") || prefix.flags.has(name)) consumed = 1;
			else if (prefix.values.has(name)) consumed = 2;
		} else {
			const letters = text.slice(1);
			consumed = 1;
			for (let k = 0; k < letters.length; k++) {
				const option = `-${letters.charAt(k)}`;
				if (prefix.queries.has(option)) return ALLOW;
				if (prefix.nonLiteral.has(option)) return block("nonLiteral", ctx.fragment, `\`${option}\` builds the command line from a string`);
				if (prefix.values.has(option)) {
					if (k === letters.length - 1) consumed = 2;
					break;
				}
				if (!prefix.flags.has(option)) {
					consumed = null;
					break;
				}
			}
		}
		if (consumed !== null) {
			j += consumed;
			continue;
		}
		if (budget <= 0) return block("nonLiteral", ctx.fragment, "too many unrecognized options before the command");
		const withoutValue = resolvePrefix(ctx, words, j + 1, prefix, budget - 1);
		if (withoutValue.kind === "block") return withoutValue;
		return resolvePrefix(ctx, words, j + 2, prefix, budget - 1);
	}
	return resolveCommand(ctx, words, j + prefix.positional);
}

function resolveFind(ctx: Context, words: readonly Word[], start: number): Verdict {
	for (let k = start; k < words.length; k++) {
		const word = words[k];
		if (word === undefined || !word.literal) continue;
		if (word.text === "-delete") return block("delete", ctx.fragment, "`find -delete` deletes files");
		if (!FIND_EXEC.has(word.text)) continue;
		let end = k + 1;
		while (end < words.length && !(words[end]?.literal && (words[end]?.text === ";" || words[end]?.text === "+"))) end++;
		if (ctx.depth + 1 > MAX_DEPTH) return tooDeep(ctx.fragment);
		const verdict = resolveCommand({ depth: ctx.depth + 1, stdin: null, fragment: ctx.fragment }, words.slice(k + 1, end), 0);
		if (verdict.kind === "block") return verdict;
		k = end;
	}
	return ALLOW;
}

type ShellState = { readonly commandMode: boolean; readonly stdinMode: boolean; readonly noExec: boolean };

const SHELL_QUERIES: ReadonlySet<string> = new Set(["--version", "--help"]);

const SHELL_VALUE_OPTIONS: ReadonlySet<string> = new Set(["--rcfile", "--init-file", "--emulate"]);

const SHELL_FLAGS: ReadonlySet<string> = new Set([
	"--login",
	"--noprofile",
	"--norc",
	"--posix",
	"--restricted",
	"--verbose",
	"--debugger",
	"--noediting",
	"--dump-strings",
	"--dump-po-strings",
	"--pretty-print",
]);

function resolveShell(ctx: Context, words: readonly Word[], start: number): Verdict {
	return resolveShellFrom(ctx, words, start, { commandMode: false, stdinMode: false, noExec: false }, AMBIGUITY_BUDGET);
}

function resolveShellFrom(ctx: Context, words: readonly Word[], start: number, initial: ShellState, budget: number): Verdict {
	let j = start;
	let { commandMode, stdinMode, noExec } = initial;
	while (j < words.length) {
		const word = words[j];
		if (word === undefined) break;
		const text = word.text;
		if (!word.literal)
			return block("nonLiteral", ctx.fragment, `the shell argument \`${word.raw}\` comes from an expansion, so it may be an option`);
		if (text === "--" || text === "-") {
			j++;
			break;
		}
		if (text.startsWith("--")) {
			const name = text.split("=")[0] ?? text;
			if (SHELL_QUERIES.has(name)) return ALLOW;
			if (text.includes("=") || SHELL_FLAGS.has(name)) {
				j++;
				continue;
			}
			if (SHELL_VALUE_OPTIONS.has(name)) {
				j += 2;
				continue;
			}
			if (budget <= 0) return block("nonLiteral", ctx.fragment, `the shell option \`${text}\` is not known`);
			const state: ShellState = { commandMode, stdinMode, noExec };
			const withoutValue = resolveShellFrom(ctx, words, j + 1, state, budget - 1);
			if (withoutValue.kind === "block") return withoutValue;
			return resolveShellFrom(ctx, words, j + 2, state, budget - 1);
		}
		if (text.length < 2 || (!text.startsWith("-") && !text.startsWith("+"))) break;
		const set = text.startsWith("-");
		let value: "o" | "O" | null = null;
		for (const letter of text.slice(1)) {
			if (letter === "c") commandMode = true;
			else if (letter === "s") stdinMode = true;
			else if (letter === "n") noExec = set;
			else if (letter === "o" || letter === "O") value = letter;
		}
		const next = words[j + 1];
		if (value === "o" && next?.literal && next.text === "noexec") noExec = set;
		j += value === null ? 1 : 2;
	}
	if (commandMode) {
		const script = words[j];
		if (script === undefined) return block("nonLiteral", ctx.fragment, "the shell has `-c` but no script");
		if (!script.literal) return block("nonLiteral", ctx.fragment, `the nested shell script \`${script.raw}\` is not literal`);
		return noExec ? ALLOW : classifyNested(script.text, ctx.depth + 1, ctx.fragment);
	}
	if (!stdinMode && j < words.length) return ALLOW;
	const stdin = ctx.stdin;
	if (stdin?.kind === "file") return ALLOW;
	if (stdin?.kind === "heredoc" && stdin.quoted)
		return noExec ? ALLOW : classifyNested(heredocText(stdin.body), ctx.depth + 1, ctx.fragment);
	return block(
		"nonLiteral",
		ctx.fragment,
		`the shell reads its script from stdin (${stdinLabel(stdin)}); only a here-document with a quoted delimiter is classified`,
	);
}

function resolveTrap(ctx: Context, words: readonly Word[], start: number): Verdict {
	let j = start;
	const first = words[j];
	if (first?.literal && (first.text === "-l" || first.text === "-p")) return ALLOW;
	if (first?.literal && first.text === "--") j++;
	const action = words[j];
	if (action === undefined || j + 1 >= words.length) return ALLOW;
	if (action.literal && (action.text === "-" || action.text === "")) return ALLOW;
	return classifyScriptWord(ctx, action, "trap action");
}

function resolveAlias(ctx: Context, words: readonly Word[], start: number): Verdict {
	for (const word of words.slice(start)) {
		const equals = word.text.indexOf("=");
		if (equals <= 0) continue;
		const text = word.text.slice(equals + 1);
		const body: Word = { text, raw: word.raw, literal: word.literal, field: word.literal ? text : null };
		const verdict = classifyScriptWord(ctx, body, "alias body");
		if (verdict.kind === "block") return verdict;
	}
	return ALLOW;
}

function resolveOmp(ctx: Context, words: readonly Word[], start: number): Verdict {
	const first = words[start];
	if (first?.literal && OMP_SHELLS.has(first.text)) return resolveShell(ctx, words, start + 1);
	return resolveOmpFrom(ctx, words, start, [], AMBIGUITY_BUDGET);
}

// @upstream verbatim @oh-my-pi/pi-coding-agent@19.4.5 src/cli-commands.ts#isLaunchGlobalFlag
function isLaunchGlobalFlag(arg: string): boolean {
	const eq = arg.indexOf("=");
	const name = arg.startsWith("--") && eq !== -1 ? arg.slice(0, eq) : arg;
	return (
		STRING_VALUE_FLAGS.has(name) ||
		OPTIONAL_VALUE_FLAGS.has(name) ||
		VALUELESS_FLAGS.has(name) ||
		EXTENSION_SHADOWABLE_STRING_FLAGS.has(name)
	);
}
// @upstream-end

function mayBeOneOf(field: string, names: ReadonlySet<string>): boolean {
	const pattern = new RegExp(
		`^${field
			.split(UNKNOWN)
			.map((part) => part.replace(REGEX_SPECIAL, "\\$&"))
			.join("[\\s\\S]*")}$`,
	);
	for (const name of names) if (pattern.test(name)) return true;
	return false;
}

function knownFlag(word: Word, field: string): string | null {
	if (word.literal) return word.text;
	const inline = INLINE_LONG_VALUE.exec(field);
	return inline === null ? null : inline[0];
}

function ompTakesNext(flag: string | null, next: Word | undefined): ReadonlySet<boolean> {
	if (next === undefined) return new Set([false]);
	if (flag === null) return new Set([false, true]);
	if (OMP_PROFILE_FLAGS.has(flag)) return new Set([true]);
	const field = next.field ?? UNKNOWN;
	const successors = next.literal ? [next.text] : field.startsWith(UNKNOWN) ? ["-", "v", ""] : [field];
	return new Set(successors.map((successor) => flagConsumesValue(flag, successor)));
}

function resolveOmpFrom(ctx: Context, words: readonly Word[], start: number, kept: readonly Word[], budget: number): Verdict {
	let j = start;
	let shellArgs = kept;
	for (;;) {
		const word = words[j];
		if (word === undefined) return ALLOW;
		const field = word.field;
		if (field === null)
			return block(
				"nonLiteral",
				ctx.fragment,
				`the omp argument \`${word.raw}\` comes from an expansion that may split into several arguments, so one may be a shell subcommand`,
			);
		if (word.literal && field === "--") return ALLOW;
		const lead = field.charAt(0);
		if (lead !== "-") {
			if (word.literal) return OMP_SHELLS.has(field) ? resolveShell(ctx, [...shellArgs, ...words.slice(j + 1)], 0) : ALLOW;
			if (mayBeOneOf(field, OMP_SHELLS))
				return block(
					"nonLiteral",
					ctx.fragment,
					`the omp argument \`${word.raw}\` comes from an expansion, so it may be a shell subcommand`,
				);
			if (lead !== UNKNOWN) return ALLOW;
		}
		const flag = knownFlag(word, field);
		const next = words[j + 1];
		const takes = ompTakesNext(flag, next);
		if (next !== undefined && takes.has(true) && next.field === null)
			return block(
				"nonLiteral",
				ctx.fragment,
				`the omp option value \`${next.raw}\` comes from an expansion that may split into several arguments, so one may be a shell subcommand`,
			);
		const stripped = flag !== null && (OMP_PROFILE_FLAGS.has(flag.split("=")[0] ?? flag) || isLaunchGlobalFlag(flag));
		const without = stripped ? shellArgs : [...shellArgs, word];
		if (next === undefined || !takes.has(true)) {
			shellArgs = without;
			j += 1;
			continue;
		}
		const withValue = stripped ? shellArgs : [...shellArgs, word, next];
		if (!takes.has(false)) {
			shellArgs = withValue;
			j += 2;
			continue;
		}
		if (budget <= 0)
			return block(
				"nonLiteral",
				ctx.fragment,
				`the omp option \`${word.raw}\` may or may not take a value, so the subcommand cannot be found past it`,
			);
		const asFlag = resolveOmpFrom(ctx, words, j + 1, without, budget - 1);
		if (asFlag.kind === "block") return asFlag;
		return resolveOmpFrom(ctx, words, j + 2, withValue, budget - 1);
	}
}

function resolveSource(ctx: Context, words: readonly Word[], start: number): Verdict {
	let j = start;
	for (;;) {
		const word = words[j];
		if (word === undefined) return ALLOW;
		if (word.literal && word.text === "--") {
			j++;
			break;
		}
		if (!word.literal || !word.text.startsWith("-") || word.text === "-") break;
		j += word.text === "-p" ? 2 : 1;
	}
	const script = words[j];
	if (script === undefined) return ALLOW;
	if (!script.literal && /[<>]\(/.test(script.raw))
		return block("nonLiteral", ctx.fragment, `\`${script.raw}\` is a process substitution, so the script it runs exists only at run time`);
	if (script.literal && STDIN_SCRIPT.test(script.text))
		return block("nonLiteral", ctx.fragment, `\`${script.text}\` reads the script from standard input`);
	return ALLOW;
}

function resolveHash(ctx: Context, words: readonly Word[], start: number): Verdict {
	for (let j = start; j < words.length; j++) {
		const word = words[j];
		if (word === undefined || (word.literal && word.text === "--")) break;
		if (!word.text.startsWith("-") || word.text === "-") break;
		if (!word.literal) return block("nonLiteral", ctx.fragment, `the hash option \`${word.raw}\` comes from an expansion`);
		const p = word.text.indexOf("p");
		if (p === -1) continue;
		const attached = word.text.slice(p + 1);
		const path: Word | undefined = attached.length > 0 ? { text: attached, raw: word.raw, literal: true, field: attached } : words[j + 1];
		if (path === undefined) return ALLOW;
		if (!path.literal)
			return block("nonLiteral", ctx.fragment, `\`hash -p\` maps a name to \`${path.raw}\`, which comes from an expansion`);
		const name = programName(path.text);
		return DELETE_COMMANDS.has(name)
			? block("delete", ctx.fragment, `\`hash -p\` makes a name run \`${name}\`, which deletes files`)
			: ALLOW;
	}
	return ALLOW;
}

function resolveEval(ctx: Context, words: readonly Word[], start: number): Verdict {
	const args = words.slice(start);
	if (args.length === 0) return ALLOW;
	const dynamic = args.find((word) => !word.literal);
	if (dynamic !== undefined) return block("nonLiteral", ctx.fragment, `the eval argument \`${dynamic.raw}\` is not literal`);
	return classifyNested(args.map((word) => word.text).join(" "), ctx.depth + 1, ctx.fragment);
}

function resolveCommand(ctx: Context, words: readonly Word[], start: number): Verdict {
	const word = words[start];
	if (word === undefined) return ALLOW;
	if (!word.literal) return block("nonLiteral", ctx.fragment, `the command name \`${word.raw}\` comes from an expansion`);
	const name = programName(word.text);
	if (DELETE_COMMANDS.has(name)) return block("delete", ctx.fragment, `\`${name}\` deletes files`);
	const prefix = PREFIXES.get(name);
	if (prefix !== undefined) return resolvePrefix(ctx, words, start + 1, prefix, AMBIGUITY_BUDGET);
	if (SHELLS.get(name) === "posix") return resolveShell(ctx, words, start + 1);
	const nested = classifyNestedProgram(word, words.slice(start + 1), ctx.depth, ctx.fragment, ctx.stdin);
	if (nested !== null) return nested;
	switch (name) {
		case "find":
			return resolveFind(ctx, words, start + 1);
		case "eval":
			return resolveEval(ctx, words, start + 1);
		case "trap":
			return resolveTrap(ctx, words, start + 1);
		case "alias":
			return resolveAlias(ctx, words, start + 1);
		case "omp":
			return resolveOmp(ctx, words, start + 1);
		case "source":
		case ".":
			return resolveSource(ctx, words, start + 1);
		case "hash":
			return resolveHash(ctx, words, start + 1);
		default:
			return ALLOW;
	}
}

function classifyCommand(command: SimpleCommand, depth: number): Verdict {
	const { words } = command;
	let i = 0;
	while (i < words.length) {
		const word = words[i];
		if (word === undefined) break;
		if (ASSIGNMENT.test(word.text) && !word.raw.startsWith("=")) {
			i++;
			continue;
		}
		if (!word.literal) break;
		if (word.text === "coproc" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[i + 1]?.text ?? "") && words[i + 2]?.text === "{") {
			i += 3;
			continue;
		}
		if (RESERVED.has(word.text)) {
			i++;
			continue;
		}
		if (word.text === "function") {
			i += 2;
			continue;
		}
		if (word.text === "for" || word.text === "select") return ALLOW;
		break;
	}
	return resolveCommand({ depth, stdin: command.stdin, fragment: command }, words, i);
}

function walkScript(script: Script, depth: number): Verdict {
	for (const command of script.commands) {
		const verdict = classifyCommand(command, depth);
		if (verdict.kind === "block") return verdict;
	}
	for (const nested of script.nested) {
		const verdict = walkScript(nested, depth);
		if (verdict.kind === "block") return verdict;
	}
	return ALLOW;
}

export function classifyPosixArgv(words: readonly ArgvWord[], depth: number): Verdict {
	const fragment = words.map((word) => (word.literal ? word.text : "<expr>")).join(" ");
	const argv: Word[] = words.map((word) => ({
		text: word.text,
		raw: word.literal ? word.text : "<expr>",
		literal: word.literal,
		field: word.literal ? word.text : null,
	}));
	return resolveCommand({ depth, stdin: null, fragment }, argv, 0);
}

export function classifyPosix(text: string, depth: number): Verdict {
	const parsed = parsePosix(text);
	switch (parsed.kind) {
		case "invalid":
			return block("nonLiteral", text, `the command text cannot be parsed (${parsed.detail})`);
		case "parsed":
			return walkScript(parsed.script, depth);
		default:
			return absurd(parsed);
	}
}
