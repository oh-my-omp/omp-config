import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import toolPolicyNag from "../agent/extensions/tool-policy-nag/index.ts";

const STATE_ENTRY_TYPE = "mouriya.omp.tool-policy-nag.state";
const PROMPT = "form lane nag";

type Handler = (event: unknown, ctx: unknown) => unknown;

const temps: string[] = [];

afterAll(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function loadNag() {
	const cwd = mkdtempSync(join(tmpdir(), "omp-form-quota-"));
	temps.push(cwd);
	mkdirSync(join(cwd, ".omp"), { recursive: true });
	writeFileSync(
		join(cwd, ".omp/plugin-overrides.json"),
		JSON.stringify({
			settings: {
				"omp-config": {
					"tool-policy-nag.detector": "heuristic",
					"tool-policy-nag.form.prompt": PROMPT,
					"tool-policy-nag.form.afterHits": 3,
					"tool-policy-nag.form.maxNags": 3,
					"tool-policy-nag.risk.enabled": false,
					"tool-policy-nag.pty.enabled": false,
				},
			},
		}),
	);
	const handlers = new Map<string, Handler[]>();
	const states: unknown[] = [];
	const notices: string[] = [];
	const pi = {
		on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
		appendEntry: (type: string, data: unknown) => {
			if (type === STATE_ENTRY_TYPE) states.push(data);
		},
		getActiveTools: () => ["bash", "read"],
		sendUserMessage: () => {},
		logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
	};
	toolPolicyNag(pi as unknown as Parameters<typeof toolPolicyNag>[0]);
	const ctx = {
		cwd,
		agent: { kind: "main" },
		hasUI: true,
		isIdle: () => false,
		sessionManager: { getBranch: () => [], getSessionFile: () => undefined },
		ui: { notify: (text: string) => notices.push(text) },
	};
	const emit = async (name: string, event: unknown): Promise<unknown[]> => {
		const results: unknown[] = [];
		for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
		return results;
	};
	let calls = 0;
	const turn = async (commands: readonly string[]): Promise<string[]> => {
		await emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() });
		const results = await Promise.all(
			commands.map((command) => {
				calls += 1;
				return emit("tool_result", {
					type: "tool_result",
					toolName: "bash",
					toolCallId: `call-${calls}`,
					input: { command },
					content: [{ type: "text", text: "ok" }],
					details: undefined,
					isError: false,
				});
			}),
		);
		return results.flat().flatMap((result) => {
			if (typeof result !== "object" || result === null || !("additionalContext" in result)) return [];
			return typeof result.additionalContext === "string" ? [result.additionalContext] : [];
		});
	};
	const compact = () => emit("session_compact", { type: "session_compact" });
	return { states, notices, turn, compact };
}

describe("form lane quota across parallel tool results", () => {
	test("parallel violating calls of one turn spend one nag and send one reminder, while every hit is counted", async () => {
		const nag = loadNag();
		expect(await nag.turn(["cat a.txt", "cat b.txt"])).toEqual([]);
		expect(nag.states.at(-1)).toEqual({ hits: 2, nagsSent: 0 });

		const reminders = await nag.turn(["cat c.txt", "cat d.txt", "cat e.txt", "cat f.txt"]);
		expect(reminders).toEqual([PROMPT]);
		expect(nag.states.at(-1)).toEqual({ hits: 6, nagsSent: 1 });
		expect(nag.notices).toHaveLength(1);
		expect(nag.notices[0]).toContain("1/3");
	});

	test("later turns still spend one nag each until maxNags, and compaction resets the counts", async () => {
		const nag = loadNag();
		await nag.turn(["cat a.txt", "cat b.txt"]);
		await nag.turn(["cat c.txt", "cat d.txt", "cat e.txt", "cat f.txt"]);
		expect(await nag.turn(["cat g.txt"])).toEqual([PROMPT]);
		expect(nag.states.at(-1)).toEqual({ hits: 7, nagsSent: 2 });
		expect(await nag.turn(["cat h.txt", "cat i.txt"])).toEqual([PROMPT]);
		expect(nag.states.at(-1)).toEqual({ hits: 8, nagsSent: 3 });
		expect(nag.notices).toHaveLength(3);
		expect(nag.notices[2]).toContain("3/3");
		expect(await nag.turn(["cat j.txt"])).toEqual([]);
		expect(nag.notices).toHaveLength(3);
		await nag.compact();
		expect(nag.states.at(-1)).toEqual({ hits: 0, nagsSent: 0 });
	});
});
