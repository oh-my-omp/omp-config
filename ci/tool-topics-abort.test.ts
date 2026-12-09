import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext, ToolResultEventResult } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { clearToolTopics } from "../agent/extensions/_shared/omomp-shared/internal-url.ts";
import toolTopics from "../agent/extensions/tool-topics/index.ts";

afterEach(() => {
	clearToolTopics();
	InternalUrlRouter.resetForTests();
});

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface ToolOutcome {
	readonly toolName: string;
	readonly isError: boolean;
	readonly input: Record<string, unknown>;
	readonly text: string;
}

const INJECTED_TOPIC = /<tool-topic-injection rule="[^"]*" topic="([^"]+)">/g;

function session(): (outcome: ToolOutcome) => Promise<string[]> {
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
		cwd: "/tmp/tool-topics-abort",
		agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		sessionManager: { getLeafId: () => null, getEntry: () => undefined },
	} as unknown as ExtensionContext;
	return async ({ toolName, isError, input, text }) => {
		const handler = handlers.get("tool_result");
		if (handler === undefined) throw new Error("tool_result handler not registered");
		const event = {
			type: "tool_result",
			toolCallId: "call",
			toolName,
			input,
			isError,
			content: [{ type: "text", text }],
			details: undefined,
		};
		const result = (await handler(event, ctx)) as ToolResultEventResult | undefined;
		return [...(result?.additionalContext ?? "").matchAll(INJECTED_TOPIC)].map((match) => match[1] ?? "");
	};
}

async function cancelledText(reason?: unknown): Promise<string> {
	const controller = new AbortController();
	const pending = untilAborted(controller.signal, new Promise<never>(() => {}));
	if (reason === undefined) controller.abort();
	else controller.abort(reason);
	return pending.then(
		() => "",
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
}

describe("tool-topic-injection onError rules on cancelled tool calls", () => {
	test("a write or read cancelled by a turn abort injects no failure topic", async () => {
		const aborted = await cancelledText();
		expect(aborted).toBe("Aborted: The operation was aborted.");
		const fire = session();
		expect(await fire({ toolName: "write", isError: true, input: { path: "notes.txt", content: "x" }, text: aborted })).toEqual([]);
		expect(await fire({ toolName: "read", isError: true, input: { path: "notes.txt" }, text: aborted })).toEqual([]);
		expect(await fire({ toolName: "read", isError: true, input: { path: "notes.txt" }, text: await cancelledText("irc") })).toEqual([]);
	});

	test("a cancelled write leaves help://write/refusals for the session's next real refusal", async () => {
		const fire = session();
		expect(
			await fire({ toolName: "write", isError: true, input: { path: "notes.txt", content: "x" }, text: await cancelledText() }),
		).toEqual([]);
		const refusal = "Unknown URI-like write target 'bogus://x'. Prefix the path with './' to write it as a filesystem path.";
		expect(await fire({ toolName: "write", isError: true, input: { path: "bogus://x", content: "x" }, text: refusal })).toEqual([
			"help://write/refusals",
		]);
	});

	test("real failures and timeouts still fire onError rules, and result-pattern rules are unchanged", async () => {
		const fire = session();
		expect(await fire({ toolName: "read", isError: true, input: { path: "missing.txt" }, text: "Path 'missing.txt' not found" })).toEqual([
			"help://read/failures",
		]);
		const timeout = await cancelledText(new Error("Timeout"));
		expect(timeout).toBe("Aborted: Timeout");
		expect(await fire({ toolName: "grep", isError: true, input: { pattern: "needle" }, text: timeout })).toEqual(["help://grep/results"]);
		expect(await fire({ toolName: "bash", isError: false, input: { command: "make" }, text: "done\n[raw output: local://3.log]" })).toEqual(
			["help://bash/output"],
		);
	});
});
