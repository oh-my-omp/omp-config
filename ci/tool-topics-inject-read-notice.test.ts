import { describe, expect, test } from "bun:test";
import { isolateToolTopicsState, loadToolTopics } from "./tool-topics-host.ts";

isolateToolTopicsState();

interface ReadResult {
	readonly path: string;
	readonly text: string;
}

const FAILURES_TOPIC = "help://read/failures";

function session(): (result: ReadResult) => Promise<readonly string[]> {
	const host = loadToolTopics();
	return ({ path, text }) => host.runTurn({ toolName: "read", input: { path }, text });
}

const HELP_PAGE_WITH_SPILL_EXAMPLE: ReadResult = {
	path: "help://eval/bridge",
	text: [
		"1|# Calling tools from eval cells",
		"2|",
		"3|- `await tool.<name>(args)` runs a session tool with its parameter object.",
		"4|- Cells keep their own timeout while a bridged tool runs.",
		"5|- Results arrive as the tool's text content.",
		'6|- Prelude read("local://<id>.log", offset?, limit?) opens a spilled log directly through the injected PI_EVAL_LOCAL_ROOTS local root; other internal URLs delegate to the read tool, and read-tool selectors such as local://3.log:raw:5-9 go through tool.read.',
		"7|- `output()` reads job output.",
	].join("\n"),
};

const SOURCE_WITH_TRUNCATED_WORD: ReadResult = {
	path: "/tmp/oat-c84/tests/session-log.test.ts:1-160",
	text: [
		'10|import { describe, expect, test } from "bun:test";',
		"11|const NOTICE_LINE = /^\\[log truncated: earlier (\\d+) bytes omitted\\]$/;",
		"12|const LOG = join(tmpdir(), 'session.log');",
		"",
		"[Showing lines 1-163 of 488. Use :164- to continue]",
	].join("\n"),
};

const BINARY: ReadResult = { path: "/work/logo.bin", text: "[Cannot read binary file 'logo.bin' (4 KiB); not valid UTF-8 text.]" };

describe("tool-topics read-failures-notice injection", () => {
	test("a help:// page whose text shows local://3.log keeps help://read/failures for the next real notice", async () => {
		const read = session();
		expect(await read(HELP_PAGE_WITH_SPILL_EXAMPLE)).not.toContain(FAILURES_TOPIC);
		expect(await read(BINARY)).toContain(FAILURES_TOPIC);
	});

	test("a source file whose text has the word truncated keeps help://read/failures for the next real notice", async () => {
		const read = session();
		expect(await read(SOURCE_WITH_TRUNCATED_WORD)).not.toContain(FAILURES_TOPIC);
		expect(
			await read({
				path: "/work/docs/extensions.md:175-195",
				text: "175|### input-polish\n\n[Showing lines 175-195 of 253. Use :196- to continue. Some lines truncated to 768 chars. Use :raw:180-180 to read line 180 whole; cut lines run to line 195, each read the same way]",
			}),
		).toContain(FAILURES_TOPIC);
	});

	test("binary refusals, folded directory entries, truncation and spill notices still inject help://read/failures", async () => {
		for (const result of [
			BINARY,
			{ path: "/work/bundle.zip:img/a.png", text: "[Cannot read binary archive entry 'img/a.png' (12 KiB)]" },
			{ path: "/work", text: "work/\n  src/  3m  12 KiB\n    a.ts\n    … 14 more" },
			{ path: "/work/wide.csv", text: "1|a,b\n\n[Some lines truncated to 768 chars. Use :raw:1-1 to read line 1 whole]" },
			{
				path: "/work/build.log",
				text: "1|start\n\n[Showing lines 1-2000 of 9000. Use :2001- to continue. Read local://7.log for full output]",
			},
			{ path: "/work/out.txt", text: "1|line\n\n[raw output: local://12.log:raw]" },
			{ path: "git://commit/abc123", text: "diff --git a/big b/big\n[Patch truncated at 256 KiB]" },
		]) {
			const read = session();
			expect(await read(result)).toContain(FAILURES_TOPIC);
			expect(await read(result)).not.toContain(FAILURES_TOPIC);
		}
	});

	test("a folded source listing receives its summary topic", async () => {
		expect(
			await session()({
				path: "/work/src/big.ts",
				text: "1|export function a() {\n2|\t…\n3|}\n\n[…42ln elided; re-read needed ranges, e.g. big.ts:5-47]",
			}),
		).toContain("help://read/summaries");
	});
});
