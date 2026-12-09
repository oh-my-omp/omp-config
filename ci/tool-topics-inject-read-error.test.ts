import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext, ToolResultEventResult } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { clearToolTopics } from "../agent/extensions/_shared/omomp-shared/internal-url.ts";
import toolTopics from "../agent/extensions/tool-topics/index.ts";

afterEach(() => {
	clearToolTopics();
	InternalUrlRouter.resetForTests();
});

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface DeliveredEntry {
	readonly type: "message";
	readonly id: string;
	readonly parentId: string | null;
	readonly message: { readonly role: "developer"; readonly content: readonly { readonly type: "text"; readonly text: string }[] };
}

interface ReadResult {
	readonly path: string;
	readonly text: string;
	readonly isError: boolean;
}

const FAILURES_TOPIC = "help://read/failures";

function session(): (result: ReadResult) => Promise<readonly string[]> {
	const handlers = new Map<string, Handler[]>();
	const entries: DeliveredEntry[] = [];
	// SAFETY: tool-topics calls only on, logger and getAllTools while loading and on tool_result
	const pi = {
		on(name: string, fn: Handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), fn]);
		},
		logger: { warn() {}, info() {}, debug() {}, error() {} },
		getAllTools: () => [],
	} as unknown as ExtensionAPI;
	toolTopics(pi);
	// SAFETY: tool_result injection reads ctx.agent and walks ctx.sessionManager from its leaf
	const ctx = {
		cwd: "/work",
		agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		sessionManager: {
			getLeafId: () => entries.at(-1)?.id ?? null,
			getEntry: (id: string) => entries.find((entry) => entry.id === id),
		},
	} as unknown as ExtensionContext;
	let call = 0;
	return async ({ path, text, isError }) => {
		call += 1;
		let delivered: string | undefined;
		for (const handler of handlers.get("tool_result") ?? []) {
			const result = (await handler(
				{ type: "tool_result", toolCallId: `call-${call}`, toolName: "read", input: { path }, content: [{ type: "text", text }], isError },
				ctx,
			)) as ToolResultEventResult | undefined;
			delivered ??= result?.additionalContext;
		}
		for (const handler of handlers.get("turn_start") ?? []) await handler({ type: "turn_start" }, ctx);
		if (delivered === undefined) return [];
		entries.push({
			type: "message",
			id: `entry-${entries.length}`,
			parentId: entries.at(-1)?.id ?? null,
			message: { role: "developer", content: [{ type: "text", text: delivered }] },
		});
		return [...delivered.matchAll(/<tool-topic-injection [^>]*topic="([^"]+)">/g)].flatMap((match) => match[1] ?? []);
	};
}

const JSON_QUERY_ERRORS: readonly ReadResult[] = [
	{
		path: '/tmp/logs/tree.jsonl?q={entries:[.result.body[]?|"\\(.name) \\(.size)"]}&compact=true',
		text: 'Failed to execute JSON query: jq: error (at /tmp/logs/tree.jsonl:92): Cannot index boolean with string ("size")',
		isError: true,
	},
	{
		path: "/work/package.json?q=.dependencies[",
		text: "Failed to execute JSON query: jq: error: syntax error, unexpected end of file (Unix shell quoting issues?) at <top-level>, line 1:\n.dependencies[\njq: 1 compile error",
		isError: true,
	},
	{
		path: "/work/data.json?query=.items|.name",
		text: 'Failed to execute JSON query: jq: error (at /work/data.json:0): Cannot index array with string ("name")',
		isError: true,
	},
];

const MISSING_PATH: ReadResult = { path: "/work/missing.txt", text: "Path '/work/missing.txt' not found", isError: true };

describe("tool-topics help://read/failures injection for read errors", () => {
	test("a failed ?q= or query= JSON query does not inject help://read/failures", async () => {
		const read = session();
		for (const result of JSON_QUERY_ERRORS) {
			expect(await read(result)).not.toContain(FAILURES_TOPIC);
		}
	});

	test("the first missing path after failed JSON queries still receives help://read/failures", async () => {
		const read = session();
		for (const result of JSON_QUERY_ERRORS) await read(result);
		expect(await read(MISSING_PATH)).toContain(FAILURES_TOPIC);
	});

	test("missing paths, missing query files, bad selectors and binary notices inject help://read/failures once per session", async () => {
		for (const result of [
			MISSING_PATH,
			{ path: "/work/absent.json?q=.a", text: "Path '/work/absent.json' not found", isError: true },
			{ path: "/work/src/a.ts:10:5", text: "Invalid line selector ':10:5'. Use :10 for a single line.", isError: true },
			{ path: "/work/logo.bin", text: "[Cannot read binary file 'logo.bin' (4 KiB); not valid UTF-8 text.]", isError: false },
		]) {
			const read = session();
			expect(await read(result)).toContain(FAILURES_TOPIC);
			expect(await read(result)).not.toContain(FAILURES_TOPIC);
		}
	});
});
