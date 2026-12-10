import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-coding-agent";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionRuntime as RuntimeActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import { runDeletion, supportedPlatform, trashUnavailable } from "../agent/extensions/delete-guard/backends.ts";
import deleteGuard from "../agent/extensions/delete-guard/index.ts";
import { validateTargets } from "../agent/extensions/delete-guard/targets.ts";
import { loggerOf } from "./host-fixtures.ts";

let root: string;
let cwd: string;
let keep: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(path.join(tmpdir(), "dg-tool-")));
	cwd = path.join(root, "work", "cwd");
	mkdirSync(cwd, { recursive: true });
	keep = path.join(root, "keep.txt");
	writeFileSync(keep, "k");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const refusedPaths = (paths: string[]): string[] => {
	const result = validateTargets(paths, cwd);
	return result.kind === "refused" ? result.refusals.map((refusal) => refusal.given) : [];
};

describe("validateTargets", () => {
	test.each([
		["/", "filesystem root"],
		[homedir(), "home directory"],
		[".", "session cwd"],
		["..", "ancestor of the session cwd"],
		["~/x", "`~`"],
		["", "empty"],
		["   ", "empty"],
		["nope", "does not exist"],
	])("refuses %p together with a valid path and names it (%s)", (bad, reason) => {
		const result = validateTargets([keep, bad], cwd);
		expect(result.kind).toBe("refused");
		if (result.kind !== "refused") return;
		expect(result.refusals).toHaveLength(1);
		expect(result.refusals[0]?.given).toBe(bad);
		expect(result.refusals[0]?.reason).toContain(reason);
	});

	test("refuses a symbolic link whose target is an ancestor of the cwd", () => {
		const link = path.join(root, "up");
		symlinkSync(path.join(cwd, ".."), link);
		expect(refusedPaths([`${link}/.`])).toEqual([`${link}/.`]);
		expect(refusedPaths([link])).toEqual([link]);
	});

	test("refuses the cwd reached through a symbolic link to it", () => {
		const link = path.join(root, "here");
		symlinkSync(cwd, link);
		expect(refusedPaths([link])).toEqual([link]);
	});

	test.skipIf(path.dirname(homedir()) === path.parse(homedir()).root)("refuses an ancestor of the home directory", () => {
		const result = validateTargets([path.dirname(homedir())], cwd);
		expect(result.kind === "refused" && result.refusals[0]?.reason).toContain("ancestor of the home directory");
	});

	test("refuses the cwd spelled with different case on a case-insensitive volume", () => {
		const variant = cwd.toUpperCase();
		if (!existsSync(variant)) return;
		expect(refusedPaths([variant])).toEqual([variant]);
	});

	test("refuses an existing ancestor of a removed cwd by identity, not only by spelling", () => {
		const real = path.join(root, "real");
		mkdirSync(path.join(real, "gone"), { recursive: true });
		symlinkSync(real, path.join(root, "alias"));
		const removed = path.join(root, "alias", "gone");
		rmSync(path.join(real, "gone"), { recursive: true });
		const result = validateTargets([real], removed);
		expect(result.kind === "refused" && result.refusals[0]?.reason).toContain("ancestor of the session cwd");
	});

	test("accepts a dangling symbolic link as the link itself", () => {
		const link = path.join(root, "dangling");
		symlinkSync(path.join(root, "gone"), link);
		expect(validateTargets([link], cwd)).toEqual({ kind: "ok", targets: [{ given: link, operand: link, kind: "link" }] });
	});

	test("refuses a path whose `..` or trailing slash passes through a symbolic link", () => {
		mkdirSync(path.join(root, "real", "x"), { recursive: true });
		mkdirSync(path.join(root, "x"));
		symlinkSync(path.join(root, "real", "x"), path.join(root, "link"));
		const dotdot = `${path.join(root, "link")}/../x`;
		const slash = `${path.join(root, "link")}/`;
		expect(refusedPaths([dotdot])).toEqual([dotdot]);
		expect(refusedPaths([slash])).toEqual([slash]);
		expect(validateTargets([path.join(root, "link")], cwd).kind).toBe("ok");
	});

	test("takes `$HOME` and globs as literal file names", () => {
		const dollar = path.join(root, "$HOME");
		writeFileSync(dollar, "x");
		const ok = validateTargets([dollar], cwd);
		expect(ok).toEqual({ kind: "ok", targets: [{ given: dollar, operand: dollar, kind: "file" }] });
		expect(refusedPaths([path.join(root, "*.txt")])).toEqual([path.join(root, "*.txt")]);
	});

	test("resolves relative paths against the cwd", () => {
		writeFileSync(path.join(cwd, "rel.txt"), "r");
		expect(validateTargets(["rel.txt"], cwd)).toEqual({
			kind: "ok",
			targets: [{ given: "rel.txt", operand: path.join(cwd, "rel.txt"), kind: "file" }],
		});
	});
});

describe("runDeletion", () => {
	test("permanent removes a non-empty directory", async () => {
		const dir = path.join(root, "p", "q");
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, "f"), "f");
		const outcomes = await runDeletion(
			process.platform === "darwin" ? "darwin" : "linux",
			"permanent",
			[{ given: "p", operand: path.join(root, "p"), kind: "directory" }],
			undefined,
		);
		expect(outcomes.map((outcome) => outcome.kind)).toEqual(["done"]);
		expect(existsSync(path.join(root, "p"))).toBe(false);
		expect(existsSync(keep)).toBe(true);
	});

	test.skipIf(process.platform !== "linux")("trash on Linux writes files/ and info/ per the freedesktop spec", async () => {
		const previous = process.env.XDG_DATA_HOME;
		process.env.XDG_DATA_HOME = path.join(root, "data");
		try {
			const dir = path.join(root, "d");
			mkdirSync(dir);
			writeFileSync(path.join(dir, "f"), "f");
			const a = path.join(root, "a.txt");
			writeFileSync(a, "a");
			const outcomes = await runDeletion(
				"linux",
				"trash",
				[
					{ given: "a.txt", operand: a, kind: "file" },
					{ given: "d", operand: dir, kind: "directory" },
				],
				undefined,
			);
			expect(outcomes.map((outcome) => outcome.kind)).toEqual(["done", "done"]);
			const trash = path.join(root, "data", "Trash");
			expect(readFileSync(path.join(trash, "files", "a.txt"), "utf8")).toBe("a");
			expect(existsSync(path.join(trash, "files", "d", "f"))).toBe(true);
			expect(existsSync(a)).toBe(false);
			const info = readFileSync(path.join(trash, "info", "a.txt.trashinfo"), "utf8");
			expect(info).toMatch(new RegExp(`^\\[Trash Info\\]\\nPath=${a}\\nDeletionDate=\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\n$`));

			writeFileSync(a, "second");
			const again = await runDeletion("linux", "trash", [{ given: "a.txt", operand: a, kind: "file" }], undefined);
			expect(again.map((outcome) => outcome.kind)).toEqual(["done"]);
			expect(readFileSync(path.join(trash, "files", "a.txt.2"), "utf8")).toBe("second");
			expect(existsSync(path.join(trash, "info", "a.txt.2.trashinfo"))).toBe(true);

			writeFileSync(path.join(trash, "files", "b.txt"), "old");
			const b = path.join(root, "b.txt");
			writeFileSync(b, "new");
			const third = await runDeletion("linux", "trash", [{ given: "b.txt", operand: b, kind: "file" }], undefined);
			expect(third.map((outcome) => outcome.kind)).toEqual(["done"]);
			expect(readFileSync(path.join(trash, "files", "b.txt"), "utf8")).toBe("old");
			expect(readFileSync(path.join(trash, "files", "b.txt.2"), "utf8")).toBe("new");
		} finally {
			if (previous === undefined) delete process.env.XDG_DATA_HOME;
			else process.env.XDG_DATA_HOME = previous;
		}
	});

	test.skipIf(process.platform !== "darwin")(
		"trash on macOS moves files, directories, and dangling symlinks into $HOME/.Trash without overwriting collisions",
		async () => {
			expect(trashUnavailable("darwin")).toBeNull();
			const previous = process.env.HOME;
			const fakeHome = path.join(root, "home");
			mkdirSync(fakeHome);
			process.env.HOME = fakeHome;
			try {
				const dir = path.join(root, "my.dir");
				mkdirSync(dir);
				writeFileSync(path.join(dir, "f"), "f");
				const a = path.join(root, "a.txt");
				writeFileSync(a, "a");
				const dead = path.join(root, "dead");
				symlinkSync(path.join(root, "missing"), dead);
				const weird = path.join(root, "-weird 中文.txt");
				writeFileSync(weird, "w");

				const outcomes = await runDeletion(
					"darwin",
					"trash",
					[
						{ given: "a.txt", operand: a, kind: "file" },
						{ given: "my.dir", operand: dir, kind: "directory" },
						{ given: "dead", operand: dead, kind: "link" },
						{ given: "-weird 中文.txt", operand: weird, kind: "file" },
					],
					undefined,
				);
				const trash = path.join(fakeHome, ".Trash");
				expect(outcomes).toEqual([
					{ kind: "done", given: "a.txt", note: `moved to ${path.join(trash, "a.txt")}` },
					{ kind: "done", given: "my.dir", note: `moved to ${path.join(trash, "my.dir")}` },
					{ kind: "done", given: "dead", note: `moved to ${path.join(trash, "dead")}` },
					{ kind: "done", given: "-weird 中文.txt", note: `moved to ${path.join(trash, "-weird 中文.txt")}` },
				]);
				expect(readFileSync(path.join(trash, "a.txt"), "utf8")).toBe("a");
				expect(readFileSync(path.join(trash, "my.dir", "f"), "utf8")).toBe("f");
				expect(lstatSync(path.join(trash, "dead")).isSymbolicLink()).toBe(true);
				expect(readFileSync(path.join(trash, "-weird 中文.txt"), "utf8")).toBe("w");
				expect(existsSync(a)).toBe(false);
				expect(existsSync(dir)).toBe(false);

				writeFileSync(a, "second");
				mkdirSync(dir);
				writeFileSync(path.join(dir, "g"), "g");
				symlinkSync(path.join(root, "missing2"), dead);
				const again = await runDeletion(
					"darwin",
					"trash",
					[
						{ given: "a.txt", operand: a, kind: "file" },
						{ given: "my.dir", operand: dir, kind: "directory" },
						{ given: "dead", operand: dead, kind: "link" },
					],
					undefined,
				);
				expect(again).toEqual([
					{ kind: "done", given: "a.txt", note: `moved to ${path.join(trash, "a 2.txt")}` },
					{ kind: "done", given: "my.dir", note: `moved to ${path.join(trash, "my.dir 2")}` },
					{ kind: "done", given: "dead", note: `moved to ${path.join(trash, "dead 2")}` },
				]);
				expect(readFileSync(path.join(trash, "a.txt"), "utf8")).toBe("a");
				expect(readFileSync(path.join(trash, "a 2.txt"), "utf8")).toBe("second");
				expect(readFileSync(path.join(trash, "my.dir", "f"), "utf8")).toBe("f");
				expect(readFileSync(path.join(trash, "my.dir 2", "g"), "utf8")).toBe("g");
				expect(lstatSync(path.join(trash, "dead")).isSymbolicLink()).toBe(true);
				expect(lstatSync(path.join(trash, "dead 2")).isSymbolicLink()).toBe(true);
			} finally {
				if (previous === undefined) delete process.env.HOME;
				else process.env.HOME = previous;
			}
		},
	);

	test.skipIf(process.platform !== "darwin")(
		"trash on macOS reports failure and keeps the source intact when the trash directory is unwritable",
		async () => {
			const previous = process.env.HOME;
			const fakeHome = path.join(root, "ro-home");
			const trash = path.join(fakeHome, ".Trash");
			mkdirSync(trash, { recursive: true });
			chmodSync(trash, 0o500);
			process.env.HOME = fakeHome;
			try {
				const a = path.join(root, "stay.txt");
				writeFileSync(a, "stay");
				const outcomes = await runDeletion("darwin", "trash", [{ given: "stay.txt", operand: a, kind: "file" }], undefined);
				expect(outcomes).toHaveLength(1);
				expect(outcomes[0]?.kind).toBe("failed");
				expect(readFileSync(a, "utf8")).toBe("stay");
			} finally {
				chmodSync(trash, 0o700);
				if (previous === undefined) delete process.env.HOME;
				else process.env.HOME = previous;
			}
		},
	);

	test("a cancelled call starts no deletion and reports every path as not attempted", async () => {
		const previous = process.env.XDG_DATA_HOME;
		process.env.XDG_DATA_HOME = path.join(root, "data");
		try {
			const a = path.join(root, "a.txt");
			const b = path.join(root, "b.txt");
			writeFileSync(a, "a");
			writeFileSync(b, "b");
			const controller = new AbortController();
			controller.abort();
			const targets = [
				{ given: "a.txt", operand: a, kind: "file" as const },
				{ given: "b.txt", operand: b, kind: "file" as const },
			];
			for (const mode of ["trash", "permanent"] as const) {
				const outcomes = await runDeletion(supportedPlatform(process.platform) ?? "linux", mode, targets, controller.signal);
				expect(outcomes).toEqual([
					{ kind: "failed", given: "a.txt", error: "not attempted: the call was cancelled before this path" },
					{ kind: "failed", given: "b.txt", error: "not attempted: the call was cancelled before this path" },
				]);
			}
			expect(readFileSync(a, "utf8")).toBe("a");
			expect(readFileSync(b, "utf8")).toBe("b");
		} finally {
			if (previous === undefined) delete process.env.XDG_DATA_HOME;
			else process.env.XDG_DATA_HOME = previous;
		}
	});
});

async function registeredDeleteTool() {
	const runtime: RuntimeActions = new ExtensionRuntime();
	runtime.getActiveTools = () => ["bash", "delete"];
	const extension = await loadExtensionFromFactory(
		(api) => {
			api.logger = loggerOf();
			deleteGuard(api);
		},
		cwd,
		new EventBus(),
		runtime,
		"delete-guard",
	);
	const tool = extension.tools.get("delete")?.definition;
	if (tool === undefined) throw new Error("delete tool was not registered");
	return tool;
}

function firstText(result: AgentToolResult): string | undefined {
	const part = result.content[0];
	return part?.type === "text" ? part.text : undefined;
}

describe.skipIf(supportedPlatform(process.platform) === null)("delete tool", () => {
	test("passes the call's abort signal down, so a cancelled call deletes nothing", async () => {
		const previous = process.env.XDG_DATA_HOME;
		process.env.XDG_DATA_HOME = path.join(root, "data");
		try {
			const a = path.join(cwd, "a.txt");
			const b = path.join(cwd, "b.txt");
			writeFileSync(a, "a");
			writeFileSync(b, "b");
			const controller = new AbortController();
			controller.abort();
			const tool = await registeredDeleteTool();
			const result = await tool.execute(
				"call",
				{ paths: ["a.txt", "b.txt"] },
				controller.signal,
				undefined,
				stubExtensionContext({ cwd, hasUI: false }),
			);
			expect(result.isError).toBe(true);
			expect(firstText(result)).toBe(
				[
					"delete (trash): 2 of 2 failed; the ok lines took effect, so retry only the failed paths",
					"failed a.txt: not attempted: the call was cancelled before this path",
					"failed b.txt: not attempted: the call was cancelled before this path",
				].join("\n"),
			);
			expect(existsSync(a)).toBe(true);
			expect(existsSync(b)).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.XDG_DATA_HOME;
			else process.env.XDG_DATA_HOME = previous;
		}
	});
});
