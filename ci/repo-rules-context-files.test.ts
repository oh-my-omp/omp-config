import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@oh-my-pi/pi-coding-agent";
import { disableProvider, enableProvider, isProviderEnabled } from "@oh-my-pi/pi-coding-agent/capability";
import { invalidate } from "@oh-my-pi/pi-coding-agent/capability/fs";
import repoRules from "../agent/extensions/repo-rules/index.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

const NATIVE_PROVIDERS = ["agents-md", "claude-md"] as const;
const roots: string[] = [];
const disabledByTest: string[] = [];

beforeAll(() => {
	for (const id of NATIVE_PROVIDERS) {
		if (!isProviderEnabled(id)) continue;
		disableProvider(id);
		disabledByTest.push(id);
	}
});

afterAll(() => {
	for (const id of disabledByTest) enableProvider(id);
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function makeRepo(): string {
	const root = mkdtempSync(join(tmpdir(), "rr-ctx-"));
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
		mkdirSync(join(repo, relative, ".."), { recursive: true });
		writeFileSync(join(repo, relative), content);
	}
	return repo;
}

function editImported(file: string, content: string): void {
	writeFileSync(file, content);
	invalidate(file);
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
	// SAFETY: repo-rules and its shared helpers reach only the ExtensionAPI members stubbed here.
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
	// SAFETY: repo-rules reads only cwd, agent, sessionManager, hasUI, isIdle, getSystemPrompt and ui from its context.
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
	const toolResult: ToolResultEvent = {
		type: "tool_result",
		toolName: "grep",
		toolCallId: "call-1",
		input: {},
		content: [],
		details: undefined,
		isError: false,
	};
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

describe("repo-rules context files on tool results", () => {
	test("repeated tool results keep the loaded context files, imports included, until a context file changes", async () => {
		const repo = makeRepo();
		const notes = join(repo, "pkg/notes.md");
		const session = startSession(join(repo, "pkg"), "main");
		const loaded = await session.afterTool();
		expect(loaded).toContain("Root agents guide.");
		expect(loaded).toContain("Package claude guide.");
		expect(loaded).toContain("Imported package notes.");
		editImported(notes, "Edited package notes.\n");
		for (let i = 0; i < 3; i++) {
			const context = await session.afterTool();
			expect(context).toContain("Root agents guide.");
			expect(context).toContain("Package claude guide.");
			expect(context).toContain("Imported package notes.");
			expect(context).not.toContain("Edited package notes.");
		}
		writeFileSync(join(repo, "pkg/CLAUDE.md"), "Package guide after the edit, longer than before.\n@notes.md\n");
		for (let i = 0; i < 2; i++) {
			const context = await session.afterTool();
			expect(context).toContain("Root agents guide.");
			expect(context).toContain("Package guide after the edit, longer than before.");
			expect(context).toContain("Edited package notes.");
			expect(context).not.toContain("Package claude guide.");
			expect(context).not.toContain("Imported package notes.");
		}
	});

	test("an edited context file reaches the next tool result", async () => {
		const repo = makeRepo();
		const session = startSession(join(repo, "pkg"), "main");
		expect(await session.afterTool()).toContain("Package claude guide.");
		writeFileSync(join(repo, "pkg/CLAUDE.md"), "Package guide after the edit, longer than before.\n");
		const context = await session.afterTool();
		expect(context).toContain("Package guide after the edit, longer than before.");
		expect(context).not.toContain("Package claude guide.");
	});

	test("a context file created or deleted after the first delivery reaches the next tool result", async () => {
		const repo = makeRepo();
		const agents = join(repo, "pkg/AGENTS.md");
		const session = startSession(join(repo, "pkg"), "main");
		expect(await session.afterTool()).toContain("Package claude guide.");
		writeFileSync(agents, "Package agents guide.\n");
		const created = await session.afterTool();
		expect(created).toContain("Package agents guide.");
		expect(created).not.toContain("Package claude guide.");
		rmSync(agents);
		const deleted = await session.afterTool();
		expect(deleted).toContain("Package claude guide.");
		expect(deleted).not.toContain("Package agents guide.");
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
