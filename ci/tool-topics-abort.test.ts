import { describe, expect, test } from "bun:test";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { isolateToolTopicsState, loadToolTopics } from "./tool-topics-host.ts";

isolateToolTopicsState();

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
		const { fire } = loadToolTopics();
		expect(await fire({ toolName: "write", isError: true, input: { path: "notes.txt", content: "x" }, text: aborted })).toEqual([]);
		expect(await fire({ toolName: "read", isError: true, input: { path: "notes.txt" }, text: aborted })).toEqual([]);
		expect(await fire({ toolName: "read", isError: true, input: { path: "notes.txt" }, text: await cancelledText("irc") })).toEqual([]);
	});

	test("a cancelled write leaves help://write/refusals for the session's next real refusal", async () => {
		const { fire } = loadToolTopics();
		expect(
			await fire({ toolName: "write", isError: true, input: { path: "notes.txt", content: "x" }, text: await cancelledText() }),
		).toEqual([]);
		const refusal = "Unknown URI-like write target 'bogus://x'. Prefix the path with './' to write it as a filesystem path.";
		expect(await fire({ toolName: "write", isError: true, input: { path: "bogus://x", content: "x" }, text: refusal })).toEqual([
			"help://write/refusals",
		]);
	});

	test("real failures and timeouts still fire onError rules, and result-pattern rules are unchanged", async () => {
		const { fire } = loadToolTopics();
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
