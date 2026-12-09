import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext, ToolResultEventResult } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { clearToolTopics } from "../agent/extensions/_shared/omomp-shared/internal-url.ts";
import toolTopics from "../agent/extensions/tool-topics/index.ts";

afterEach(() => {
	clearToolTopics();
	InternalUrlRouter.resetForTests();
});

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface WriteFailure {
	readonly path: string;
	readonly text: string;
}

const INJECTED_TOPIC = /<tool-topic-injection rule="[^"]*" topic="([^"]+)">/g;

function session(): (failure: WriteFailure) => Promise<string[]> {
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
		cwd: "/tmp/tool-topics-write-refusals",
		agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		sessionManager: { getLeafId: () => null, getEntry: () => undefined },
	} as unknown as ExtensionContext;
	return async ({ path, text }) => {
		const handler = handlers.get("tool_result");
		if (handler === undefined) throw new Error("tool_result handler not registered");
		const event = {
			type: "tool_result",
			toolCallId: "call",
			toolName: "write",
			input: { path, content: "" },
			isError: true,
			content: [{ type: "text", text }],
			details: undefined,
		};
		const result = (await handler(event, ctx)) as ToolResultEventResult | undefined;
		return [...(result?.additionalContext ?? "").matchAll(INJECTED_TOPIC)].map((match) => match[1] ?? "");
	};
}

describe("write-refusals-error and control-URI writes", () => {
	test("failed proc:// and agent:// writes inject nothing and keep help://write/refusals for a real refusal", async () => {
		const fire = session();
		expect(
			await fire({
				path: "proc://ReviewPr674Body.PatchAndEvidenceValidity/kill",
				text: "Background job or service not found: ReviewPr674Body.PatchAndEvidenceValidity",
			}),
		).toEqual([]);
		expect(
			await fire({ path: "agent://ReviewPr674Body.BodyLine11VsEvidence", text: "agent:// messages require non-empty content." }),
		).toEqual([]);
		expect(
			await fire({
				path: "src/app.ts:10-20",
				text: "write target 'src/app.ts:10-20' ends with a read-tool selector ':10-20' and no such file exists — refusing to create a literal file by that name.",
			}),
		).toEqual(["help://write/refusals"]);
	});

	test("an unknown or misspelled scheme is still a refused file write", async () => {
		const refusal = "Unknown URI-like write target 'porc://Job/kill'. Prefix the path with './' to write it as a filesystem path.";
		expect(await session()({ path: "porc://Job/kill", text: refusal })).toEqual(["help://write/refusals"]);
	});
});
