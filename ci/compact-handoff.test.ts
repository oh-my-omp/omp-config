import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_COMPACTION_SETTINGS, type FileOperations } from "@oh-my-pi/pi-agent-core";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
	type SessionCompactEvent,
	type SessionCompactingEvent,
	type SessionCompactingResult,
	SessionManager,
} from "@oh-my-pi/pi-coding-agent";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { COMPACT_REGISTRY_SYMBOL, isCompacting } from "../agent/extensions/_shared/omomp-shared/compact-handoff.ts";
import { stubExtensionApi, stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import { USER_INTENT_SOURCE, USER_INTENT_SYMBOL } from "../agent/extensions/_shared/omomp-shared/user-intent.ts";
import langNag from "../agent/extensions/lang-nag/index.ts";
import repoRules from "../agent/extensions/repo-rules/index.ts";
import toolPolicyNag from "../agent/extensions/tool-policy-nag/index.ts";
import turnJudge from "../agent/extensions/turn-judge/index.ts";
import userIntent from "../agent/extensions/user-intent/index.ts";
import waitGuard from "../agent/extensions/wait-guard/index.ts";
import { registerWatchdog } from "../agent/extensions/watchdog-agent/runtime.ts";
import { loggerOf, sessionManagerOf, uiContext } from "./host-fixtures.ts";

type HookHandler = (event: unknown, ctx: ExtensionContext) => unknown;

interface MockHost {
	readonly pi: ExtensionAPI;
	readonly handlers: Map<string, HookHandler[]>;
	emit<T>(eventName: string, event: unknown, ctx: ExtensionContext): Promise<T[]>;
}

function createMockHost(): MockHost {
	const handlers = new Map<string, HookHandler[]>();
	const pi = stubExtensionApi({
		events: new EventBus(),
		logger: loggerOf(),
		on<F extends HookHandler>(eventName: string, handler: F) {
			const list = handlers.get(eventName) ?? [];
			list.push(handler);
			handlers.set(eventName, list);
		},
		registerCommand: () => {},
		registerTool: () => {},
		registerMessageRenderer: () => {},
		appendEntry: () => {},
		sendMessage: () => {},
		sendUserMessage: async () => {},
		getActiveTools: () => [],
		getAllTools: () => [],
	});

	return {
		pi,
		handlers,
		async emit<T>(eventName: string, event: unknown, ctx: ExtensionContext): Promise<T[]> {
			const results: T[] = [];
			for (const handler of handlers.get(eventName) ?? []) {
				const value = await handler(event, ctx);
				if (value !== undefined) results.push(value as T);
			}
			return results;
		},
	};
}

function createMockCtx(cwd: string, sessionManager = sessionManagerOf(cwd)): ExtensionContext {
	return stubExtensionContext({
		cwd,
		agent: { kind: "main", id: "main-1", name: "main", depth: 0 },
		sessionManager,
		hasUI: false,
		isIdle: () => true,
		getSystemPrompt: () => [],
		ui: uiContext(),
	});
}

function resetRegistry(): void {
	Reflect.deleteProperty(globalThis, COMPACT_REGISTRY_SYMBOL);
	Reflect.deleteProperty(globalThis, USER_INTENT_SYMBOL);
}

describe("omp-config compact-handoff integration", () => {
	beforeEach(resetRegistry);
	afterEach(resetRegistry);

	test("all compaction-aware extensions aggregate into one session.compacting handler with claims, guards and in-place fileOps pruning", async () => {
		const host = createMockHost();
		repoRules(host.pi);
		toolPolicyNag(host.pi);
		turnJudge(host.pi);
		registerWatchdog(host.pi);
		langNag(host.pi);
		waitGuard(host.pi);

		expect(host.handlers.get("session.compacting")?.length).toBe(1);

		const ctx = createMockCtx("/repo");
		const fileOps: FileOperations = {
			read: new Set(["/tmp/scratch.log", "/Users/mouriya/.local/state/ghc/run/record.json?q=.results", "/repo/src/index.ts:1-40"]),
			written: new Set(["/repo/src/new.ts"]),
			edited: new Set(["/repo/src/existing.ts?q=foo"]),
		};

		const beforeEvent: SessionBeforeCompactEvent = {
			type: "session_before_compact",
			preparation: {
				messagesToSummarize: [],
				turnPrefixMessages: [],
				recentMessages: [],
				fileOps,
				isSplitTurn: false,
				firstKeptEntryId: "entry-1",
				tokensBefore: 100_000,
				settings: DEFAULT_COMPACTION_SETTINGS,
			},
			branchEntries: [],
			signal: new AbortController().signal,
		};

		await host.emit("session_before_compact", beforeEvent, ctx);
		expect(isCompacting(ctx.sessionManager)).toBe(true);
		expect(fileOps.read.has("/tmp/scratch.log")).toBe(false);
		expect(fileOps.read.has("src/index.ts")).toBe(true);
		expect(fileOps.edited.has("src/existing.ts")).toBe(true);
		expect(fileOps.written.has("src/new.ts")).toBe(true);

		const compactingEvent: SessionCompactingEvent = {
			type: "session.compacting",
			sessionId: "sess-1",
			messages: [],
		};
		const results = await host.emit<SessionCompactingResult>("session.compacting", compactingEvent, ctx);
		expect(results.length).toBe(1);

		const result = results[0];
		expect(result?.prompt).toContain("## User Intent & Session Rulings");
		expect(result?.prompt).toContain("## Decisions & Domain Dead Ends");
		expect(result?.prompt).toContain("## Code Anchors & Verified Invocations");
		expect(result?.prompt).toContain("## Landed Milestones & Executed Verifications");
		expect(result?.prompt).not.toContain("## Handoff to Kept Tail");
		expect(result?.prompt).not.toContain("Active uncommitted worktree/branch state");
		expect(result?.prompt).not.toContain('"Fix X", "Verify Y"');
		const extraContext = (result?.context ?? []).join("\n");
		expect(extraContext).toContain("harness-provided [omp-core]");
		expect(extraContext).toContain("this request stops at the compaction cut");
		expect(extraContext).toContain("live runtime handles");
		expect(extraContext).toContain("[omp-config/repo-rules]");
		expect(extraContext).toContain("noise-guard [omp-config/tool-policy-nag]");
		expect(extraContext).toContain("你为什么不遵守system prompt");
		expect(extraContext).toContain("noise-guard [omp-config/turn-judge]");
		expect(extraContext).toContain("noise-guard [omp-config/watchdog-agent]");
		expect(extraContext).toContain("noise-guard [omp-config/lang-nag]");
		expect(extraContext).toContain("noise-guard [omp-config/wait-guard]");

		const compactEvent: SessionCompactEvent = {
			type: "session_compact",
			compactionEntry: {
				type: "compaction",
				id: "cmp-1",
				parentId: null,
				timestamp: new Date().toISOString(),
				summary: "ok",
				firstKeptEntryId: "entry-1",
				tokensBefore: 100_000,
			},
			fromExtension: false,
		};
		await host.emit("session_compact", compactEvent, ctx);
		expect(isCompacting(ctx.sessionManager)).toBe(false);
	});

	test("user-intent extension attaches on main and registers harness-provided claim plus guidance block in compact-handoff", async () => {
		const host = createMockHost();
		repoRules(host.pi);
		userIntent(host.pi);
		expect(host.handlers.get("session.compacting")?.length).toBe(1);
		const sm = SessionManager.inMemory("/repo");
		sm.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Keep user-intent as compaction guidance" }],
			attribution: "user",
			timestamp: 1,
		});
		const ctx = createMockCtx("/repo", sm);
		const results = await host.emit<SessionCompactingResult>(
			"session.compacting",
			{ type: "session.compacting", sessionId: "sess-ui", messages: [] },
			ctx,
		);
		expect(results.length).toBe(1);
		const contextItems = results[0]?.context ?? [];
		expect(contextItems.join("\n")).toContain(`harness-provided [${USER_INTENT_SOURCE}]`);
		const guidance = contextItems.find((item) => item.startsWith(`guidance [${USER_INTENT_SOURCE}]\n`));
		expect(guidance).toBeDefined();
		expect(guidance).toContain("<user-intent-reference>");
		expect(guidance).toContain("Keep user-intent as compaction guidance");
	});
});
