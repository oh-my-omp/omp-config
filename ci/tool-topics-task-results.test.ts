import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolResultEventResult } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { prompt } from "@oh-my-pi/pi-utils";
import { clearToolTopics } from "../agent/extensions/_shared/omomp-shared/internal-url.ts";
import toolTopics from "../agent/extensions/tool-topics/index.ts";

const HOST_PROMPTS = join(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/prompts/tools");
const SPAWN_FEEDBACK = readFileSync(join(HOST_PROMPTS, "task-spawn-feedback.md"), "utf8");
const TASK_SUMMARY = readFileSync(join(HOST_PROMPTS, "task-summary.md"), "utf8");

afterEach(() => {
	clearToolTopics();
	InternalUrlRouter.resetForTests();
});

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface TaskOutcome {
	readonly isError: boolean;
	readonly text: string;
}

const INJECTED_TOPIC = /<tool-topic-injection rule="[^"]*" topic="([^"]+)">/g;

function session(): (outcome: TaskOutcome) => Promise<string[]> {
	const handlers = new Map<string, Handler>();
	// SAFETY: tool-topics only calls on, logger and getAllTools while installing and handling tool_result
	const pi = {
		on(name: string, fn: Handler) {
			handlers.set(name, fn);
		},
		logger: { warn() {}, info() {}, debug() {}, error() {} },
		getAllTools: () => [],
	} as unknown as ExtensionAPI;
	toolTopics(pi);
	// SAFETY: tool_result reads only cwd, agent and the session manager's leaf entries
	const ctx = {
		cwd: "/tmp/tool-topics-task-results",
		agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		sessionManager: { getLeafId: () => null, getEntry: () => undefined },
	} as unknown as ExtensionContext;
	return async ({ isError, text }) => {
		const handler = handlers.get("tool_result");
		if (handler === undefined) throw new Error("tool_result handler not registered");
		const event = {
			type: "tool_result",
			toolCallId: "call",
			toolName: "task",
			input: { tasks: [{ name: "ReviewA", agent: "task:mid" }] },
			isError,
			content: [{ type: "text", text }],
			details: undefined,
		};
		const result = (await handler(event, ctx)) as ToolResultEventResult | undefined;
		return [...(result?.additionalContext ?? "").matchAll(INJECTED_TOPIC)].map((match) => match[1] ?? "");
	};
}

function spawnAcknowledgment(scheduleFailureSummary: string): string {
	const started = [
		{ agentId: "Review.BodyVsEvidence", jobId: "Review.BodyVsEvidence" },
		{ agentId: "Review.PatchValidity", jobId: "Review.PatchValidity" },
	];
	return prompt
		.render(SPAWN_FEEDBACK, {
			mixed: scheduleFailureSummary !== "",
			lifecycle: true,
			ircEnabled: true,
			singular: false,
			singleCall: false,
			showListing: true,
			count: started.length,
			agentId: started[0]?.agentId,
			jobId: started[0]?.jobId,
			agentLabel: "task:mid, task:low",
			started,
			scheduleFailureSummary,
		})
		.trim();
}

function taskResult(truncated: boolean): string {
	return prompt.render(TASK_SUMMARY, {
		agentName: "task:mid",
		id: "ReviewA",
		status: "completed",
		duration: "41s",
		preview: "Findings: the patch id matches the evidence.",
		truncated,
		meta: { lineCount: 812, charSize: "38.2 KB" },
		mergeSummary: "",
	});
}

describe("task-results-truncated against host task results", () => {
	test("a normal background spawn with the agent:// footer injects nothing and keeps the topic's delivery", async () => {
		const acknowledgment = spawnAcknowledgment("");
		expect(acknowledgment).toContain("Agent output/transcripts remain readable at agent://<id> / history://<id>.");
		expect(acknowledgment).toContain("write agent://<id> messages a live agent.");
		const fire = session();
		expect(await fire({ isError: false, text: acknowledgment })).toEqual([]);
		expect(await fire({ isError: true, text: 'Unknown agent "reviewer". Available agents: task:low, task:mid, task:high' })).toEqual([
			"help://task/results",
		]);
	});

	test("truncated results, scheduling failures and failed calls still inject help://task/results", async () => {
		const truncated = taskResult(true);
		expect(truncated).toContain('<preview full-output="agent://ReviewA">');
		expect(await session()({ isError: false, text: truncated })).toEqual(["help://task/results"]);
		const partial = spawnAcknowledgment(" Failed to schedule 1 spawn: Review.Extra: background job limit reached.");
		expect(await session()({ isError: false, text: partial })).toEqual(["help://task/results"]);
		expect(await session()({ isError: false, text: "Failed to start background task jobs: A: limit; B: limit" })).toEqual([
			"help://task/results",
		]);
		expect(await session()({ isError: false, text: "ReviewA failed to register: job cap reached" })).toEqual(["help://task/results"]);
		expect(await session()({ isError: true, text: "Task preflight rejected: duplicate name ReviewA" })).toEqual(["help://task/results"]);
	});
});
