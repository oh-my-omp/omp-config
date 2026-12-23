import { isMapping, type Mapping, parseStructured, same, serialize } from "./merge.ts";

interface Block {
	readonly start: number;
	readonly end: number;
}

interface KeyBlock extends Block {
	readonly key: string;
}

export type YamlEdit = { readonly kind: "in-place"; readonly text: string } | { readonly kind: "regenerated"; readonly text: string };

export const REGENERATED_NOTE = "config.yml: could not be edited in place, so it was rewritten without its comments";

const KEY = /^ *("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#"'\-[\]{}&*!|>%@`,?].*?) *:(?=\s|$)(.*)$/;
const ITEM = /^ *-(?=\s|$)/;
const SKIPPED = /^\s*(?:#|$)/;

function indentOf(line: string): number {
	return line.length - line.trimStart().length;
}

function keyOf(line: string): string | undefined {
	const raw = KEY.exec(line)?.[1];
	if (raw === undefined) return undefined;
	return /^["']/.test(raw) ? String(Bun.YAML.parse(raw)) : raw;
}

function blocksAt(lines: readonly string[], range: Block, indent: number, opens: (line: string) => boolean): Block[] {
	const starts: number[] = [];
	for (let i = range.start; i < range.end; i++) {
		const line = lines[i] ?? "";
		if (!SKIPPED.test(line) && indentOf(line) === indent && opens(line)) starts.push(i);
	}
	return starts.map((start, index) => {
		let end = starts[index + 1] ?? range.end;
		while (end > start + 1) {
			const line = lines[end - 1] ?? "";
			if (!SKIPPED.test(line) || (line.trim() !== "" && indentOf(line) > indent)) break;
			end--;
		}
		return { start, end };
	});
}

function render(value: Mapping | readonly unknown[], indent: number): string[] {
	const prefix = " ".repeat(indent);
	return Bun.YAML.stringify(value, null, 2)
		.trimEnd()
		.split("\n")
		.map((line) => `${prefix}${line.replace(/:[ ]+$/, ":")}`);
}

function trailingComment(rest: string, value: unknown): string {
	for (const match of rest.matchAll(/\s+#/g))
		if (same(Bun.YAML.parse(`v:${rest.slice(0, match.index)}`), { v: value })) return rest.slice(match.index);
	return "";
}

function editValue(lines: readonly string[], block: KeyBlock, indent: number, before: unknown, after: unknown): string[] {
	const header = lines[block.start] ?? "";
	const rest = KEY.exec(header)?.[2] ?? "";
	const body: Block = { start: block.start + 1, end: block.end };
	const first = lines.slice(body.start, body.end).find((line) => !SKIPPED.test(line));
	if (SKIPPED.test(rest) && first !== undefined) {
		const child = indentOf(first);
		const edited =
			isMapping(before) && isMapping(after) && child > indent
				? editMapping(lines, body, child, before, after)
				: Array.isArray(before) && Array.isArray(after) && ITEM.test(first)
					? editSequence(lines, body, child, before, after)
					: undefined;
		if (edited !== undefined) return [header, ...edited];
	}
	const rendered = render({ [block.key]: after }, indent);
	const [only] = rendered;
	return first === undefined && rendered.length === 1 && only !== undefined ? [`${only}${trailingComment(rest, before)}`] : rendered;
}

function editMapping(lines: readonly string[], range: Block, indent: number, before: Mapping, after: Mapping): string[] | undefined {
	const blocks: KeyBlock[] = [];
	for (const block of blocksAt(lines, range, indent, (line) => KEY.test(line))) {
		const key = keyOf(lines[block.start] ?? "");
		if (key === undefined || !Object.hasOwn(before, key)) return undefined;
		blocks.push({ ...block, key });
	}
	if (Object.keys(after).length === 0 || blocks.length !== Object.keys(before).length) return undefined;
	const out: string[] = [];
	let cursor = range.start;
	for (const block of blocks) {
		out.push(...lines.slice(cursor, block.start));
		if (Object.hasOwn(after, block.key)) {
			const unchanged = same(before[block.key], after[block.key]);
			out.push(...(unchanged ? lines.slice(block.start, block.end) : editValue(lines, block, indent, before[block.key], after[block.key])));
		}
		cursor = block.end;
	}
	for (const [key, value] of Object.entries(after)) if (!Object.hasOwn(before, key)) out.push(...render({ [key]: value }, indent));
	out.push(...lines.slice(cursor, range.end));
	return out;
}

function commonLengths(before: readonly unknown[], after: readonly unknown[]): number[][] {
	const lengths = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0));
	for (let i = before.length - 1; i >= 0; i--)
		for (let j = after.length - 1; j >= 0; j--) {
			const row = lengths[i] ?? [];
			const below = lengths[i + 1] ?? [];
			row[j] = same(before[i], after[j]) ? (below[j + 1] ?? 0) + 1 : Math.max(below[j] ?? 0, row[j + 1] ?? 0);
		}
	return lengths;
}

function editSequence(
	lines: readonly string[],
	range: Block,
	indent: number,
	before: readonly unknown[],
	after: readonly unknown[],
): string[] | undefined {
	const blocks = blocksAt(lines, range, indent, (line) => ITEM.test(line));
	if (after.length === 0 || blocks.length !== before.length) return undefined;
	const lengths = commonLengths(before, after);
	const out: string[] = [];
	let cursor = range.start;
	let j = 0;
	for (const [i, block] of blocks.entries()) {
		while (j < after.length && !same(before[i], after[j]) && (lengths[i]?.[j + 1] ?? 0) > (lengths[i + 1]?.[j] ?? 0))
			out.push(...render([after[j++]], indent));
		out.push(...lines.slice(cursor, block.start));
		if (j < after.length && same(before[i], after[j])) {
			out.push(...lines.slice(block.start, block.end));
			j++;
		}
		cursor = block.end;
	}
	for (const value of after.slice(j)) out.push(...render([value], indent));
	out.push(...lines.slice(cursor, range.end));
	return out;
}

function parses(text: string, expected: Mapping): boolean {
	try {
		return Bun.deepEquals(parseStructured(text, "yaml"), expected, true);
	} catch {
		return false;
	}
}

export function editYaml(text: string, after: Mapping): YamlEdit {
	const lines = text.split("\n");
	const edited = editMapping(lines, { start: 0, end: lines.length }, 0, parseStructured(text, "yaml"), after);
	if (edited !== undefined) {
		const joined = edited.join("\n");
		const next = joined.endsWith("\n") ? joined : `${joined}\n`;
		if (parses(next, after)) return { kind: "in-place", text: next };
	}
	return { kind: "regenerated", text: serialize(after, "yaml") };
}
