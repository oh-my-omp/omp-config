import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { buildSystemPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";

const TEMPLATE = readFileSync(new URL("../agent/SYSTEM_TEMPLATE.md", import.meta.url), "utf8");
const IRC = "B asks A via `write agent://<id>` only if blocked.";

async function delegationSection(toolNames: readonly string[]): Promise<string | undefined> {
	const { systemPrompt } = await buildSystemPrompt({
		systemPromptTemplate: TEMPLATE,
		toolNames: [...toolNames],
		eagerTasks: true,
		taskIrcEnabled: true,
		cwd: tmpdir(),
		contextFiles: [],
		noContextFiles: true,
		skills: [],
		rules: [],
		alwaysApplyRules: [],
	});
	const text = systemPrompt[0] ?? "";
	const start = text.indexOf("# Delegation\n");
	if (start < 0) return undefined;
	return text.slice(start, text.indexOf("⁂ Workflow", start));
}

describe("SYSTEM_TEMPLATE.md # Delegation by the session's delegation tool", () => {
	test("a swarm main session holding subagent_swarm without task keeps the delegation policy", async () => {
		const section = await delegationSection(["read", "subagent_swarm", "swarm_message"]);
		expect(section).toBeDefined();
		expect(section).toContain("SHOULD fan substantial work to `subagent_swarm`");
		expect(section).toContain("Fan genuine slices through `subagent_swarm`");
		expect(section).not.toContain("tasks[]");
		expect(section).not.toContain("`task`");
		expect(section).not.toContain(IRC);
	});

	test("a session holding task keeps the policy and the peer messaging line", async () => {
		const section = await delegationSection(["read", "task"]);
		expect(section).toContain("SHOULD fan substantial work to `task`");
		expect(section).not.toContain("subagent_swarm");
		expect(section).toContain(IRC);
	});

	test("a session that can delegate through neither tool gets no delegation section", async () => {
		expect(await delegationSection(["read", "edit", "bash"])).toBeUndefined();
	});
});
