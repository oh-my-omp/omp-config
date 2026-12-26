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

	test("keeps modelRoles, task.agentModelOverrides, and task.perCallModelAllow machine-local without roster migration", async () => {
		expect(LOCAL_CONFIG_FIELDS).toContain("modelRoles");
		expect(LOCAL_CONFIG_FIELDS).toContain("task.agentModelOverrides");
		expect(LOCAL_CONFIG_FIELDS).toContain("task.perCallModelAllow");
		expect(SEED_CONFIG_FIELDS).not.toContain("task.agentModelOverrides");
		expect(SEED_CONFIG_FIELDS).not.toContain("task.perCallModelAllow");

		const root = mkdtempSync(join(tmpdir(), "omp-config-local-models-"));
		const source = join(root, "source");
		const agentDir = join(root, "agent");
		try {
			mkdirSync(join(source, "agent"), { recursive: true });
			writeFileSync(join(source, "agent", "config.yml"), 'task:\n  eager: preferred\n  perCallModel: "on"\n');

			mkdirSync(agentDir, { recursive: true });
			writeFileSync(
				join(agentDir, "config.yml"),
				[
					"modelRoles:",
					"  default: provider/main-model",
					"task:",
					"  eager: preferred",
					"  agentModelOverrides:",
					"    custom:agent: pool/custom",
					"  perCallModelAllow:",
					"    - provider/sub-model",
					"",
				].join("\n"),
			);

			const report = await applySnapshot({ source, agentDir, previousCommit: undefined, check: false, plugins: false });
			expect(report.errors).toEqual([]);
			expect(report.conflicts).toEqual([]);
			const kept = Bun.YAML.parse(readFileSync(join(agentDir, "config.yml"), "utf8")) as {
				modelRoles?: Record<string, unknown>;
				task?: {
					perCallModel?: string;
					agentModelOverrides?: Record<string, unknown>;
					perCallModelAllow?: string[];
				};
			};
			expect(kept.modelRoles).toEqual({ default: "provider/main-model" });
			expect(kept.task?.perCallModel).toBe("on");
			expect(kept.task?.agentModelOverrides).toEqual({ "custom:agent": "pool/custom" });
			expect(kept.task?.perCallModelAllow).toEqual(["provider/sub-model"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
