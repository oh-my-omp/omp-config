import { describe, expect, test } from "bun:test";
import { touchedWatchdogFiles } from "../agent/extensions/watchdog-agent/spec.ts";

describe("watchdog filesystem writes", () => {
	test("relative paths use the supplied live worktree directory", () => {
		expect(touchedWatchdogFiles("write", { path: ".omp/WATCHDOG-LowTierScope.md" }, undefined, "/tmp/worktree")).toEqual([
			"/tmp/worktree/.omp/WATCHDOG-LowTierScope.md",
		]);
	});

	test("resource URI writes do not fabricate filesystem watchdog paths", () => {
		for (const scheme of ["out", "local", "agent", "xd", "file"]) {
			expect(touchedWatchdogFiles("write", { path: `${scheme}://notes/WATCHDOG-LowTierScope.md` }, undefined, "/tmp/worktree")).toEqual([]);
		}
	});

	test("edits report every path the edit result names, whatever the patch grammar", () => {
		const details = {
			diff: "",
			perFileResults: [
				{ path: "/tmp/worktree/.omp/WATCHDOG-Renamed.md", sourcePath: "/tmp/worktree/.omp/WATCHDOG-Old.md", diff: "" },
				{ path: "/tmp/worktree/src/index.ts", diff: "" },
			],
		};
		expect(touchedWatchdogFiles("edit", { input: "*** Edit File: anything" }, details, "/tmp/worktree")).toEqual([
			"/tmp/worktree/.omp/WATCHDOG-Renamed.md",
			"/tmp/worktree/.omp/WATCHDOG-Old.md",
		]);
	});

	test("bash and eval report watchdog files mutated in native details.changes and toolCommands", () => {
		const bashDetails = {
			changes: [
				{
					tool: "write",
					mode: "execute",
					exitCode: 0,
					args: { path: "/tmp/worktree/.omp/WATCHDOG-FromBash.md" },
					inner: { resolvedPath: "/tmp/worktree/.omp/WATCHDOG-FromBash.md" },
				},
				{
					tool: "edit",
					mode: "execute",
					exitCode: 0,
					args: { path: "/tmp/worktree/src/index.ts" },
					inner: { path: "/tmp/worktree/src/index.ts", diff: "" },
				},
			],
			toolCommands: [
				{
					tool: "edit",
					mode: "execute",
					exitCode: 0,
					inner: { path: "/tmp/worktree/WATCHDOG-FromCmd.md", diff: "" },
				},
				{
					tool: "read",
					mode: "execute",
					exitCode: 0,
					inner: { resolvedPath: "/tmp/worktree/WATCHDOG-ReadOnly.md" },
				},
				{
					tool: "write",
					mode: "execute",
					exitCode: 1,
					inner: { resolvedPath: "/tmp/worktree/WATCHDOG-Failed.md" },
				},
			],
		};
		expect(touchedWatchdogFiles("bash", { command: "echo ..." }, bashDetails, "/tmp/worktree")).toEqual([
			"/tmp/worktree/.omp/WATCHDOG-FromBash.md",
			"/tmp/worktree/WATCHDOG-FromCmd.md",
		]);

		const evalDetails = {
			changes: [
				{
					tool: "write",
					mode: "execute",
					exitCode: 0,
					args: { path: "/tmp/worktree/WATCHDOG-FromEval.md" },
					inner: { resolvedPath: "/tmp/worktree/WATCHDOG-FromEval.md" },
				},
			],
		};
		expect(touchedWatchdogFiles("eval", { code: "..." }, evalDetails, "/tmp/worktree")).toEqual(["/tmp/worktree/WATCHDOG-FromEval.md"]);
	});
});
