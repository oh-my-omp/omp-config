import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prompt } from "@oh-my-pi/pi-utils";
import { isolateToolTopicsState, loadToolTopics } from "./tool-topics-host.ts";

const HOST_TASK_TEMPLATE = readFileSync(
	join(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/prompts/tools/task.md"),
	"utf8",
);

isolateToolTopicsState();

interface Session {
	readonly active: readonly string[];
	readonly steps: boolean;
}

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
			agents: [
				{ name: "task", description: "General-purpose subagent with full capabilities for delegated multi-step tasks" },
				{ name: "task:mid", description: "Worker for one slice." },
			],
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

async function renderedPrompt(session: Session): Promise<string> {
	const host = loadToolTopics({ activeTools: session.active });
	const rewritten = await host.beforeAgentStart([systemPrompt(session)]);
	const [block] = rewritten ?? [];
	if (block === undefined) throw new Error("tool-topics returned no rewritten prompt block");
	return block;
}

function taskDescription(rendered: string): string {
	const end = rendered.indexOf("type task = ");
	const start = rendered.lastIndexOf("type ", end - 1);
	return rendered.slice(Math.max(start, 0), end);
}

describe("SURFACE-task.md rendered against the session's active tools", () => {
	test("a session without fork_task gets no fork_task guidance", async () => {
		const task = taskDescription(await renderedPrompt({ active: ["read", "task", "eval"], steps: false }));
		expect(task).toContain("Spawn `tasks[]` concurrently");
		expect(task).not.toContain("fork_task");
		expect(task).not.toContain("help://fork_task/limits");
	});

	test("a session with fork_task keeps its guidance", async () => {
		const task = taskDescription(await renderedPrompt({ active: ["read", "task", "eval", "fork_task"], steps: false }));
		expect(task).toContain("use `fork_task` (`help://fork_task/limits`)");
	});

	test("the eval `tools` input appears only with eval and excludes built-in tool names", async () => {
		const withEval = taskDescription(await renderedPrompt({ active: ["read", "task", "eval"], steps: false }));
		expect(withEval).toContain(
			"`tools`: only names of functions you registered in an `eval` cell with `@tool` (Python) or `tool(fn, {…})` (JS)",
		);
		expect(withEval).toContain("NEVER list built-in tools (`read`, `grep`, `glob`, `bash`, `ast_grep`, …)");
		const withoutEval = taskDescription(await renderedPrompt({ active: ["read", "task"], steps: false }));
		expect(withoutEval).not.toContain("`tools`:");
		expect(withoutEval).not.toContain("help://eval/tools");
	});

	test("only the native `task` or `steps` input is described, following task.steps", async () => {
		const taskMode = taskDescription(await renderedPrompt({ active: ["read", "task", "eval"], steps: false }));
		expect(taskMode).toContain("- `task`: self-contained");
		expect(taskMode).not.toContain("`steps`");
		expect(taskMode).not.toContain("task.steps");
		const stepsMode = taskDescription(await renderedPrompt({ active: ["read", "task", "eval"], steps: true }));
		expect(stepsMode).toContain("- `steps`: ordered stages for one agent");
		expect(stepsMode).not.toContain("- `task`: self-contained");
		expect(stepsMode).not.toContain("task.steps");
	});

	test("native Available Agents is still forwarded and other surfaces still replace their descriptions", async () => {
		const rendered = await renderedPrompt({ active: ["read", "task", "eval", "fork_task"], steps: false });
		expect(taskDescription(rendered)).toContain(
			"// # Available Agents\n// - `task`: General-purpose subagent with full capabilities for delegated multi-step tasks\n// - `task:mid`: Worker for one slice.",
		);
		expect(rendered).toContain("// `read` is an almost universal reading tool");
		expect(rendered).not.toContain("// Session tool read.");
	});

	test("Inputs asks for a typed outputSchema and still forwards the native schemaMode bullet", async () => {
		const task = taskDescription(await renderedPrompt({ active: ["read", "task"], steps: false }));
		const inputs = task.slice(task.indexOf("// # Inputs"), task.indexOf("// # Format"));
		const outputSchema = inputs.indexOf("// `outputSchema`: ");
		const schemaMode = inputs.indexOf("// - `schemaMode`: default permissive warns after retries; strict fails.");
		expect(outputSchema).toBeGreaterThan(0);
		expect(schemaMode).toBeGreaterThan(outputSchema);
		expect(inputs).toContain('pass `schemaMode: "strict"` with it');
		expect(inputs).toContain('{"properties":{"verdict":{"enum":["pass","fail"]},"claims":{"elements":');
	});

	test("the bundled `task` agent listed under Available Agents does not collide with the `task` input", async () => {
		const task = taskDescription(await renderedPrompt({ active: ["read", "task", "eval"], steps: false }));
		expect(task).toContain("// # Delegation");
		expect(task.split("// - `task`: self-contained").length).toBe(2);
		expect(task).toContain("// - `task`: General-purpose subagent with full capabilities for delegated multi-step tasks");
	});
});
