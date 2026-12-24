import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BeforeAgentStartEvent, ExtensionContext, ToolResultEvent, TurnStartEvent } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { stubExtensionApi, stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import systemPromptReplace from "../agent/extensions-last/system-prompt-replace/index.ts";
import { loggerOf, MAIN_AGENT, sessionHandle, sessionManagerOf, uiContext } from "./host-fixtures.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

const root = fs.mkdtempSync(join(tmpdir(), "spr-cache-"));

afterAll(() => {
	AgentRegistry.resetGlobalForTests();
	fs.rmSync(root, { recursive: true, force: true });
});

function project(name: string, files: Readonly<Record<string, string>>): string {
	const dir = join(root, name);
	fs.mkdirSync(join(dir, ".git"), { recursive: true });
	fs.mkdirSync(join(dir, ".omp"), { recursive: true });
	for (const [file, text] of Object.entries(files)) fs.writeFileSync(join(dir, ".omp", file), text);
	return dir;
}

function rulePath(dir: string, file: string): string {
	return join(dir, ".omp", file);
}

interface Session {
	readonly notices: string[];
	setPrompt(prompt: readonly string[]): void;
	rebuildUntil(finished: Promise<void>): Promise<void>;
	start(reason: "prompt" | "revive"): Promise<unknown>;
	afterTool(): Promise<unknown>;
}

function startSession(cwd: string, initialPrompt: readonly string[]): Session {
	const handlers = new Map<string, Handler[]>();
	const notices: string[] = [];
	let prompt = initialPrompt;
	const pi = stubExtensionApi({
		logger: loggerOf(),
		on<F extends Handler>(name: string, handler: F) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
	});
	systemPromptReplace(pi);
	const sessionManager = sessionManagerOf(cwd, { getEntries: () => [], getLeafId: () => null });
	const ctx = stubExtensionContext({
		cwd,
		agent: MAIN_AGENT,
		model: undefined,
		sessionManager,
		getSystemPrompt: () => [...prompt],
		hasUI: true,
		ui: uiContext({
			notify: (message) => {
				notices.push(message);
			},
		}),
	});
	const emit = async (name: string, event: unknown): Promise<unknown> => {
		let merged: object | undefined;
		for (const handler of handlers.get(name) ?? []) {
			const result = await handler(event, ctx);
			if (typeof result === "object" && result !== null) merged = { ...merged, ...result };
		}
		return merged;
	};
	return {
		notices,
		setPrompt(next) {
			prompt = next;
		},
		rebuildUntil(finished) {
			const queued = Promise.withResolvers<void>();
			AgentRegistry.global().register({
				id: cwd,
				displayName: cwd,
				kind: "main",
				session: sessionHandle({
					sessionManager,
					getPromptCacheStatus: () => undefined,
					runToolRegistryMutation: (mutation) => {
						queued.resolve();
						return finished.then(mutation);
					},
				}),
				status: "idle",
			});
			return queued.promise;
		},
		async start(reason) {
			const turnStart: TurnStartEvent = { type: "turn_start", turnIndex: 0, timestamp: 0 };
			await emit("turn_start", turnStart);
			const beforeStart: BeforeAgentStartEvent = { type: "before_agent_start", reason, prompt: "go", systemPrompt: [...prompt] };
			return emit("before_agent_start", beforeStart);
		},
		afterTool() {
			const toolResult: ToolResultEvent = {
				type: "tool_result",
				toolName: "read",
				toolCallId: "call",
				input: { path: "file.txt" },
				content: [],
				details: undefined,
				isError: false,
			};
			return emit("tool_result", toolResult);
		},
	};
}

function systemPromptOf(result: unknown): string {
	if (typeof result !== "object" || result === null || !("systemPrompt" in result) || !Array.isArray(result.systemPrompt)) return "";
	return result.systemPrompt.join("\n");
}

function contextOf(result: unknown): string {
	return typeof result === "object" && result !== null && "additionalContext" in result ? String(result.additionalContext) : "";
}

async function toolResults(session: Session, count: number): Promise<string[]> {
	const delivered: string[] = [];
	for (let i = 0; i < count; i++) delivered.push(contextOf(await session.afterTool()));
	return delivered;
}

const TARGET_RULE = '- literal: "ALPHA-TARGET"\n  replace: "BETA-REPLACEMENT"\n';
const ABSENT_RULE = '- literal: "ABSENT-TARGET"\n  replace: "NEVER-WRITTEN"\n';
const ADDED_RULE = '- literal: "GAMMA-TARGET"\n  replace: "EPSILON-ADDED"\n';
const BOTH_TARGETS = ["start ALPHA-TARGET and GAMMA-TARGET end"];
const BOTH_APPLIED = "start BETA-REPLACEMENT and EPSILON-ADDED end";

function matchTheTargets(dir: string): void {
	fs.writeFileSync(rulePath(dir, "REPLACE-SYSTEM-test.yml"), TARGET_RULE);
	fs.writeFileSync(rulePath(dir, "REPLACE-SYSTEM-zadded.yml"), ADDED_RULE);
}

describe("system-prompt-replace rule evaluation on tool results", () => {
	test("rule files that start matching after a prompt that delivered nothing stay out of tool results and apply at the next prompt", async () => {
		const dir = project("no-edit", { "REPLACE-SYSTEM-test.yml": ABSENT_RULE });
		const session = startSession(dir, BOTH_TARGETS);
		expect(await session.start("prompt")).toBeUndefined();
		matchTheTargets(dir);
		expect(await toolResults(session, 3)).toEqual(["", "", ""]);
		expect(systemPromptOf(await session.start("prompt"))).toBe(BOTH_APPLIED);
	});

	test("a revive neither evaluates nor discards the earlier evaluation: tool results deliver nothing and the next prompt applies the changed rule files", async () => {
		const dir = project("revive-after-prompt", { "REPLACE-SYSTEM-test.yml": ABSENT_RULE });
		const session = startSession(dir, BOTH_TARGETS);
		expect(await session.start("prompt")).toBeUndefined();
		matchTheTargets(dir);
		expect(await session.start("revive")).toBeUndefined();
		expect(await toolResults(session, 3)).toEqual(["", "", ""]);
		expect(systemPromptOf(await session.start("prompt"))).toBe(BOTH_APPLIED);
	});

	test("after a revive without an earlier prompt only the first tool result evaluates the rules, later ones deliver nothing even when a rule file changes", async () => {
		const dir = project("revive-first", { "REPLACE-SYSTEM-test.yml": TARGET_RULE });
		const session = startSession(dir, ["host prompt with ALPHA-TARGET inside"]);
		expect(await session.start("revive")).toBeUndefined();
		const delivered = contextOf(await session.afterTool());
		expect(delivered).toContain("<original>\nhost prompt with ALPHA-TARGET inside\n</original>");
		expect(delivered).toContain("<replacement>\nhost prompt with BETA-REPLACEMENT inside\n</replacement>");
		fs.writeFileSync(rulePath(dir, "REPLACE-SYSTEM-test.yml"), '- literal: "ALPHA-TARGET"\n  replace: "OMEGA-LATER"\n');
		expect(await toolResults(session, 2)).toEqual(["", ""]);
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

	test("a prompt is rewritten only after the rebuild queued in its session has finished, with the rules as they are then", async () => {
		const dir = project("rebuild", { "REPLACE-SYSTEM-test.yml": TARGET_RULE });
		const session = startSession(dir, ["start ALPHA-TARGET end"]);
		const rebuild = Promise.withResolvers<void>();
		const queued = session.rebuildUntil(rebuild.promise);
		const started = session.start("prompt");
		await Promise.race([queued, started]);
		fs.writeFileSync(rulePath(dir, "REPLACE-SYSTEM-test.yml"), '- literal: "ALPHA-TARGET"\n  replace: "AFTER-REBUILD"\n');
		rebuild.resolve();
		expect(systemPromptOf(await started)).toBe("start AFTER-REBUILD end");
	});

	test("a prompt that changes after agent start gets its edits through the next tool result", async () => {
		const session = startSession(project("changed", { "REPLACE-SYSTEM-test.yml": TARGET_RULE }), ["nothing to replace"]);
		await session.start("prompt");
		session.setPrompt(["rebuilt prompt with ALPHA-TARGET"]);
		const delivered = contextOf(await session.afterTool());
		expect(delivered).toContain("<original>\nrebuilt prompt with ALPHA-TARGET\n</original>");
		expect(delivered).toContain("<replacement>\nrebuilt prompt with BETA-REPLACEMENT\n</replacement>");
	});

	test("an edited, added, deleted or broken rule file takes effect at the next prompt, and a broken one warns once", async () => {
		const dir = project("files", { "REPLACE-SYSTEM-test.yml": TARGET_RULE });
		const session = startSession(dir, ["one ALPHA-TARGET two GAMMA-TARGET"]);
		expect(systemPromptOf(await session.start("prompt"))).toBe("one BETA-REPLACEMENT two GAMMA-TARGET");
		fs.writeFileSync(rulePath(dir, "REPLACE-SYSTEM-test.yml"), '- literal: "ALPHA-TARGET"\n  replace: "DELTA-REPLACEMENT-EDITED"\n');
		expect(systemPromptOf(await session.start("prompt"))).toBe("one DELTA-REPLACEMENT-EDITED two GAMMA-TARGET");
		const addedPath = rulePath(dir, "REPLACE-SYSTEM-zadded.yml");
		fs.writeFileSync(addedPath, ADDED_RULE);
		expect(systemPromptOf(await session.start("prompt"))).toBe("one DELTA-REPLACEMENT-EDITED two EPSILON-ADDED");
		fs.unlinkSync(addedPath);
		expect(systemPromptOf(await session.start("prompt"))).toBe("one DELTA-REPLACEMENT-EDITED two GAMMA-TARGET");
		fs.writeFileSync(addedPath, "- literal: [unclosed\n");
		expect(systemPromptOf(await session.start("prompt"))).toBe("one DELTA-REPLACEMENT-EDITED two GAMMA-TARGET");
		await session.start("prompt");
		expect(session.notices.filter((notice) => notice.includes("REPLACE-SYSTEM-zadded.yml"))).toHaveLength(1);
	});

	test("a rewrite that keeps the rule file's size takes effect at the next prompt", async () => {
		const dir = project("same-size", { "REPLACE-SYSTEM-test.yml": TARGET_RULE });
		const path = rulePath(dir, "REPLACE-SYSTEM-test.yml");
		const session = startSession(dir, ["start ALPHA-TARGET end"]);
		expect(systemPromptOf(await session.start("prompt"))).toBe("start BETA-REPLACEMENT end");
		const writtenAt = fs.statSync(path).mtimeMs;
		fs.writeFileSync(path, TARGET_RULE.replace("BETA", "ZETA"));
		fs.utimesSync(path, new Date(), new Date(writtenAt + 5000));
		expect(systemPromptOf(await session.start("prompt"))).toBe("start ZETA-REPLACEMENT end");
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"an unreadable rule file is skipped with one warning across prompts and applies once readable again",
		async () => {
			const dir = project("unreadable", { "REPLACE-SYSTEM-denied.yml": TARGET_RULE });
			const path = rulePath(dir, "REPLACE-SYSTEM-denied.yml");
			const session = startSession(dir, ["start ALPHA-TARGET end"]);
			fs.chmodSync(path, 0o000);
			try {
				expect(await session.start("prompt")).toBeUndefined();
				expect(await session.start("prompt")).toBeUndefined();
				expect(session.notices.filter((notice) => notice.includes("REPLACE-SYSTEM-denied.yml"))).toHaveLength(1);
				fs.chmodSync(path, 0o644);
				expect(systemPromptOf(await session.start("prompt"))).toBe("start BETA-REPLACEMENT end");
			} finally {
				fs.chmodSync(path, 0o644);
			}
		},
	);
});
