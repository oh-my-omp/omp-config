import { describe, expect, test } from "bun:test";
import { isolateToolTopicsState, loadToolTopics } from "./tool-topics-host.ts";

isolateToolTopicsState();

interface ReadResult {
	readonly path: string;
	readonly text: string;
	readonly isError: boolean;
}

const FAILURES_TOPIC = "help://read/failures";

function session(): (result: ReadResult) => Promise<readonly string[]> {
	const host = loadToolTopics();
	return ({ path, text, isError }) => host.runTurn({ toolName: "read", input: { path }, text, isError });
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

	test("missing paths, missing query files and bad selectors inject help://read/failures once per session", async () => {
		for (const result of [
			MISSING_PATH,
			{ path: "/work/absent.json?q=.a", text: "Path '/work/absent.json' not found", isError: true },
			{ path: "/work/src/a.ts:10:5", text: "Invalid line selector ':10:5'. Use :10 for a single line.", isError: true },
		]) {
			const read = session();
			expect(await read(result)).toContain(FAILURES_TOPIC);
			expect(await read(result)).not.toContain(FAILURES_TOPIC);
		}
	});
});
