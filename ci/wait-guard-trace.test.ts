import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	modelsYaml,
	type OmpRun,
	type ProviderScript,
	prefixViolations,
	runOmpRpc,
	SCRIPTED_PROVIDER,
	type ServedRequest,
	startScriptedProvider,
	wireMessage,
} from "../agent/extensions/_shared/omomp-shared/omp-trace.ts";

const OMP = join(import.meta.dir, "..", "node_modules", ".bin", "omp");
const WAIT_GUARD = join(import.meta.dir, "..", "agent", "extensions", "wait-guard", "index.ts");
const MAIN = "main";
const AUX = "aux";
const AUX_MODEL = `${SCRIPTED_PROVIDER}/${AUX}`;
const SOURCE_TAG = "<wait-guard>";
const RUN_TIMEOUT_MS = 60_000;

const workspaces: string[] = [];

afterAll(() => {
	for (const cwd of workspaces) rmSync(cwd, { recursive: true, force: true });
});

async function runWaitScenario(options: {
	readonly waitIdleTimeout: string;
	readonly guardSettings: Readonly<Record<string, unknown>>;
	readonly script: ProviderScript;
}): Promise<{ readonly run: OmpRun; readonly main: readonly ServedRequest[]; readonly cwd: string }> {
	const cwd = mkdtempSync("/tmp/omp-wait-guard-trace-");
	workspaces.push(cwd);
	mkdirSync(join(cwd, ".omp"), { recursive: true });
	writeFileSync(join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-config": options.guardSettings } }));

	const provider = startScriptedProvider(options.script);
	try {
		const run = await runOmpRpc({
			omp: OMP,
			modelsYaml: modelsYaml(provider.baseUrl, [{ id: MAIN }, { id: AUX }]),
			model: `${SCRIPTED_PROVIDER}/${MAIN}`,
			extensions: [WAIT_GUARD],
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
				wait: { idleTimeout: options.waitIdleTimeout },
				compaction: { dropUseless: false },
			},
			steps: [{ prompt: "start wait guard test" }],
			timeoutMs: RUN_TIMEOUT_MS,
		});
		return { run, main: provider.requests.filter((request) => request.model === MAIN), cwd };
	} finally {
		await provider.stop();
	}
}

function wireTexts(messages: readonly unknown[]): string[] {
	return messages.flatMap((message) => {
		const wire = wireMessage(message);
		return wire === undefined ? [] : [`${wire.role}: ${wire.text}`];
	});
}

describe("real omp with wait-guard over a scripted provider", () => {
	test(
		"cuts short a first wait call under wait.idleTimeout=none, injects the mandatory inspection directive, blocks lazy re-wait until inspection runs, and preserves the prompt prefix",
		async () => {
			const marker = `stop-${crypto.randomUUID()}.flag`;
			const { run, main } = await runWaitScenario({
				waitIdleTimeout: "none",
				guardSettings: {
					"wait-guard.enabled": true,
					"wait-guard.maxSeconds": 2,
					"wait-guard.instruction": "TRACE-CHECK-FAULT-NOW",
				},
				script: {
					kind: "by-model",
					turns: {
						[MAIN]: [
							{
								calls: [{ name: "bash", arguments: { command: `sh -c 'while [ ! -e ${marker} ]; do sleep 0.2; done' >/dev/null 2>&1 &` } }],
							},
							{ calls: [{ name: "wait", arguments: {} }] },
							{ calls: [{ name: "wait", arguments: {} }] },
							{ calls: [{ name: "read", arguments: { path: "proc://" } }] },
							{ calls: [{ name: "write", arguments: { path: marker, content: "stop\n" } }] },
							{ text: "inspected and stopped" },
						],
					},
				},
			});

			expect({ outcome: run.outcome, exit: run.exit, stderr: run.stderr, strayLines: run.strayLines }).toEqual({
				outcome: { kind: "settled" },
				exit: { kind: "exited", code: 0 },
				stderr: "",
				strayLines: [],
			});
			expect(run.frames.filter((frame) => frame.type === "extension_error")).toEqual([]);
			expect(main).toHaveLength(6);

			const afterInterrupt = wireTexts(main[2]?.messages ?? []).join("\n");
			expect(afterInterrupt).toContain("Wait interrupted by message.");
			expect(afterInterrupt).toContain(SOURCE_TAG);
			expect(afterInterrupt).toContain("性能过慢、网络异常");
			expect(afterInterrupt).toContain("TRACE-CHECK-FAULT-NOW");

			const afterBlockedWait = wireTexts(main[3]?.messages ?? []).join("\n");
			expect(afterBlockedWait).toContain("wait-guard: 连续 wait 已达到上限");

			expect(prefixViolations(main)).toEqual([]);
		},
		RUN_TIMEOUT_MS * 2,
	);

	test(
		"keeps counting one wait across proc:// checks and escalates the second and third trips",
		async () => {
			const marker = `stop-episode-${crypto.randomUUID()}.flag`;
			const { run, main } = await runWaitScenario({
				waitIdleTimeout: "none",
				guardSettings: {
					"wait-guard.enabled": true,
					"wait-guard.maxSeconds": 2,
					"wait-guard.instruction": "TRACE-EPISODE-CHECK",
				},
				script: {
					kind: "by-model",
					turns: {
						[MAIN]: [
							{
								calls: [{ name: "bash", arguments: { command: `sh -c 'while [ ! -e ${marker} ]; do sleep 0.2; done' >/dev/null 2>&1 &` } }],
							},
							{ calls: [{ name: "wait", arguments: {} }] },
							{ calls: [{ name: "read", arguments: { path: "proc://" } }] },
							{ calls: [{ name: "wait", arguments: {} }] },
							{ calls: [{ name: "read", arguments: { path: "proc://" } }] },
							{ calls: [{ name: "wait", arguments: {} }] },
							{ calls: [{ name: "write", arguments: { path: marker, content: "stop\n" } }] },
							{ text: "episode escalated" },
						],
					},
				},
			});

			expect({ outcome: run.outcome, exit: run.exit, stderr: run.stderr, strayLines: run.strayLines }).toEqual({
				outcome: { kind: "settled" },
				exit: { kind: "exited", code: 0 },
				stderr: "",
				strayLines: [],
			});
			expect(run.frames.filter((frame) => frame.type === "extension_error")).toEqual([]);
			expect(main).toHaveLength(8);

			const tripTexts = [2, 4, 6].map((index) => wireTexts(main[index]?.messages ?? []).join("\n"));
			expect(tripTexts[0]).toContain("第 1 次 wait 调用即达到上限");
			expect(tripTexts[0]).not.toContain("同一段等待中第");
			expect(tripTexts[1]).toMatch(/这是同一段等待中第 2 次触发 wait-guard：自这段等待的第一次 wait 起已过 [\dhms]+，其中 wait 累计 [45]s/);
			expect(tripTexts[2]).toMatch(/这是同一段等待中第 3 次触发 wait-guard：自这段等待的第一次 wait 起已过 [\dhms]+，其中 wait 累计 [67]s/);
			expect(tripTexts[2]).toContain("前 2 次触发之后的检查都没有让这段等待结束");
			expect(prefixViolations(main)).toEqual([]);
		},
		RUN_TIMEOUT_MS * 2,
	);

	test(
		"enforces maxSeconds cumulatively across consecutive 1s wait calls",
		async () => {
			const marker = `stop-streak-${crypto.randomUUID()}.flag`;
			let stage: "spawn" | "wait" | "done" = "spawn";
			let waitCalls = 0;
			const { run, main } = await runWaitScenario({
				waitIdleTimeout: "1s",
				guardSettings: {
					"wait-guard.enabled": true,
					"wait-guard.maxSeconds": 4,
					"wait-guard.instruction": "TRACE-STREAK-CHECK",
				},
				script: {
					kind: "dynamic",
					reply(request) {
						if (request.model !== MAIN) return { text: "ok" };
						const transcript = wireTexts(request.messages).join("\n");
						if (stage === "spawn") {
							stage = "wait";
							return {
								calls: [{ name: "bash", arguments: { command: `sh -c 'while [ ! -e ${marker} ]; do sleep 0.2; done' >/dev/null 2>&1 &` } }],
							};
						}
						if (stage === "wait") {
							if (transcript.includes(SOURCE_TAG) || waitCalls >= 8) {
								stage = "done";
								return { calls: [{ name: "write", arguments: { path: marker, content: "stop\n" } }] };
							}
							waitCalls += 1;
							return { calls: [{ name: "wait", arguments: {} }] };
						}
						return { text: "streak inspected" };
					},
				},
			});

			expect({ outcome: run.outcome, exit: run.exit, stderr: run.stderr, strayLines: run.strayLines }).toEqual({
				outcome: { kind: "settled" },
				exit: { kind: "exited", code: 0 },
				stderr: "",
				strayLines: [],
			});
			expect(run.frames.filter((frame) => frame.type === "extension_error")).toEqual([]);
			expect(waitCalls).toBeGreaterThanOrEqual(2);
			expect(wireTexts(main[2]?.messages ?? []).join("\n")).not.toContain(SOURCE_TAG);
			const last = wireTexts(main.at(-1)?.messages ?? []).join("\n");
			expect(last).toContain(SOURCE_TAG);
			expect(last).toContain("TRACE-STREAK-CHECK");
			expect(prefixViolations(main)).toEqual([]);
		},
		RUN_TIMEOUT_MS * 2,
	);
});
