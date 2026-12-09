import { describe, expect, test } from "bun:test";
import type { ToolResultEvent } from "@oh-my-pi/pi-coding-agent";
import { touchedFiles } from "../agent/extensions/repo-rules/touched.ts";

function makeResult(toolName: string, input: Record<string, unknown>, details: unknown, isError = false): ToolResultEvent {
	return {
		type: "tool_result",
		toolName,
		toolCallId: "call-1",
		input,
		content: [],
		details,
		isError,
	} as ToolResultEvent;
}

describe("repo-rules touchedFiles", () => {
	test("collects files changed by bash redirections/builtins from native details.changes", () => {
		const event = makeResult(
			"bash",
			{ command: "echo hi > src/created.ts && sed -i '' 's/a/b/' src/edited.ts" },
			{
				changes: [
					{
						tool: "write",
						mode: "execute",
						exitCode: 0,
						args: { path: "/repo/src/created.ts", content: "hi\n" },
						inner: { resolvedPath: "/repo/src/created.ts" },
					},
					{
						tool: "edit",
						mode: "execute",
						exitCode: 0,
						args: { path: "/repo/src/edited.ts" },
						inner: { path: "/repo/src/edited.ts", diff: "..." },
					},
				],
			},
		);
		expect(touchedFiles(event, "/repo", "/session/local")).toEqual(["/repo/src/created.ts", "/repo/src/edited.ts"]);
	});

	test("collects files touched by executed bash toolCommands and ignores help or failed dispatches", () => {
		const event = makeResult(
			"bash",
			{ command: "read src/a.ts && write src/b.ts && edit src/c.ts" },
			{
				toolCommands: [
					{ tool: "read", mode: "help", exitCode: 0, args: { path: "/repo/src/ignored-help.ts" } },
					{ tool: "edit", mode: "execute", exitCode: 1, inner: { path: "/repo/src/ignored-fail.ts" } },
					{ tool: "read", mode: "execute", exitCode: 0, inner: { resolvedPath: "/repo/src/a.ts" } },
					{
						tool: "write",
						mode: "execute",
						exitCode: 0,
						args: { path: "src/b.ts" },
						inner: { resolvedPath: "/repo/src/b.ts" },
					},
					{
						tool: "edit",
						mode: "execute",
						exitCode: 0,
						inner: {
							perFileResults: [{ path: "/repo/src/c.ts", sourcePath: "/repo/src/old-c.ts", diff: "" }],
						},
					},
				],
			},
		);
		expect(touchedFiles(event, "/repo", "/session/local")).toEqual([
			"/repo/src/a.ts",
			"/repo/src/b.ts",
			"/repo/src/c.ts",
			"/repo/src/old-c.ts",
		]);
	});

	test("deduplicates native details.changes with single-file bash reads", () => {
		const event = makeResult(
			"bash",
			{ command: "cat src/a.ts" },
			{
				changes: [
					{
						tool: "edit",
						mode: "execute",
						exitCode: 0,
						args: { path: "/repo/src/a.ts" },
						inner: { path: "/repo/src/a.ts", diff: "" },
					},
				],
			},
		);
		expect(touchedFiles(event, "/repo", "/session/local")).toEqual(["/repo/src/a.ts"]);
	});

	test("collects files changed by eval cells from native details.changes", () => {
		const event = makeResult(
			"eval",
			{ code: "Path('src/gen.py').write_text('x')" },
			{
				changes: [
					{
						tool: "write",
						mode: "execute",
						exitCode: 0,
						args: { path: "/repo/src/gen.py", content: "x" },
						inner: { resolvedPath: "/repo/src/gen.py" },
					},
					{
						tool: "edit",
						mode: "execute",
						exitCode: 0,
						args: { path: "/repo/src/mod.py" },
						inner: { path: "/repo/src/mod.py", diff: "" },
					},
					{
						tool: "write",
						mode: "execute",
						exitCode: 0,
						args: { path: "out://artifact.txt" },
						inner: { resolvedPath: "out://artifact.txt" },
					},
				],
			},
		);
		expect(touchedFiles(event, "/repo", "/session/local")).toEqual(["/repo/src/gen.py", "/repo/src/mod.py"]);
	});

	test("returns empty for failed tool results even when details.changes is present", () => {
		const event = makeResult(
			"eval",
			{ code: "raise RuntimeError()" },
			{
				changes: [
					{
						tool: "write",
						mode: "execute",
						exitCode: 0,
						args: { path: "/repo/src/gen.py" },
						inner: { resolvedPath: "/repo/src/gen.py" },
					},
				],
			},
			true,
		);
		expect(touchedFiles(event, "/repo", "/session/local")).toEqual([]);
	});
});
