import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import systemPromptReplace from "../agent/extensions-last/system-prompt-replace/index.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

const root = fs.mkdtempSync(join(tmpdir(), "spr-cache-"));

afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

let spies: { mockRestore(): void }[] = [];

afterEach(() => {
	for (const spy of spies) spy.mockRestore();
	spies = [];
});

function project(name: string, files: Readonly<Record<string, string>>): string {
	const dir = join(root, name);
	fs.mkdirSync(join(dir, ".git"), { recursive: true });
	fs.mkdirSync(join(dir, ".omp"), { recursive: true });
	for (const [file, text] of Object.entries(files)) fs.writeFileSync(join(dir, ".omp", file), text);
	return dir;
}

interface Session {
	readonly notices: string[];
	setPrompt(prompt: readonly string[]): void;
	start(reason: "prompt" | "revive"): Promise<unknown>;
	afterTool(): Promise<unknown>;
}

function startSession(cwd: string, initialPrompt: readonly string[]): Session {
	const handlers = new Map<string, Handler[]>();
	const notices: string[] = [];
	let prompt = initialPrompt;
	const pi = {
		logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
		on(name: string, handler: Handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
	} as unknown as ExtensionAPI;
	systemPromptReplace(pi);
	const ctx = {
		cwd,
		agent: { kind: "main", id: "main", name: "main" },
		model: undefined,
		sessionManager: { getCwd: () => cwd, getEntries: () => [], getLeafId: () => null, getBranch: () => [] },
		getSystemPrompt: () => [...prompt],
		hasUI: true,
		ui: { notify: (message: string) => notices.push(message) },
	} as unknown as ExtensionContext;
	const emit = async (name: string, event: unknown): Promise<unknown> => {
		let last: unknown;
		for (const handler of handlers.get(name) ?? []) last = await handler(event, ctx);
		return last;
	};
	return {
		notices,
		setPrompt(next) {
			prompt = next;
		},
		async start(reason) {
			await emit("turn_start", { type: "turn_start" });
			return emit("before_agent_start", { type: "before_agent_start", reason, prompt: "go", systemPrompt: [...prompt] });
		},
		afterTool() {
			return emit("tool_result", { type: "tool_result", toolName: "read", toolCallId: "call", input: {}, content: [], isError: false });
		},
	};
}

function countRuleFileWork(): () => number {
	const counted = [
		spyOn(fs, "readdirSync"),
		spyOn(fs, "readFileSync"),
		spyOn(fs.promises, "readFile"),
		spyOn(fs.promises, "stat"),
		spyOn(Bun.YAML, "parse"),
	];
	spies.push(...counted);
	const baseline = counted.map((spy) => spy.mock.calls.length);
	return () => counted.reduce((sum, spy, index) => sum + spy.mock.calls.length - (baseline[index] ?? 0), 0);
}

function systemPromptOf(result: unknown): string {
	if (typeof result !== "object" || result === null || !("systemPrompt" in result) || !Array.isArray(result.systemPrompt)) return "";
	return result.systemPrompt.join("\n");
}

function contextOf(result: unknown): string {
	return typeof result === "object" && result !== null && "additionalContext" in result ? String(result.additionalContext) : "";
}

const TARGET_RULE = '- literal: "ALPHA-TARGET"\n  replace: "BETA-REPLACEMENT"\n';

describe("system-prompt-replace rule evaluation on tool results", () => {
	test("repeated tool results after a turn with no edit neither list directories nor read or parse rule files", async () => {
		const session = startSession(project("no-edit", { "REPLACE-SYSTEM-test.yml": TARGET_RULE }), ["a prompt without the target"]);
		await session.start("prompt");
		const work = countRuleFileWork();
		for (let i = 0; i < 3; i++) await session.afterTool();
		expect(work()).toBe(0);
	});

	test("after a revive only the first tool result evaluates the rules, later ones repeat its edits without file work", async () => {
		const session = startSession(project("revive", { "REPLACE-SYSTEM-test.yml": TARGET_RULE }), ["host prompt with ALPHA-TARGET inside"]);
		await session.start("revive");
		const first = countRuleFileWork();
		const delivered = contextOf(await session.afterTool());
		expect(first()).toBeGreaterThan(0);
		expect(delivered).toContain("<original>\nALPHA-TARGET\n</original>");
		expect(delivered).toContain("<replacement>\nBETA-REPLACEMENT\n</replacement>");
		const later = countRuleFileWork();
		const repeats = [await session.afterTool(), await session.afterTool()];
		expect(later()).toBe(0);
		expect(repeats.map(contextOf)).toEqual(["", ""]);
	});
});

describe("system-prompt-replace rule behavior that stays", () => {
	test("a matching rule rewrites the prompt at agent start and tool results on that prompt add nothing", async () => {
		const session = startSession(project("rewrite", { "REPLACE-SYSTEM-test.yml": TARGET_RULE }), ["start ALPHA-TARGET end"]);
		const result = await session.start("prompt");
		expect(systemPromptOf(result)).toBe("start BETA-REPLACEMENT end");
		session.setPrompt(["start BETA-REPLACEMENT end"]);
		expect(contextOf(await session.afterTool())).toBe("");
	});

	test("a prompt that changes after agent start gets its edits through the next tool result", async () => {
		const session = startSession(project("changed", { "REPLACE-SYSTEM-test.yml": TARGET_RULE }), ["nothing to replace"]);
		await session.start("prompt");
		session.setPrompt(["rebuilt prompt with ALPHA-TARGET"]);
		const delivered = contextOf(await session.afterTool());
		expect(delivered).toContain("<original>\nALPHA-TARGET\n</original>");
		expect(delivered).toContain("<replacement>\nBETA-REPLACEMENT\n</replacement>");
	});

	test("an edited, added, deleted or broken rule file takes effect at the next prompt, and a broken one warns once", async () => {
		const dir = project("files", { "REPLACE-SYSTEM-test.yml": TARGET_RULE });
		const session = startSession(dir, ["one ALPHA-TARGET two GAMMA-TARGET"]);
		expect(systemPromptOf(await session.start("prompt"))).toBe("one BETA-REPLACEMENT two GAMMA-TARGET");
		fs.writeFileSync(join(dir, ".omp", "REPLACE-SYSTEM-test.yml"), '- literal: "ALPHA-TARGET"\n  replace: "DELTA-REPLACEMENT-EDITED"\n');
		expect(systemPromptOf(await session.start("prompt"))).toBe("one DELTA-REPLACEMENT-EDITED two GAMMA-TARGET");
		const addedPath = join(dir, ".omp", "REPLACE-SYSTEM-zadded.yml");
		fs.writeFileSync(addedPath, '- literal: "GAMMA-TARGET"\n  replace: "EPSILON-ADDED"\n');
		expect(systemPromptOf(await session.start("prompt"))).toBe("one DELTA-REPLACEMENT-EDITED two EPSILON-ADDED");
		fs.unlinkSync(addedPath);
		expect(systemPromptOf(await session.start("prompt"))).toBe("one DELTA-REPLACEMENT-EDITED two GAMMA-TARGET");
		fs.writeFileSync(addedPath, "- literal: [unclosed\n");
		expect(systemPromptOf(await session.start("prompt"))).toBe("one DELTA-REPLACEMENT-EDITED two GAMMA-TARGET");
		await session.start("prompt");
		expect(session.notices.filter((notice) => notice.includes("REPLACE-SYSTEM-zadded.yml"))).toHaveLength(1);
	});

	test("unchanged rule files reuse cached parse results across prompts without re-reading or re-parsing", async () => {
		const dir = project("stat-cache", { "REPLACE-SYSTEM-test.yml": TARGET_RULE });
		const session = startSession(dir, ["start ALPHA-TARGET end"]);
		expect(systemPromptOf(await session.start("prompt"))).toBe("start BETA-REPLACEMENT end");
		const statSpy = spyOn(fs.promises, "stat");
		const readSpy = spyOn(fs.promises, "readFile");
		const syncReadSpy = spyOn(fs, "readFileSync");
		const parseSpy = spyOn(Bun.YAML, "parse");
		spies.push(statSpy, readSpy, syncReadSpy, parseSpy);
		expect(systemPromptOf(await session.start("prompt"))).toBe("start BETA-REPLACEMENT end");
		expect(statSpy.mock.calls.length).toBeGreaterThan(0);
		expect(readSpy.mock.calls.length).toBe(0);
		expect(syncReadSpy.mock.calls.length).toBe(0);
		expect(parseSpy.mock.calls.length).toBe(0);
	});

	test("a transient readFile error is not cached once the rule file becomes readable", async () => {
		const dir = project("transient-read", { "REPLACE-SYSTEM-test.yml": TARGET_RULE });
		const targetPath = join(dir, ".omp", "REPLACE-SYSTEM-test.yml");
		const session = startSession(dir, ["start ALPHA-TARGET end"]);
		const originalReadFile = fs.promises.readFile.bind(fs.promises);
		let failOnce = true;
		const readSpy = spyOn(fs.promises, "readFile").mockImplementation(((...args: Parameters<typeof fs.promises.readFile>) => {
			if (failOnce && String(args[0]) === targetPath) {
				failOnce = false;
				return Promise.reject(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));
			}
			return Reflect.apply(originalReadFile, fs.promises, args) as ReturnType<typeof fs.promises.readFile>;
		}) as typeof fs.promises.readFile);
		spies.push(readSpy);
		expect(systemPromptOf(await session.start("prompt"))).toBe("");
		expect(systemPromptOf(await session.start("prompt"))).toBe("start BETA-REPLACEMENT end");
	});
});
