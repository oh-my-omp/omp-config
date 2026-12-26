import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySnapshot, LOCAL_CONFIG_FIELDS, SEED_CONFIG_FIELDS } from "../agent/extensions/omp-config-autoupdate/omp-config-update.ts";

describe("omp-config-update migrations", () => {
	test("migrates tools.xdevDocs to tools.commandDocs and cleans up thinking-translator.json and deprecated extension dirs", async () => {
		const root = mkdtempSync(join(tmpdir(), "omp-config-mig-"));
		const source = join(root, "source");
		const agentDir = join(root, "agent");
		try {
			mkdirSync(join(source, "agent"), { recursive: true });
			writeFileSync(join(source, "agent", "config.yml"), "tools:\n  commandDocs: inline\n");

			mkdirSync(join(agentDir, "extensions", "task-tool-trim"), { recursive: true });
			mkdirSync(join(agentDir, "extensions", "fork-task"), { recursive: true });
			writeFileSync(join(agentDir, "config.yml"), "tools:\n  xdevDocs: catalog\n");
			writeFileSync(join(agentDir, "thinking-translator.json"), '{"enabled":true}\n');
			writeFileSync(join(agentDir, "extensions", "task-tool-trim", "index.ts"), "export default () => {};\n");

			const report = await applySnapshot({ source, agentDir, previousCommit: undefined, check: false, plugins: false });
			expect(report.errors).toEqual([]);
			expect(report.notes.some((note) => note.includes("migrated tools.xdevDocs to tools.commandDocs"))).toBe(true);

			const updatedConfig = Bun.YAML.parse(readFileSync(join(agentDir, "config.yml"), "utf8")) as {
				tools?: Record<string, unknown>;
			};
			expect(updatedConfig.tools?.xdevDocs).toBeUndefined();
			expect(updatedConfig.tools?.commandDocs).toBeDefined();

			expect(existsSync(join(agentDir, "thinking-translator.json"))).toBe(false);
			expect(existsSync(join(agentDir, "extensions", "task-tool-trim"))).toBe(false);
			expect(existsSync(join(agentDir, "extensions", "fork-task"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("migrates legacy roster task.agentModelOverrides into modelRoles idempotently while preserving existing roles and custom overrides", async () => {
		const root = mkdtempSync(join(tmpdir(), "omp-config-roster-mig-"));
		const source = join(root, "source");
		const agentDir = join(root, "agent");
		try {
			mkdirSync(join(source, "agent"), { recursive: true });
			writeFileSync(
				join(source, "agent", "config.yml"),
				[
					"modelTags:",
					"  task-high:",
					"    name: Task high tier",
					"  task-mid:",
					"    name: Task mid tier",
					"  task-low:",
					"    name: Task low tier",
					"  task-free:",
					"    name: Task free tier",
					"  discuss-divergent:",
					"    name: Discuss divergent",
					"  discuss-steady:",
					"    name: Discuss steady",
					"  mentor-default:",
					"    name: Mentor default",
					"  reviewer:",
					"    name: Reviewer",
					"task:",
					"  eager: preferred",
					"",
				].join("\n"),
			);

			mkdirSync(agentDir, { recursive: true });
			writeFileSync(
				join(agentDir, "config.yml"),
				[
					"modelRoles:",
					"  default: anthropic/claude-opus-5-6",
					"  task-mid: existing/mid-model",
					"  reviewer: anthropic/claude-sonnet-5-6:high",
					"task:",
					"  agentModelOverrides:",
					"    task:high: anthropic/claude-opus-5-6:low",
					"    task:mid: commandcode/deepseek/deepseek-v4.1-flash:xhigh",
					"    task:low: openrouter/meta/muse-ember-1.1:free:max,anthropic/claude-haiku-5-5:high",
					"    task:readonly: openrouter/meta/muse-ember-1.1:free:max,anthropic/claude-haiku-5-5:high",
					"    task:free: commandcode/deepseek/deepseek-v4.1-flash:low",
					"    discuss:divergent: anthropic/claude-opus-5-6:medium",
					"    discuss:steady: anthropic/claude-sonnet-5-6:high",
					"    mentor:default: anthropic/claude-opus-5-6:medium",
					"    reviewer: anthropic/claude-sonnet-5-6:high",
					"    custom:agent: custom/model:high",
					"",
				].join("\n"),
			);

			const first = await applySnapshot({ source, agentDir, previousCommit: undefined, check: false, plugins: false });
			expect(first.errors).toEqual([]);
			expect(first.notes.some((note) => note.includes("migrated task.agentModelOverrides.task:low to modelRoles.task-low"))).toBe(true);
			expect(first.notes.some((note) => note.includes("removed redundant task.agentModelOverrides.task:readonly"))).toBe(true);

			const migrated = Bun.YAML.parse(readFileSync(join(agentDir, "config.yml"), "utf8")) as {
				modelRoles?: Record<string, unknown>;
				modelTags?: Record<string, unknown>;
				task?: { agentModelOverrides?: Record<string, unknown> };
			};
			expect(migrated.modelRoles).toEqual({
				default: "anthropic/claude-opus-5-6",
				"task-high": "anthropic/claude-opus-5-6:low",
				"task-mid": "existing/mid-model",
				"task-low": "openrouter/meta/muse-ember-1.1:free:max,anthropic/claude-haiku-5-5:high",
				"task-free": "commandcode/deepseek/deepseek-v4.1-flash:low",
				"discuss-divergent": "anthropic/claude-opus-5-6:medium",
				"discuss-steady": "anthropic/claude-sonnet-5-6:high",
				"mentor-default": "anthropic/claude-opus-5-6:medium",
				reviewer: "anthropic/claude-sonnet-5-6:high",
			});
			expect(migrated.task?.agentModelOverrides).toEqual({
				"task:mid": "commandcode/deepseek/deepseek-v4.1-flash:xhigh",
				"custom:agent": "custom/model:high",
			});
			expect(Object.keys(migrated.modelTags ?? {})).toContain("task-low");

			const second = await applySnapshot({ source, agentDir, previousCommit: undefined, check: false, plugins: false });
			expect(second.errors).toEqual([]);
			expect(second.written).toEqual([]);
			expect(second.notes.filter((note) => note.includes("agentModelOverrides"))).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("drops empty agentModelOverrides after full roster migration and keeps distinct task:readonly overrides", async () => {
		const root = mkdtempSync(join(tmpdir(), "omp-config-roster-empty-"));
		const source = join(root, "source");
		const agentDir = join(root, "agent");
		const distinctDir = join(root, "distinct");
		try {
			mkdirSync(join(source, "agent"), { recursive: true });
			writeFileSync(join(source, "agent", "config.yml"), "task:\n  eager: preferred\n");

			mkdirSync(agentDir, { recursive: true });
			writeFileSync(join(agentDir, "config.yml"), "task:\n  agentModelOverrides:\n    task:low: pool/low\n    task:readonly: pool/low\n");
			const report = await applySnapshot({ source, agentDir, previousCommit: undefined, check: false, plugins: false });
			expect(report.errors).toEqual([]);
			const clean = Bun.YAML.parse(readFileSync(join(agentDir, "config.yml"), "utf8")) as {
				modelRoles?: Record<string, unknown>;
				task?: { agentModelOverrides?: Record<string, unknown> };
			};
			expect(clean.modelRoles).toEqual({ "task-low": "pool/low" });
			expect(clean.task?.agentModelOverrides).toBeUndefined();

			mkdirSync(distinctDir, { recursive: true });
			writeFileSync(
				join(distinctDir, "config.yml"),
				"task:\n  agentModelOverrides:\n    task:low: pool/low\n    task:readonly: pool/readonly-only\n",
			);
			const distinctReport = await applySnapshot({
				source,
				agentDir: distinctDir,
				previousCommit: undefined,
				check: false,
				plugins: false,
			});
			expect(distinctReport.errors).toEqual([]);
			const distinct = Bun.YAML.parse(readFileSync(join(distinctDir, "config.yml"), "utf8")) as {
				modelRoles?: Record<string, unknown>;
				task?: { agentModelOverrides?: Record<string, unknown> };
			};
			expect(distinct.modelRoles).toEqual({ "task-low": "pool/low" });
			expect(distinct.task?.agentModelOverrides).toEqual({ "task:readonly": "pool/readonly-only" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("treats task.agentModelOverrides as machine-local rather than seeded", async () => {
		expect(LOCAL_CONFIG_FIELDS).toContain("task.agentModelOverrides");
		expect(SEED_CONFIG_FIELDS).not.toContain("task.agentModelOverrides");

		const root = mkdtempSync(join(tmpdir(), "omp-config-local-overrides-"));
		const source = join(root, "source");
		const agentDir = join(root, "agent");
		try {
			mkdirSync(join(source, "agent"), { recursive: true });
			writeFileSync(join(source, "agent", "config.yml"), "task:\n  eager: preferred\n");

			mkdirSync(agentDir, { recursive: true });
			writeFileSync(join(agentDir, "config.yml"), "task:\n  eager: preferred\n  agentModelOverrides:\n    custom:agent: pool/custom\n");

			const report = await applySnapshot({ source, agentDir, previousCommit: undefined, check: false, plugins: false });
			expect(report.errors).toEqual([]);
			expect(report.conflicts).toEqual([]);
			const kept = Bun.YAML.parse(readFileSync(join(agentDir, "config.yml"), "utf8")) as {
				task?: { agentModelOverrides?: Record<string, unknown> };
			};
			expect(kept.task?.agentModelOverrides).toEqual({ "custom:agent": "pool/custom" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
