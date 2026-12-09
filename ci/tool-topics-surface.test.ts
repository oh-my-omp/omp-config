import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { prompt } from "@oh-my-pi/pi-utils";
import { clearToolTopics } from "../agent/extensions/_shared/omomp-shared/internal-url.ts";
import toolTopics from "../agent/extensions/tool-topics/index.ts";

const HOST_TASK_TEMPLATE = readFileSync(
	join(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/prompts/tools/task.md"),
	"utf8",
);

afterEach(() => {
	clearToolTopics();
	InternalUrlRouter.resetForTests();
});

interface Session {
	readonly active: readonly string[];
	readonly steps: boolean;
}

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

function hostTaskDescription(steps: boolean): string {
	return prompt.render(
		HOST_TASK_TEMPLATE,
		{
			asyncEnabled: true,
			batchEnabled: true,
			structured: true,
			asyncGuidance: "Results auto-deliver; NEVER poll.",
			defaultAgent: "task",
			steps,
			ircEnabled: true,
			evalToolsEnabled: true,
			isolationEnabled: true,
			applyIsolatedChanges: true,
			agents: [{ name: "task:mid", description: "Worker for one slice." }],
		},
		{ lenient: true },
	);
}

function systemPrompt(session: Session): string {
	const lines = ["namespace functions {"];
	for (const tool of session.active) {
		const description = tool === "task" ? hostTaskDescription(session.steps) : `Session tool ${tool}.`;
		lines.push(...description.split("\n").map((line) => (line === "" ? "//" : `// ${line}`)), `type ${tool} = (_: {}) => any;`);
	}
	lines.push("} // namespace functions");
	return lines.join("\n");
}

function renderedPrompt(session: Session): string {
	const handlers = new Map<string, Handler>();
	// SAFETY: the extension only calls on, logger, getAllTools and getActiveTools in this path
	const pi = {
		on(name: string, fn: Handler) {
			handlers.set(name, fn);
		},
		logger: { warn() {}, info() {}, debug() {}, error() {} },
		getAllTools: () => session.active.map((name) => ({ name, sourceInfo: { path: "<builtin>" } })),
		getActiveTools: () => [...session.active],
	} as unknown as ExtensionAPI;
	toolTopics(pi);
	const handler = handlers.get("before_agent_start");
	if (handler === undefined) throw new Error("before_agent_start handler not registered");
	// SAFETY: rewritePrompt reads only ctx.agent.kind
	const ctx = { agent: { kind: "main" } } as unknown as ExtensionContext;
	const result = handler({ reason: "user", systemPrompt: [systemPrompt(session)] }, ctx);
	if (typeof result !== "object" || result === null || !("systemPrompt" in result) || !Array.isArray(result.systemPrompt)) {
		throw new Error("tool-topics returned no systemPrompt");
	}
	const [block] = result.systemPrompt;
	if (typeof block !== "string") throw new Error("rewritten prompt has no block");
	return block;
}

function taskDescription(rendered: string): string {
	const end = rendered.indexOf("type task = ");
	const start = rendered.lastIndexOf("type ", end - 1);
	return rendered.slice(Math.max(start, 0), end);
}

describe("SURFACE-task.md rendered against the session's active tools", () => {
	test("a session without fork_task gets no fork_task guidance", () => {
		const task = taskDescription(renderedPrompt({ active: ["read", "task", "eval"], steps: false }));
		expect(task).toContain("Spawn `tasks[]` concurrently");
		expect(task).not.toContain("fork_task");
		expect(task).not.toContain("help://fork_task/limits");
	});

	test("a session with fork_task keeps its guidance", () => {
		const task = taskDescription(renderedPrompt({ active: ["read", "task", "eval", "fork_task"], steps: false }));
		expect(task).toContain("use `fork_task` (`help://fork_task/limits`)");
	});

	test("the eval `tools` input appears only with eval and excludes built-in tool names", () => {
		const withEval = taskDescription(renderedPrompt({ active: ["read", "task", "eval"], steps: false }));
		expect(withEval).toContain(
			"`tools`: only names of functions you registered in an `eval` cell with `@tool` (Python) or `tool(fn, {…})` (JS)",
		);
		expect(withEval).toContain("NEVER list built-in tools (`read`, `grep`, `glob`, `bash`, `ast_grep`, …)");
		const withoutEval = taskDescription(renderedPrompt({ active: ["read", "task"], steps: false }));
		expect(withoutEval).not.toContain("`tools`:");
		expect(withoutEval).not.toContain("help://eval/tools");
	});

	test("only the native `task` or `steps` input is described, following task.steps", () => {
		const taskMode = taskDescription(renderedPrompt({ active: ["read", "task", "eval"], steps: false }));
		expect(taskMode).toContain("- `task`: self-contained");
		expect(taskMode).not.toContain("`steps`");
		expect(taskMode).not.toContain("task.steps");
		const stepsMode = taskDescription(renderedPrompt({ active: ["read", "task", "eval"], steps: true }));
		expect(stepsMode).toContain("- `steps`: ordered stages for one agent");
		expect(stepsMode).not.toContain("- `task`: self-contained");
		expect(stepsMode).not.toContain("task.steps");
	});

	test("native Available Agents is still forwarded and other surfaces still replace their descriptions", () => {
		const rendered = renderedPrompt({ active: ["read", "task", "eval", "fork_task"], steps: false });
		expect(taskDescription(rendered)).toContain("// # Available Agents\n// - `task:mid`: Worker for one slice.");
		expect(rendered).toContain("// `read` is an almost universal reading tool");
		expect(rendered).not.toContain("// Session tool read.");
	});
});
