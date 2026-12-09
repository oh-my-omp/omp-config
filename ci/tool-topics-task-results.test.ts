import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prompt } from "@oh-my-pi/pi-utils";
import { isolateToolTopicsState, loadToolTopics } from "./tool-topics-host.ts";

const HOST_PROMPTS = join(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/prompts/tools");
const SPAWN_FEEDBACK = readFileSync(join(HOST_PROMPTS, "task-spawn-feedback.md"), "utf8");
const TASK_SUMMARY = readFileSync(join(HOST_PROMPTS, "task-summary.md"), "utf8");

isolateToolTopicsState();

interface TaskOutcome {
	readonly isError: boolean;
	readonly text: string;
}

function session(): (outcome: TaskOutcome) => Promise<string[]> {
	const { fire } = loadToolTopics();
	return ({ isError, text }) => fire({ toolName: "task", input: { tasks: [{ name: "ReviewA", agent: "task:mid" }] }, isError, text });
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
