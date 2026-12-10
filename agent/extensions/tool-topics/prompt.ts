import { prompt } from "@oh-my-pi/pi-utils";
import { errorText } from "../_shared/errors.ts";
import type { ToolDocs } from "./catalog.ts";

export type Entry = { readonly kind: "ok"; readonly lines: readonly string[] } | { readonly kind: "drift"; readonly reason: string };

type Layout = { readonly kind: "inline"; readonly examples: boolean } | { readonly kind: "command" };

export interface Description {
	readonly block: number;
	readonly lines: readonly string[];
	readonly start: number;
	readonly length: number;
	readonly layout: Layout;
	readonly tool: string;
}

function lineAt(description: Description, index: number): string {
	const raw = description.lines[description.start + index] ?? "";
	switch (description.layout.kind) {
		case "inline":
			return raw.startsWith("// ") ? raw.slice(3) : raw.slice(2);
		case "command": {
			const prefix = `${description.tool} — `;
			return index === 0 && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
		}
		default: {
			const unreachable: never = description.layout;
			return unreachable;
		}
	}
}

export type Rendered =
	| { readonly kind: "found"; readonly description: Description }
	| { readonly kind: "catalog" }
	| { readonly kind: "absent" }
	| { readonly kind: "drift"; readonly reason: string };

export interface Rewrite {
	readonly description: Description;
	readonly lines: readonly string[];
}

export interface PromptIndex {
	description(tool: string): Rendered;
	rewrite(rewrites: readonly Rewrite[]): string[];
}

const HEADING = /^(#{1,6}) (.+)$/;
const NATIVE = /\{\{native(\?)?:([^}]+)\}\}/g;
const NATIVE_BULLET = /\{\{native-bullet\?:([^}]+)\}\}/g;
const STANDALONE_OPTIONAL = /^\{\{(?:native\?:[^}]+|native-bullet\?:[^}]+)\}\}$/;
const NATIVE_SLOT = /\{\{native(?:-bullet)?\??:[^}]+\}\}/g;
const INPUTS_HEADING = "Inputs";
const NAMESPACE_OPEN = "namespace functions {";
const NAMESPACE_CLOSE = "} // namespace functions";
const TOOL_COMMANDS_HEADING = "# Tool Commands";
const CATALOG_HEADING = "## More commands (help on demand)";
const COMMAND_DRIFT = "tool command section no longer has the heading/blank/<tool> — description/blank/Usage: layout";

function inlineDescriptions(block: number, lines: readonly string[], tools: readonly string[]): Map<string, Rendered> {
	const found = new Map<string, Rendered>();
	const open = lines.indexOf(NAMESPACE_OPEN);
	const close = lines.indexOf(NAMESPACE_CLOSE);
	if (open < 0 || close < open) return found;
	for (let index = open + 1; index < close; index++) {
		const line = lines[index] ?? "";
		if (!line.startsWith("type ")) continue;
		for (const tool of tools) {
			if (found.has(tool) || !line.startsWith(tool, 5) || !line.startsWith(" = ", 5 + tool.length)) continue;
			let start = index;
			while (start - 1 > open && (lines[start - 1] ?? "").startsWith("//")) start--;
			let end = index;
			let examples = false;
			for (let comment = start; comment < index; comment++) {
				const text = lines[comment] ?? "";
				if (text !== "// @example" && !text.startsWith("// @example ")) continue;
				examples = true;
				end = comment > start && lines[comment - 1] === "//" ? comment - 1 : comment;
				break;
			}
			found.set(tool, {
				kind: "found",
				description: { block, lines, start, length: end - start, layout: { kind: "inline", examples }, tool },
			});
		}
	}
	return found;
}

function commandSection(block: number, lines: readonly string[], heading: number, tool: string): Rendered {
	let usage = -1;
	for (let index = heading + 1; index < lines.length; index++) {
		const line = lines[index] ?? "";
		if (line.startsWith("## ") || line.startsWith("# ")) break;
		if (line === "Usage:") {
			usage = index;
			break;
		}
	}
	const prefix = `${tool} — `;
	if (usage < heading + 4 || lines[heading + 1] !== "" || !(lines[heading + 2] ?? "").startsWith(prefix) || lines[usage - 1] !== "") {
		return { kind: "drift", reason: COMMAND_DRIFT };
	}
	return {
		kind: "found",
		description: { block, lines, start: heading + 2, length: usage - heading - 3, layout: { kind: "command" }, tool },
	};
}

function commandDescriptions(block: number, lines: readonly string[], tools: readonly string[]): Map<string, Rendered> {
	const found = new Map<string, Rendered>();
	const start = lines.indexOf(TOOL_COMMANDS_HEADING);
	if (start < 0) return found;
	let inCatalog = false;
	for (let index = start + 1; index < lines.length; index++) {
		const line = lines[index] ?? "";
		if (line.startsWith("# ")) break;
		if (line === CATALOG_HEADING) {
			inCatalog = true;
			continue;
		}
		if (line.startsWith("## ")) {
			inCatalog = false;
			for (const tool of tools) {
				if (found.has(tool) || line !== `## ${tool}`) continue;
				found.set(tool, commandSection(block, lines, index, tool));
			}
			continue;
		}
		if (inCatalog && line.startsWith("- `")) {
			for (const tool of tools) {
				if (found.has(tool) || !line.startsWith(`- \`${tool}\` — `)) continue;
				found.set(tool, { kind: "catalog" });
			}
		}
	}
	return found;
}

function renderLines(description: Description, replacement: readonly string[]): string[] {
	switch (description.layout.kind) {
		case "inline": {
			const rendered = replacement.map((line) => (line === "" ? "//" : `// ${line}`.trimEnd()));
			if (description.layout.examples && description.length === 0 && rendered.length > 0) rendered.push("//");
			return rendered;
		}
		case "command": {
			if (replacement.length === 0) return [`${description.tool} — session tool`];
			return [`${description.tool} — ${replacement[0]}`, ...replacement.slice(1)];
		}
		default: {
			const unreachable: never = description.layout;
			return unreachable;
		}
	}
}

export function indexPrompt(blocks: readonly string[], tools: readonly string[]): PromptIndex {
	const found = new Map<string, Rendered>();
	const split = new Map<number, string[]>();
	let pending = tools;
	for (const [block, text] of blocks.entries()) {
		if (pending.length === 0) break;
		const lines = text.split("\n");
		split.set(block, lines);
		const inline = inlineDescriptions(block, lines, pending);
		const commands = commandDescriptions(block, lines, pending);
		for (const tool of pending) {
			const section = inline.get(tool) ?? commands.get(tool);
			if (section !== undefined) found.set(tool, section);
		}
		pending = pending.filter((tool) => !found.has(tool));
	}
	return {
		description(tool) {
			return found.get(tool) ?? { kind: "absent" };
		},
		rewrite(rewrites) {
			const byBlock = new Map<number, Rewrite[]>();
			for (const rewrite of rewrites) {
				const list = byBlock.get(rewrite.description.block);
				if (list === undefined) byBlock.set(rewrite.description.block, [rewrite]);
				else list.push(rewrite);
			}
			return blocks.map((text, block) => {
				const list = byBlock.get(block);
				const original = split.get(block);
				if (list === undefined || original === undefined) return text;
				const lines = [...original];
				list.sort((a, b) => b.description.start - a.description.start);
				for (const { description, lines: replacement } of list) {
					lines.splice(description.start, description.length, ...renderLines(description, replacement));
				}
				return lines.join("\n");
			});
		},
	};
}

type NativeLookup = { readonly kind: "found"; readonly text: string } | { readonly kind: "absent" } | { readonly kind: "duplicate" };

type SectionRange =
	| { readonly kind: "found"; readonly start: number; readonly end: number }
	| { readonly kind: "absent" }
	| { readonly kind: "duplicate" };

function sectionRange(description: Description, heading: string): SectionRange {
	let start = -1;
	let level = 0;
	for (let index = 0; index < description.length; index++) {
		const match = HEADING.exec(lineAt(description, index));
		if (match?.[2] !== heading) continue;
		if (start >= 0) return { kind: "duplicate" };
		start = index;
		level = match[1]?.length ?? 0;
	}
	if (start < 0) return { kind: "absent" };
	let end = start + 1;
	for (; end < description.length; end++) {
		const match = HEADING.exec(lineAt(description, end));
		if (match !== null && (match[1]?.length ?? 0) <= level) break;
	}
	return { kind: "found", start, end };
}

function nativeSection(description: Description, heading: string): NativeLookup {
	const range = sectionRange(description, heading);
	if (range.kind !== "found") return range;
	const lines: string[] = [];
	for (let index = range.start; index < range.end; index++) lines.push(lineAt(description, index));
	while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
	return { kind: "found", text: lines.join("\n") };
}

function nativeBullet(description: Description, name: string): NativeLookup {
	const inputs = sectionRange(description, INPUTS_HEADING);
	if (inputs.kind !== "found") return inputs;
	const prefix = `- \`${name}\`:`;
	let start = -1;
	for (let index = inputs.start + 1; index < inputs.end; index++) {
		if (!lineAt(description, index).startsWith(prefix)) continue;
		if (start >= 0) return { kind: "duplicate" };
		start = index;
	}
	if (start < 0) return { kind: "absent" };
	const lines = [lineAt(description, start)];
	for (let index = start + 1; index < inputs.end; index++) {
		const line = lineAt(description, index);
		if (line === "" || line.startsWith("#") || line.startsWith("- ")) break;
		lines.push(line);
	}
	return { kind: "found", text: lines.join("\n") };
}

function expandSurface(
	description: Description,
	template: string,
): { readonly kind: "ok"; readonly lines: string[] } | { readonly kind: "drift"; readonly reason: string } {
	const missing: string[] = [];
	const out: string[] = [];
	for (const rawLine of template.split("\n")) {
		const standaloneOptional = STANDALONE_OPTIONAL.test(rawLine);
		let line = rawLine.replace(NATIVE, (whole, optional: string | undefined, heading: string) => {
			const lookup = nativeSection(description, heading);
			if (lookup.kind === "found") return lookup.text;
			if (lookup.kind === "absent" && optional === "?") return "";
			missing.push(heading);
			return whole;
		});
		line = line.replace(NATIVE_BULLET, (whole, name: string) => {
			const lookup = nativeBullet(description, name);
			if (lookup.kind === "found") return lookup.text;
			if (lookup.kind === "absent") return "";
			missing.push(`bullet:${name}`);
			return whole;
		});
		if (standaloneOptional && line === "") continue;
		out.push(...line.split("\n"));
	}
	if (missing.length > 0) return { kind: "drift", reason: `native section(s) not found exactly once: ${missing.join(", ")}` };
	const compact: string[] = [];
	for (const line of out) {
		if (line === "" && (compact.length === 0 || compact[compact.length - 1] === "")) continue;
		compact.push(line);
	}
	while (compact.length > 0 && compact[compact.length - 1] === "") compact.pop();
	return { kind: "ok", lines: compact };
}

function renderSurface(
	template: string,
	tools: readonly string[],
	tool: string,
): { readonly kind: "ok"; readonly text: string } | { readonly kind: "drift"; readonly reason: string } {
	const source = template.replace(NATIVE_SLOT, (slot) => `{% raw %}${slot}{% endraw %}`);
	try {
		return { kind: "ok", text: prompt.render(source, { tools }, { lenient: true, name: `SURFACE-${tool}.md` }) };
	} catch (error) {
		if (!(error instanceof prompt.TemplateError)) throw error;
		return { kind: "drift", reason: `surface template error: ${errorText(error)}` };
	}
}

export function toolLines(description: Description, docs: ToolDocs, tools: readonly string[]): Entry | undefined {
	const index = docs.topics
		.filter((topic) => !topic.hiddenFromIndex)
		.map((topic) => `- \`help://${docs.tool}/${topic.name}\` — ${topic.when}`);
	if (index.length > 0) index.unshift("Topics — read the one a call needs before making it:");
	let body: string[];
	if (docs.surface !== undefined) {
		const surface = renderSurface(docs.surface, tools, docs.tool);
		if (surface.kind === "drift") return surface;
		const expanded = expandSurface(description, surface.text);
		if (expanded.kind === "drift") return expanded;
		body = expanded.lines;
	} else if (index.length === 0) {
		return undefined;
	} else {
		body = Array.from({ length: description.length }, (_, line) => lineAt(description, line));
	}
	if (index.length === 0) return { kind: "ok", lines: body };
	return { kind: "ok", lines: body.length === 0 ? index : [...body, "", ...index] };
}
