import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formatSummaryElisionFooter } from "@oh-my-pi/pi-coding-agent/tools/read-format";
import { isolateToolTopicsState, loadToolTopics } from "./tool-topics-host.ts";

const HOST_EVAL_COMMIT_TOPIC = readFileSync(
	join(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/prompts/tools/commit.md"),
	"utf8",
);
const READ_SUMMARIES_TOPIC = readFileSync(join(import.meta.dir, "../agent/extensions/tool-topics/TOPIC-read-summaries.md"), "utf8");

isolateToolTopicsState();

interface ReadOutcome {
	readonly path: string;
	readonly text: string;
}

function session(): (outcome: ReadOutcome) => Promise<string[]> {
	const { fire } = loadToolTopics();
	return ({ path, text }) => fire({ toolName: "read", input: { path }, text });
}

function numbered(text: string): string {
	return text
		.split("\n")
		.map((line, index) => `${index + 1}|${line}`)
		.join("\n");
}

function foldedCodeRead(path: string): string {
	const body = [
		'1|import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
		"…",
		"17-22|export interface InjectionRule { … }",
		"23|",
		"138-145|function matches(rule: CompiledRule, event: ToolResultEvent): boolean { … }",
		"146|",
		"147-213|export function installToolTopicInjection(pi: ExtensionAPI, rules: readonly InjectionRule[]): void { … }",
	].join("\n");
	const footer = formatSummaryElisionFooter(
		path,
		[
			{ start: 2, end: 16 },
			{ start: 17, end: 22 },
			{ start: 138, end: 145 },
			{ start: 147, end: 213 },
		],
		161,
	);
	return `${body}\n\n${footer}`;
}

describe("read-summaries-folded against unfolded documents", () => {
	test("reading help://eval/commit injects nothing and leaves the topic for the first folded code read", async () => {
		const fire = session();
		expect(HOST_EVAL_COMMIT_TOPIC).toContain("omitted");
		expect(await fire({ path: "help://eval/commit", text: numbered(HOST_EVAL_COMMIT_TOPIC) })).toEqual([]);
		const path = "agent/extensions/tool-topics/injection.ts";
		expect(await fire({ path, text: foldedCodeRead(path) })).toEqual(["help://read/summaries"]);
	});

	test("a Markdown page quoting `{ … }` and elided ranges is not a folded read", async () => {
		const fire = session();
		expect(await fire({ path: "agent/extensions/tool-topics/TOPIC-read-summaries.md", text: numbered(READ_SUMMARIES_TOPIC) })).toEqual([]);
	});
});
