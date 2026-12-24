import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	modelsYaml,
	type OmpRun,
	prefixViolations,
	runOmpRpc,
	SCRIPTED_PROVIDER,
	type ScriptedTurn,
	type ServedRequest,
	startScriptedProvider,
	wireMessage,
} from "../agent/extensions/_shared/omomp-shared/omp-trace.ts";

type Oracle = "delivery" | "replace";

type Violation = { readonly oracle: Oracle; readonly at: string; readonly detail: string };

type Trace = { readonly run: OmpRun; readonly main: readonly ServedRequest[] };

const OMP = join(import.meta.dir, "..", "node_modules", ".bin", "omp");
const APPEND = join(import.meta.dir, "..", "agent", "extensions", "append-system-model", "index.ts");
const REPLACE = join(import.meta.dir, "..", "agent", "extensions-last", "system-prompt-replace", "index.ts");
const TAMPER_HISTORY = join(import.meta.dir, "fixtures", "trace-tamper-history.ts");
const TAMPER_DROP = join(import.meta.dir, "fixtures", "trace-tamper-drop.ts");
const TAMPER_SYSTEM = join(import.meta.dir, "fixtures", "trace-tamper-system.ts");
const MAIN = "main";
const AUX = "aux";
const AUX_MODEL = `${SCRIPTED_PROVIDER}/${AUX}`;
const SOURCE_TAG = '<system-reminder source="omp-config/append-system-model">';
const SUPERSEDE = "This reminder supersedes every earlier reminder from omp-config/append-system-model; only this one applies.";
const FIRST = "TRACE-FRAGMENT-FIRST";
const SECOND = "TRACE-FRAGMENT-SECOND";
const TARGET = "You are omp's trusted coding assistant.";
const REPLACED = "TRACE-REPLACED-SYSTEM-LINE";
const RUN_TIMEOUT_MS = 30_000;
const SCRIPT: readonly ScriptedTurn[] = [
	{ calls: [{ name: "read", arguments: { path: "notes.txt" } }] },
	{ text: "done one" },
	{ text: "done two" },
];
const EXPECTED_BLOCKS: readonly number[] = [1, 1, 2];

const workspaces: string[] = [];
let clean: Trace | undefined;
let history: Trace | undefined;
let dropped: Trace | undefined;
let drift: Trace | undefined;

function fragmentText(body: string): string {
	return `---\ntarget: main\n---\n${body}\n`;
}

async function traced(extensions: readonly string[], afterReplace: readonly string[] = []): Promise<Trace> {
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
	const provider = startScriptedProvider({ kind: "by-model", turns: { [MAIN]: SCRIPT } });
	try {
		const run = await runOmpRpc({
			omp: OMP,
			modelsYaml: modelsYaml(provider.baseUrl, [{ id: MAIN }, { id: AUX }]),
			model: `${SCRIPTED_PROVIDER}/${MAIN}`,
			extensions: [APPEND, ...extensions, REPLACE, ...afterReplace],
			cwd,
			config: {
				modelRoles: {
					default: AUX_MODEL,
					smol: AUX_MODEL,
					slow: AUX_MODEL,
					plan: AUX_MODEL,
					commit: AUX_MODEL,
					title: AUX_MODEL,
					task: AUX_MODEL,
				},
				async: { enabled: false },
			},
			steps: [
				{ prompt: "first prompt" },
				{ prompt: "second prompt", before: () => writeFileSync(join(cwd, "APPEND-SYSTEM-trace.md"), fragmentText(SECOND)) },
			],
			timeoutMs: RUN_TIMEOUT_MS,
		});
		return { run, main: provider.requests.filter((request) => request.model === MAIN) };
	} finally {
		await provider.stop();
	}
}

function finished(trace: Trace | undefined): Trace {
	if (trace === undefined) throw new Error("the omp runs did not finish");
	return trace;
}

function blocksOf(request: ServedRequest | undefined): string[] {
	return (request?.messages ?? []).flatMap((message) => {
		const wire = wireMessage(message);
		return wire !== undefined && wire.role !== "system" && wire.text.includes(SOURCE_TAG) ? [wire.text] : [];
	});
}

function deliveryViolations(requests: readonly ServedRequest[]): Violation[] {
	const violations: Violation[] = [];
	for (const [index, request] of requests.entries()) {
		const at = `request ${index + 1}`;
		if (wireMessage(request.messages[0])?.text.includes(SOURCE_TAG) === true) {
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
		const system = wireMessage(request.messages[0]) ?? { role: "unreadable", text: "" };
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
		traced([], [TAMPER_SYSTEM]),
	]);
}, RUN_TIMEOUT_MS * 2);

afterAll(() => {
	for (const cwd of workspaces) rmSync(cwd, { recursive: true, force: true });
});

describe("real omp with append-system-model and system-prompt-replace over a scripted provider", () => {
	test("both prompts settle with only scripted model calls, no extension error, no stray stdout and a clean exit", () => {
		const { run, main } = finished(clean);
		expect({ outcome: run.outcome, exit: run.exit, stderr: run.stderr, strayLines: run.strayLines }).toEqual({
			outcome: { kind: "settled" },
			exit: { kind: "exited", code: 0 },
			stderr: "",
			strayLines: [],
		});
		expect(run.frames.filter((frame) => frame.type === "prompt_result").map((frame) => frame.status)).toEqual(["completed", "completed"]);
		expect(run.frames.filter((frame) => frame.type === "extension_error")).toEqual([]);
		expect(main.map((request) => request.reply.kind)).toEqual(SCRIPT.map(() => "scripted"));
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
		const blockAt = (main[0]?.messages ?? []).findIndex((message) => wireMessage(message)?.text.includes(SOURCE_TAG) === true);
		expect(blockAt).toBeGreaterThan(0);
		expect(prefixViolations(main)).toEqual([
			{ kind: "message-changed", request: 2, message: blockAt, before: `${FIRST} (request 1)`, after: `${FIRST} (request 2)` },
			{ kind: "message-changed", request: 3, message: blockAt, before: `${FIRST} (request 2)`, after: `${FIRST} (request 3)` },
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
			{ kind: "message-changed", request: 3, message: 0, before: "TRACE-DRIFT prompt 1", after: "TRACE-DRIFT prompt 2" },
		]);
		expect(replaceViolations(main)).toEqual([]);
	});
});
