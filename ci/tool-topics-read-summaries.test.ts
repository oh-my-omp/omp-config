import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolResultEventResult } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { formatSummaryElisionFooter } from "@oh-my-pi/pi-coding-agent/tools/read-format";
import { clearToolTopics } from "../agent/extensions/_shared/omomp-shared/internal-url.ts";
import toolTopics from "../agent/extensions/tool-topics/index.ts";

const HOST_EVAL_COMMIT_TOPIC = readFileSync(
	join(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/prompts/tools/commit.md"),
	"utf8",
);
const READ_SUMMARIES_TOPIC = readFileSync(join(import.meta.dir, "../agent/extensions/tool-topics/TOPIC-read-summaries.md"), "utf8");

afterEach(() => {
	clearToolTopics();
	InternalUrlRouter.resetForTests();
});

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface ReadOutcome {
	readonly path: string;
	readonly text: string;
}

const INJECTED_TOPIC = /<tool-topic-injection rule="[^"]*" topic="([^"]+)">/g;

function session(): (outcome: ReadOutcome) => Promise<string[]> {
	const handlers = new Map<string, Handler>();
	// SAFETY: tool-topics only calls on, logger and getAllTools while installing and handling tool_result
	const pi = {
		on(name: string, fn: Handler) {
			handlers.set(name, fn);
		},
		logger: { warn() {}, info() {}, debug() {}, error() {} },
		getAllTools: () => [],
	} as unknown as ExtensionAPI;
	toolTopics(pi);
	// SAFETY: tool_result reads only cwd, agent and the session manager's leaf entries
	const ctx = {
		cwd: "/tmp/tool-topics-read-summaries",
		agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		sessionManager: { getLeafId: () => null, getEntry: () => undefined },
	} as unknown as ExtensionContext;
	return async ({ path, text }) => {
		const handler = handlers.get("tool_result");
		if (handler === undefined) throw new Error("tool_result handler not registered");
		const event = {
			type: "tool_result",
			toolCallId: "call",
			toolName: "read",
			input: { path },
			isError: false,
			content: [{ type: "text", text }],
			details: undefined,
		};
		const result = (await handler(event, ctx)) as ToolResultEventResult | undefined;
		return [...(result?.additionalContext ?? "").matchAll(INJECTED_TOPIC)].map((match) => match[1] ?? "");
	};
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
