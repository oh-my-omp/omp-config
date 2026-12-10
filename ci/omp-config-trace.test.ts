import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type OmpTrace, type ScriptedTurn, type ServedRequest, traceOmp, wireMessage } from "./omp-trace-harness.ts";

type Oracle = "prefix" | "delivery" | "replace";

type Violation = { readonly oracle: Oracle; readonly at: string; readonly detail: string };

const APPEND = join(import.meta.dir, "..", "agent", "extensions", "append-system-model", "index.ts");
const REPLACE = join(import.meta.dir, "..", "agent", "extensions-last", "system-prompt-replace", "index.ts");
const TAMPER_HISTORY = join(import.meta.dir, "fixtures", "trace-tamper-history.ts");
const TAMPER_DROP = join(import.meta.dir, "fixtures", "trace-tamper-drop.ts");
const TAMPER_SYSTEM = join(import.meta.dir, "fixtures", "trace-tamper-system.ts");
const SOURCE_TAG = '<system-reminder source="omp-config/append-system-model">';
const SUPERSEDE = "This reminder supersedes every earlier reminder from omp-config/append-system-model; only this one applies.";
const FIRST = "TRACE-FRAGMENT-FIRST";
const SECOND = "TRACE-FRAGMENT-SECOND";
const TARGET = "You are omp's trusted coding assistant.";
const REPLACED = "TRACE-REPLACED-SYSTEM-LINE";
const RUN_TIMEOUT_MS = 30_000;
const SCRIPT: readonly ScriptedTurn[] = [
	{ text: "", calls: [{ name: "read", arguments: { path: "notes.txt" } }] },
	{ text: "done one" },
	{ text: "done two" },
];
const EXPECTED_BLOCKS: readonly number[] = [1, 1, 2];

const workspaces: string[] = [];
let clean: OmpTrace | undefined;
let history: OmpTrace | undefined;
let dropped: OmpTrace | undefined;
let drift: OmpTrace | undefined;

function fragmentText(body: string): string {
	return `---\ntarget: main\n---\n${body}\n`;
}

function traced(extensions: readonly string[]): Promise<OmpTrace> {
	const cwd = mkdtempSync("/tmp/omp-config-trace-work-");
	workspaces.push(cwd);
	mkdirSync(join(cwd, ".git"));
	mkdirSync(join(cwd, ".omp"));
	writeFileSync(join(cwd, "notes.txt"), "trace notes\n");
	writeFileSync(join(cwd, "APPEND-SYSTEM-trace.md"), fragmentText(FIRST));
	writeFileSync(
		join(cwd, ".omp", "REPLACE-SYSTEM-trace.yml"),
		`- literal: ${JSON.stringify(TARGET)}\n  replace: ${JSON.stringify(`${TARGET} ${REPLACED}`)}\n`,
	);
	return traceOmp({
		cwd,
		extensions: [APPEND, ...extensions, REPLACE],
		script: SCRIPT,
		steps: [
			{ prompt: "first prompt" },
			{ prompt: "second prompt", before: () => writeFileSync(join(cwd, "APPEND-SYSTEM-trace.md"), fragmentText(SECOND)) },
		],
		timeoutMs: RUN_TIMEOUT_MS,
	});
}

function finished(trace: OmpTrace | undefined): OmpTrace {
	if (trace === undefined) throw new Error("the omp runs did not finish");
	return trace;
}

function firstChangedLine(before: string, after: string): string {
	const left = before.split("\n");
	const right = after.split("\n");
	const index = left.findIndex((line, at) => line !== right[at]);
	const at = index < 0 ? left.length : index;
	return `${JSON.stringify(left[at] ?? "")} -> ${JSON.stringify(right[at] ?? "")}`;
}

function prefixViolations(requests: readonly ServedRequest[]): Violation[] {
	const violations: Violation[] = [];
	for (const [index, request] of requests.entries()) {
		const previous = requests[index - 1];
		if (previous === undefined) continue;
		if (!Bun.deepEquals(previous.body.tools, request.body.tools)) {
			violations.push({ oracle: "prefix", at: `request ${index + 1} tools`, detail: "the tool list changed" });
		}
		const before = previous.body.messages;
		const after = request.body.messages;
		const changed = before.findIndex((message, at) => !Bun.deepEquals(message, after[at]));
		if (changed >= 0) {
			violations.push({
				oracle: "prefix",
				at: `request ${index + 1} message ${changed}`,
				detail: firstChangedLine(wireMessage(before[changed]).text, wireMessage(after[changed]).text),
			});
		}
	}
	return violations;
}

function blocksOf(request: ServedRequest | undefined): string[] {
	return (request?.body.messages ?? [])
		.map(wireMessage)
		.filter((message) => message.role !== "system" && message.text.includes(SOURCE_TAG))
		.map((message) => message.text);
}

function deliveryViolations(requests: readonly ServedRequest[]): Violation[] {
	const violations: Violation[] = [];
	for (const [index, request] of requests.entries()) {
		const at = `request ${index + 1}`;
		if (wireMessage(request.body.messages[0]).text.includes(SOURCE_TAG)) {
			violations.push({ oracle: "delivery", at, detail: "the system message carries the block" });
		}
		const count = blocksOf(request).length;
		const expected = EXPECTED_BLOCKS[index] ?? 0;
		if (count !== expected) violations.push({ oracle: "delivery", at, detail: `carries ${count} blocks, expected ${expected}` });
	}
	const [first, second] = blocksOf(requests.at(-1));
	if (first !== undefined && (!first.includes(FIRST) || first.includes(SECOND))) {
		violations.push({ oracle: "delivery", at: "block 1", detail: "does not carry only the first fragment" });
	}
	if (
		second !== undefined &&
		(!second.startsWith(`${SOURCE_TAG}\n${SUPERSEDE}\n\n`) || !second.includes(SECOND) || second.includes(FIRST))
	) {
		violations.push({ oracle: "delivery", at: "block 2", detail: "does not supersede with only the edited fragment" });
	}
	return violations;
}

function replaceViolations(requests: readonly ServedRequest[]): Violation[] {
	return requests.flatMap((request, index) => {
		const system = wireMessage(request.body.messages[0]);
		const count = system.text.split(REPLACED).length - 1;
		if (system.role === "system" && count === 1 && system.text.includes(`${TARGET} ${REPLACED}`)) return [];
		return [{ oracle: "replace", at: `request ${index + 1}`, detail: `the ${system.role} message carries the rewrite ${count} times` }];
	});
}

beforeAll(async () => {
	[clean, history, dropped, drift] = await Promise.all([
		traced([]),
		traced([TAMPER_HISTORY]),
		traced([TAMPER_DROP]),
		traced([TAMPER_SYSTEM]),
	]);
}, RUN_TIMEOUT_MS * 2);

afterAll(() => {
	for (const cwd of workspaces) rmSync(cwd, { recursive: true, force: true });
});

describe("real omp with append-system-model and system-prompt-replace over a scripted provider", () => {
	test("both prompts settle with only scripted model calls, no extension error and a clean exit", () => {
		const trace = finished(clean);
		expect({ completed: trace.completed, exitCode: trace.exitCode, stderr: trace.stderr }).toEqual({
			completed: 2,
			exitCode: 0,
			stderr: "",
		});
		expect(trace.frames.filter((frame) => frame.type === "prompt_result").map((frame) => frame.status)).toEqual(["completed", "completed"]);
		expect(trace.frames.filter((frame) => frame.type === "extension_error")).toEqual([]);
		expect(trace.main.map((request) => request.scripted)).toEqual(SCRIPT.map(() => true));
	});

	test("every model request is a byte-identical extension of the one before", () => {
		expect(prefixViolations(finished(clean).main)).toEqual([]);
	});

	test("the fragment reaches the model once per change as a hidden block outside the system prompt, superseded after an edit", () => {
		expect(deliveryViolations(finished(clean).main)).toEqual([]);
	});

	test("the project replace rule rewrites the system prompt identically on every request", () => {
		expect(replaceViolations(finished(clean).main)).toEqual([]);
	});
});

describe("tampered runs turn the oracles red at the tampered spot", () => {
	test("a context hook that rewrites the delivered block per request breaks the prefix at that block on every later request", () => {
		const { main } = finished(history);
		const blockAt = (main[0]?.body.messages ?? []).findIndex((message) => wireMessage(message).text.includes(SOURCE_TAG));
		expect(blockAt).toBeGreaterThan(0);
		expect(prefixViolations(main)).toEqual([
			{ oracle: "prefix", at: `request 2 message ${blockAt}`, detail: `"${FIRST} (request 1)" -> "${FIRST} (request 2)"` },
			{ oracle: "prefix", at: `request 3 message ${blockAt}`, detail: `"${FIRST} (request 2)" -> "${FIRST} (request 3)"` },
		]);
	});

	test("a context hook that drops the hidden block fails delivery on every request while the prefix stays intact", () => {
		const { main } = finished(dropped);
		expect(deliveryViolations(main)).toEqual([
			{ oracle: "delivery", at: "request 1", detail: "carries 0 blocks, expected 1" },
			{ oracle: "delivery", at: "request 2", detail: "carries 0 blocks, expected 1" },
			{ oracle: "delivery", at: "request 3", detail: "carries 0 blocks, expected 2" },
		]);
		expect(prefixViolations(main)).toEqual([]);
	});

	test("a system prompt that drifts per prompt breaks the prefix at the system message of the next prompt", () => {
		const { main } = finished(drift);
		expect(prefixViolations(main)).toEqual([
			{ oracle: "prefix", at: "request 3 message 0", detail: '"TRACE-DRIFT prompt 1" -> "TRACE-DRIFT prompt 2"' },
		]);
		expect(replaceViolations(main)).toEqual([]);
	});
});
