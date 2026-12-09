import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type BashToolInput, type ToolResultEvent, type WriteToolInput, z, type zod } from "@oh-my-pi/pi-coding-agent";
import type { BashToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/bash";
import type { ReadToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import type { WriteToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/write";
import { extractLeadingCdTarget, lexShellCommand } from "@oh-my-pi/pi-coding-agent/tools/shell-tokenize";
import { changedFilePaths, editDetailsPaths, executedToolCommands } from "../_shared/file-changes.ts";

type BuiltinToolName = "read" | "write" | "edit" | "bash";
type BuiltinResult<N extends BuiltinToolName> = Extract<ToolResultEvent, { toolName: N }>;

// Do not narrow with `switch (event.toolName)`: custom results keep `toolName: string`, so their `details: unknown` stays in the union.
function resultOf<N extends BuiltinToolName>(event: ToolResultEvent, toolName: N): event is BuiltinResult<N> {
	return event.toolName === toolName;
}

export function touchedFiles(event: ToolResultEvent, cwd: string, localRoot: string): string[] {
	return collectedFiles(event, cwd).filter((file) => !isInside(localRoot, file));
}

function collectedFiles(event: ToolResultEvent, cwd: string): string[] {
	if (event.isError) return [];
	if (resultOf(event, "read")) return readFiles(event.details);
	if (resultOf(event, "write")) {
		// Do not read `resolvedPath` from the event's typed details: they are typed `undefined`, yet the write result carries it.
		// Once the host types them, the line below stops compiling; then delete the parse and read the typed details.
		const hostDetails: undefined = event.details;
		return writeFiles(event.input, hostDetails);
	}
	if (resultOf(event, "edit")) return editFiles(event.details);
	if (resultOf(event, "bash")) return bashFiles(event.input, event.details, cwd);
	if (event.toolName === "eval") return normalizePaths(changedFilePaths(event.details), cwd);
	return [];
}

function realpathOr(file: string): string {
	try {
		return fs.realpathSync(file);
	} catch {
		return file;
	}
}

function lexicalInside(dir: string, file: string): boolean {
	const relative = path.relative(dir, file);
	return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function isInside(dir: string, file: string): boolean {
	if (lexicalInside(dir, file)) return true;
	const realDir = realpathOr(dir);
	const realFile = realpathOr(file);
	if (realDir === dir && realFile === file) return false;
	return lexicalInside(realDir, realFile);
}

function readFiles(details: BuiltinResult<"read">["details"]): string[] {
	if (details === undefined || details.isDirectory === true) return [];
	const { resolvedPath, meta, displayReadTargetLinks } = details;
	if (meta?.source?.type === "internal") return [];
	if (displayReadTargetLinks !== undefined) return displayReadTargetLinks.filter((link): link is string => link !== null);
	if (resolvedPath !== undefined) return [resolvedPath];
	const source = meta?.source;
	return source?.type === "path" ? [source.value] : [];
}

type ReadDetailsPaths = Pick<ReadToolDetails, "isDirectory" | "resolvedPath" | "displayReadTargetLinks"> & {
	readonly meta?: { readonly source?: { readonly type?: string; readonly value?: string } };
};

const readDetailsSchema: zod.ZodLikeSchema<ReadDetailsPaths> = z.object({
	isDirectory: z.boolean().optional(),
	resolvedPath: z.string().optional(),
	displayReadTargetLinks: z.array(z.string().nullable()).optional(),
	meta: z
		.object({
			source: z
				.object({
					type: z.string().optional(),
					value: z.string().optional(),
				})
				.optional(),
		})
		.optional(),
});

function readFilesFromUnknown(details: unknown): string[] {
	const parsed = readDetailsSchema.safeParse(details);
	if (!parsed.success || parsed.data.isDirectory === true) return [];
	const { resolvedPath, meta, displayReadTargetLinks } = parsed.data;
	if (meta?.source?.type === "internal") return [];
	if (displayReadTargetLinks !== undefined) return displayReadTargetLinks.filter((link): link is string => link !== null);
	if (resolvedPath !== undefined) return [resolvedPath];
	const source = meta?.source;
	return source?.type === "path" && source.value !== undefined ? [source.value] : [];
}

const writeInputSchema: zod.ZodLikeSchema<Pick<WriteToolInput, "path">> = z.object({ path: z.string() });
const writeDetailsSchema: zod.ZodLikeSchema<Pick<WriteToolDetails, "resolvedPath">> = z.object({
	resolvedPath: z.string().optional(),
});

function writeFiles(input: unknown, details: unknown): string[] {
	const target = writeInputSchema.safeParse(input);
	if (!target.success) return [];
	if (isUri(target.data.path)) return [];
	const parsed = writeDetailsSchema.safeParse(details);
	const resolvedPath = parsed.success ? parsed.data.resolvedPath : undefined;
	return resolvedPath === undefined ? [] : [resolvedPath];
}

function editFiles(details: BuiltinResult<"edit">["details"]): string[] {
	if (details === undefined) return [];
	const files = details.perFileResults ?? [details];
	return files.flatMap((file) => [file.path, file.sourcePath].filter((value): value is string => value !== undefined));
}

function isUri(value: string): boolean {
	return /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

function normalizePaths(candidates: readonly string[], cwd: string): string[] {
	const result = new Set<string>();
	for (const candidate of candidates) {
		if (candidate === "" || isUri(candidate)) continue;
		result.add(path.resolve(cwd, expandHome(candidate)));
	}
	return [...result];
}

function toolCommandFiles(details: unknown): string[] {
	const files: string[] = [];
	for (const dispatch of executedToolCommands(details)) {
		switch (dispatch.tool) {
			case "read":
				files.push(...readFilesFromUnknown(dispatch.inner));
				break;
			case "write":
				files.push(...writeFiles(dispatch.args, dispatch.inner));
				break;
			case "edit":
				files.push(...editDetailsPaths(dispatch.inner));
				break;
			default:
				break;
		}
	}
	return files;
}

const bashInputSchema: zod.ZodLikeSchema<Pick<BashToolInput, "command">> = z.object({ command: z.string() });
type RanBash = Pick<BashToolDetails, "cwd"> & { command?: string };
const ranBashSchema: zod.ZodLikeSchema<RanBash> = z.object({
	cwd: z.string().optional(),
	command: z.string().optional(),
});

function bashFiles(input: unknown, details: unknown, sessionCwd: string): string[] {
	const collected: string[] = [...changedFilePaths(details), ...toolCommandFiles(details)];
	const parsed = bashInputSchema.safeParse(input);
	if (parsed.success) {
		const ran = ranBashSchema.safeParse(details);
		const { cwd, command } = ran.success ? ran.data : {};
		if (!cwd?.includes("://")) {
			const dir = cwd === undefined ? sessionCwd : path.resolve(sessionCwd, cwd);
			const written = parsed.data.command;
			const hoisted = cwd === undefined ? written : (extractLeadingCdTarget(written)?.rest ?? written);
			const file = singleFileRead(command ?? hoisted);
			if (file !== null && !isUri(file)) collected.push(path.resolve(dir, file));
		}
	}
	return normalizePaths(collected, sessionCwd);
}

function expandHome(value: string): string {
	if (value === "~") return os.homedir();
	return value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;
}

const EXPANSION = /[$`<>*?[\]{}!#]/;
const BLANK = /^[ \t]+$/;
const READERS: Record<string, true> = { cat: true, head: true, tail: true };
const VALUE_OPTIONS: Record<string, true> = { "-n": true, "-c": true, "--lines": true, "--bytes": true };

function literalWords(command: string): string[] | null {
	const words: string[] = [];
	for (const token of lexShellCommand(command.trim())) {
		if (token.kind === "separator") {
			if (!BLANK.test(token.raw)) return null;
		} else if (EXPANSION.test(token.raw)) {
			return null;
		} else if (token.raw.startsWith("~")) {
			if (token.raw !== "~" && !token.raw.startsWith("~/")) return null;
			words.push(expandHome(token.value));
		} else {
			words.push(token.value);
		}
	}
	return words;
}

function singleFileRead(command: string): string | null {
	const words = literalWords(command);
	const program = words?.[0];
	if (words === null || program === undefined || READERS[program] !== true) return null;
	const operands: string[] = [];
	let optionsDone = false;
	for (let i = 1; i < words.length; i++) {
		const arg = words[i] ?? "";
		if (!optionsDone && arg === "--") {
			optionsDone = true;
		} else if (!optionsDone && arg.startsWith("-") && arg !== "-") {
			if (program !== "cat" && VALUE_OPTIONS[arg] === true) i++;
		} else {
			operands.push(arg);
		}
	}
	const file = operands[0];
	return operands.length === 1 && file !== undefined && file !== "-" ? file : null;
}
