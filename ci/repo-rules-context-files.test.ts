import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@oh-my-pi/pi-coding-agent";
import { disableProvider, enableProvider } from "@oh-my-pi/pi-coding-agent/capability";
import repoRules from "../agent/extensions/repo-rules/index.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

const roots: string[] = [];

beforeAll(() => {
	disableProvider("agents-md");
	disableProvider("claude-md");
});

afterAll(() => {
	enableProvider("agents-md");
	enableProvider("claude-md");
	for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function makeRepo(): string {
	const root = fs.mkdtempSync(join(tmpdir(), "rr-ctx-"));
	roots.push(root);
	const repo = join(root, "repo");
	const files: Record<string, string> = {
		".git/HEAD": "ref: refs/heads/main\n",
		"AGENTS.md": "Root agents guide.\n",
		"CLAUDE.md": "Root claude guide.\n",
		"pkg/CLAUDE.md": "Package claude guide.\n@notes.md\n",
		"pkg/notes.md": "Imported package notes.\n",
		"other/CLAUDE.md": "Other directory guide.\n",
	};
	for (const [relative, content] of Object.entries(files)) {
		fs.mkdirSync(join(repo, relative, ".."), { recursive: true });
		fs.writeFileSync(join(repo, relative), content);
	}
	return repo;
}

interface Session {
	readonly ctx: { cwd: string; agent: { kind: "main" | "sub"; id: string; name: string } };
	readonly prompt: () => Promise<string>;
	readonly afterTool: () => Promise<string>;
}

function textOf(result: unknown): string {
	if (typeof result !== "object" || result === null) return "";
	if ("additionalContext" in result) return String(result.additionalContext);
	if ("message" in result && typeof result.message === "object" && result.message !== null && "content" in result.message)
		return String(result.message.content);
	return "";
}

function startSession(cwd: string, kind: "main" | "sub"): Session {
	const handlers = new Map<string, Handler[]>();
	const pi = {
		events: {},
		logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
		on(name: string, handler: Handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerCommand: () => {},
		registerTool: () => {},
		registerMessageRenderer: () => {},
		appendEntry: () => {},
		sendMessage: () => {},
		sendUserMessage: () => {},
		getActiveTools: () => [],
		getAllTools: () => [],
	} as unknown as ExtensionAPI;
	repoRules(pi);
	const state = { cwd, agent: { kind, id: `${kind}-1`, name: kind } };
	const ctx = {
		get cwd() {
			return state.cwd;
		},
		get agent() {
			return state.agent;
		},
		sessionManager: {
			getCwd: () => state.cwd,
			getBranch: () => [],
			getEntries: () => [],
			getLeafId: () => null,
			getSessionFile: () => undefined,
		},
		hasUI: false,
		isIdle: () => true,
		getSystemPrompt: () => [],
		ui: { notify: () => {}, confirm: async () => false },
	} as unknown as ExtensionContext;
	const emit = async (name: string, event: unknown): Promise<string> => {
		const texts: string[] = [];
		for (const handler of handlers.get(name) ?? []) texts.push(textOf(await handler(event, ctx)));
		return texts.join("\n");
	};
	const toolResult = {
		type: "tool_result",
		toolName: "grep",
		toolCallId: "call-1",
		input: {},
		content: [],
		details: undefined,
		isError: false,
	} as unknown as ToolResultEvent;
	return {
		ctx: state,
		async prompt() {
			await emit("turn_start", { type: "turn_start" });
			return await emit("before_agent_start", { type: "before_agent_start", prompt: "go", systemPrompt: [] });
		},
		async afterTool() {
			await emit("turn_start", { type: "turn_start" });
			return await emit("tool_result", toolResult);
		},
	};
}

function contextFileArgs(calls: readonly (readonly unknown[])[]): string[] {
	return calls.map((call) => String(call[0])).filter((file) => basename(file) === "AGENTS.md" || basename(file) === "CLAUDE.md");
}

describe("repo-rules context files on tool results", () => {
	test("repeated tool results in the same cwd and audience neither walk nor read context files again", async () => {
		const session = startSession(join(makeRepo(), "pkg"), "main");
		expect(await session.prompt()).toContain("Package claude guide.");
		const spies = [
			spyOn(fs, "statSync"),
			spyOn(fs, "readFileSync"),
			spyOn(fs, "existsSync"),
			spyOn(fs, "readdirSync"),
			spyOn(fs.promises, "readFile"),
		];
		try {
			for (let i = 0; i < 3; i++) {
				const context = await session.afterTool();
				expect(context).toContain("Root agents guide.");
				expect(context).toContain("Package claude guide.");
			}
			expect(spies.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0, 0, 0]);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	test("the first load of a cwd reads its context files without synchronous file system calls", async () => {
		const session = startSession(join(makeRepo(), "pkg"), "main");
		const statSync = spyOn(fs, "statSync");
		const readFileSync = spyOn(fs, "readFileSync");
		try {
			const delivered = await session.prompt();
			expect(delivered).toContain("Root agents guide.");
			expect(delivered).toContain("Package claude guide.");
			expect(contextFileArgs(statSync.mock.calls)).toEqual([]);
			expect(contextFileArgs(readFileSync.mock.calls)).toEqual([]);
		} finally {
			statSync.mockRestore();
			readFileSync.mockRestore();
		}
	});

	test("an edited context file reaches the next tool result", async () => {
		const repo = makeRepo();
		const session = startSession(join(repo, "pkg"), "main");
		expect(await session.afterTool()).toContain("Package claude guide.");
		fs.writeFileSync(join(repo, "pkg/CLAUDE.md"), "Package guide after the edit, longer than before.\n");
		const context = await session.afterTool();
		expect(context).toContain("Package guide after the edit, longer than before.");
		expect(context).not.toContain("Package claude guide.");
	});

	test("a cwd change delivers the new directory's context files", async () => {
		const repo = makeRepo();
		const session = startSession(join(repo, "pkg"), "main");
		expect(await session.afterTool()).toContain("Package claude guide.");
		session.ctx.cwd = join(repo, "other");
		const context = await session.afterTool();
		expect(context).toContain("Other directory guide.");
		expect(context).not.toContain("Package claude guide.");
	});

	test("keeps slot priority, farthest-first order and @ imports, and gives subagents CLAUDE.md instead of AGENTS.md", async () => {
		const repo = makeRepo();
		const main = await startSession(join(repo, "pkg"), "main").prompt();
		expect(main).not.toContain("Root claude guide.");
		expect(main.indexOf('<context-file path="AGENTS.md">')).toBeGreaterThan(-1);
		expect(main.indexOf('<context-file path="AGENTS.md">')).toBeLessThan(main.indexOf('<context-file path="pkg/CLAUDE.md">'));
		expect(main).toContain("Imported package notes.");
		const sub = await startSession(join(repo, "pkg"), "sub").afterTool();
		expect(sub).not.toContain("Root agents guide.");
		expect(sub.indexOf('<context-file path="CLAUDE.md">')).toBeGreaterThan(-1);
		expect(sub.indexOf('<context-file path="CLAUDE.md">')).toBeLessThan(sub.indexOf('<context-file path="pkg/CLAUDE.md">'));
	});
});
