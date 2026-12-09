import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@oh-my-pi/pi-coding-agent";
import repoRules from "../agent/extensions/repo-rules/index.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

const root = mkdtempSync(join(tmpdir(), "rr-local-"));
const repo = join(root, "repo");
const home = join(root, "home");
const sessionLocal = join(home, ".omp/agent/sessions/-repo/2026-12-09T00-00-00-000Z_s1/local");

mkdirSync(join(repo, ".git"), { recursive: true });
mkdirSync(join(repo, ".claude/rules"), { recursive: true });
writeFileSync(
	join(repo, ".claude/rules/omp-maintenance.md"),
	"---\npaths: /**/{omp,.omp,omp-*,*-omp,*-omp-*}/**\n---\nMaintain omp with the omp-maintenance procedure.\n",
);
const RULE_MARKER = `<path-scoped-rule path="${realpathSync(join(repo, ".claude/rules/omp-maintenance.md"))}"`;

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

interface Session {
	readonly afterTool: (event: ToolResultEvent) => Promise<string>;
}

function startSession(): Session {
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
	const ctx = {
		cwd: repo,
		agent: { kind: "main", id: "main-1", name: "main" },
		sessionManager: {
			getCwd: () => repo,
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
	const emit = async (name: string, event: unknown): Promise<unknown[]> => {
		const results: unknown[] = [];
		for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
		return results;
	};
	return {
		async afterTool(event) {
			await emit("turn_start", { type: "turn_start" });
			const results = await emit("tool_result", event);
			return results
				.map((result) =>
					typeof result === "object" && result !== null && "additionalContext" in result ? String(result.additionalContext) : "",
				)
				.join("\n");
		},
	};
}

function toolResult(toolName: string, input: Record<string, unknown>, details: unknown): ToolResultEvent {
	return { type: "tool_result", toolName, toolCallId: "call-1", input, content: [], details, isError: false } as ToolResultEvent;
}

describe("repo-rules path-scoped rules for session-internal local:// URIs", () => {
	test("reading a local:// URI injects no rule matching its ~/.omp session file", async () => {
		const context = await startSession().afterTool(
			toolResult(
				"read",
				{ path: "local://0.log:raw" },
				{ resolvedPath: join(sessionLocal, "0.log"), meta: { source: { type: "internal", value: "local://0.log" } } },
			),
		);
		expect(context).not.toContain("<path-scoped-rules>");
		expect(context).not.toContain(RULE_MARKER);
	});

	test("writing a local:// URI injects no rule matching its ~/.omp session file", async () => {
		const context = await startSession().afterTool(
			toolResult("write", { path: "local://notes.md", content: "x" }, { resolvedPath: join(sessionLocal, "notes.md") }),
		);
		expect(context).not.toContain("<path-scoped-rules>");
	});

	test("read and write dispatched inside bash on local:// URIs inject no rule", async () => {
		const context = await startSession().afterTool(
			toolResult(
				"bash",
				{ command: "read local://0.log && write local://notes.md x" },
				{
					toolCommands: [
						{
							tool: "read",
							mode: "execute",
							exitCode: 0,
							args: { path: "local://0.log" },
							inner: { resolvedPath: join(sessionLocal, "0.log"), meta: { source: { type: "internal", value: "local://0.log" } } },
						},
						{
							tool: "write",
							mode: "execute",
							exitCode: 0,
							args: { path: "local://notes.md", content: "x" },
							inner: { resolvedPath: join(sessionLocal, "notes.md") },
						},
					],
				},
			),
		);
		expect(context).not.toContain("<path-scoped-rules>");
	});

	test("reading a real file under ~/.omp still injects the matching rule", async () => {
		const config = join(home, ".omp/agent/config.yml");
		const context = await startSession().afterTool(
			toolResult("read", { path: config }, { resolvedPath: config, meta: { source: { type: "path", value: config } } }),
		);
		expect(context).toContain("<path-scoped-rules>");
		expect(context).toContain(RULE_MARKER);
		expect(context).toContain(`a file this call touched (${config})`);
	});

	test("writing a real file under ~/.omp, directly or inside bash, still injects the matching rule", async () => {
		const direct = join(home, ".omp/agent/AGENTS.md");
		const directContext = await startSession().afterTool(toolResult("write", { path: direct, content: "x" }, { resolvedPath: direct }));
		expect(directContext).toContain(RULE_MARKER);
		const dispatched = join(home, ".omp/agent/models.yml");
		const dispatchedContext = await startSession().afterTool(
			toolResult(
				"bash",
				{ command: `write ${dispatched} x` },
				{
					toolCommands: [
						{ tool: "write", mode: "execute", exitCode: 0, args: { path: dispatched, content: "x" }, inner: { resolvedPath: dispatched } },
					],
				},
			),
		);
		expect(dispatchedContext).toContain(RULE_MARKER);
	});
});
