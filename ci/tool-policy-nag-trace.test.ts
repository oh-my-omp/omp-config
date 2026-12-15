import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	modelsYaml,
	type OmpRun,
	runOmpRpc,
	SCRIPTED_PROVIDER,
	type ServedRequest,
	startScriptedProvider,
	wireMessage,
} from "../agent/extensions/_shared/omomp-shared/omp-trace.ts";

const OMP = join(import.meta.dir, "..", "node_modules", ".bin", "omp");
const TOOL_POLICY_NAG = join(import.meta.dir, "..", "agent", "extensions", "tool-policy-nag", "index.ts");
const MAIN = "main";
const AUX = "aux";
const AUX_MODEL = `${SCRIPTED_PROVIDER}/${AUX}`;
const NAG = "TRACE-FORM-NAG";
const FILE = "trace-intercepted.txt";
const FILE_BODY = "TRACE-FILE-BODY";
const INTERCEPTED = `cat ${FILE}`;
const LISTING = "ls -la trace-listing-dir";
const BLOCK_MESSAGE = "Use the `read` tool instead of cat";
const JUDGE_MARKER = "judge it only";
const RUN_TIMEOUT_MS = 60_000;

const workspaces: string[] = [];

afterAll(() => {
	for (const cwd of workspaces) rmSync(cwd, { recursive: true, force: true });
});

async function runScenario(
	detector: "heuristic" | "jev",
): Promise<{ readonly run: OmpRun; readonly main: readonly ServedRequest[]; readonly judged: readonly string[] }> {
	const cwd = mkdtempSync("/tmp/omp-tool-policy-nag-trace-");
	workspaces.push(cwd);
	mkdirSync(join(cwd, ".omp"), { recursive: true });
	mkdirSync(join(cwd, "trace-listing-dir"));
	writeFileSync(join(cwd, FILE), `${FILE_BODY}\n`);
	writeFileSync(
		join(cwd, ".omp", "plugin-overrides.json"),
		JSON.stringify({
			settings: {
				"omp-config": {
					"tool-policy-nag.detector": detector,
					"tool-policy-nag.form.prompt": NAG,
					"tool-policy-nag.form.afterHits": 0,
					"tool-policy-nag.form.maxNags": 3,
					"tool-policy-nag.risk.enabled": false,
					"tool-policy-nag.pty.enabled": false,
				},
			},
		}),
	);

	const provider = startScriptedProvider({
		kind: "dynamic",
		reply(request) {
			if (request.model !== MAIN) return { text: "ok" };
			if (transcript(request).includes(JUDGE_MARKER)) return { text: "shell" };
			const results = request.messages.filter((message) => wireMessage(message)?.role === "tool").length;
			if (results === 0) return { calls: [{ name: "bash", arguments: { command: INTERCEPTED } }] };
			if (results === 1) return { calls: [{ name: "bash", arguments: { command: LISTING } }] };
			return { text: "done" };
		},
	});
	try {
		const run = await runOmpRpc({
			omp: OMP,
			modelsYaml: modelsYaml(provider.baseUrl, [{ id: MAIN }, { id: AUX }]),
			model: `${SCRIPTED_PROVIDER}/${MAIN}`,
			extensions: [TOOL_POLICY_NAG],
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
					judge: AUX_MODEL,
				},
				bashInterceptor: { enabled: true },
				compaction: { dropUseless: false },
			},
			steps: [{ prompt: "start tool-policy-nag interceptor test" }],
			timeoutMs: RUN_TIMEOUT_MS,
		});
		const main = provider.requests.filter((request) => request.model === MAIN);
		return {
			run,
			main: main.filter((request) => !transcript(request).includes(JUDGE_MARKER)),
			judged: main.map(transcript).filter((text) => text.includes(JUDGE_MARKER)),
		};
	} finally {
		await provider.stop();
	}
}

function transcript(request: Pick<ServedRequest, "messages"> | undefined): string {
	return (request?.messages ?? [])
		.flatMap((message) => {
			const wire = wireMessage(message);
			return wire === undefined ? [] : [`${wire.role}: ${wire.text}`];
		})
		.join("\n");
}

function expectCleanRun(run: OmpRun): void {
	expect({ outcome: run.outcome, exit: run.exit, strayLines: run.strayLines }).toEqual({
		outcome: { kind: "settled" },
		exit: { kind: "exited", code: 0 },
		strayLines: [],
	});
	expect(run.frames.filter((frame) => frame.type === "extension_error")).toEqual([]);
}

describe("real omp with tool-policy-nag and the bash interceptor both on", () => {
	test(
		"heuristic: the interceptor keeps refusing its commands, and a bash call it lets through still reaches the form lane",
		async () => {
			const { run, main } = await runScenario("heuristic");
			expectCleanRun(run);
			expect(main).toHaveLength(3);

			const afterIntercepted = transcript(main[1]);
			expect(afterIntercepted).toContain(BLOCK_MESSAGE);
			expect(afterIntercepted).not.toContain(FILE_BODY);
			expect(afterIntercepted).not.toContain(NAG);

			expect(transcript(main[2])).toContain(NAG);
		},
		RUN_TIMEOUT_MS * 2,
	);

	test(
		"jev: the intent lane judges a bash call the interceptor lets through and skips the one it refuses",
		async () => {
			const { run, main, judged } = await runScenario("jev");
			expectCleanRun(run);
			expect(main).toHaveLength(3);
			expect(transcript(main[1])).toContain(BLOCK_MESSAGE);
			expect(judged.filter((text) => text.includes(LISTING))).toHaveLength(1);
			expect(judged.filter((text) => text.includes(INTERCEPTED))).toEqual([]);
		},
		RUN_TIMEOUT_MS * 2,
	);
});
