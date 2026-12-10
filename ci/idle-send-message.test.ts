import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const FIXTURES = join(import.meta.dir, "fixtures");

function runFixture(name: string, home: string, agentDir: string): string {
	return execFileSync(process.execPath, [join(FIXTURES, name)], { cwd: REPO_ROOT, env: isolatedEnv(home, agentDir), encoding: "utf8" });
}

function isolatedEnv(home: string, agentDir: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME: home,
		PI_CODING_AGENT_DIR: agentDir,
		OMOMP_LANG: "en",
	};
	delete env.OMP_PROFILE;
	delete env.PI_PROFILE;
	delete env.XDG_DATA_HOME;
	delete env.XDG_STATE_HOME;
	delete env.XDG_CACHE_HOME;
	delete env.XDG_CONFIG_HOME;
	return env;
}

describe("idle visible sendMessage options", () => {
	test("/omomp-changelog delivers visible history with deliverAs nextTurn and triggerTurn false in an isolated HOME", () => {
		const root = mkdtempSync(join(tmpdir(), "omomp-changelog-send-"));
		try {
			const home = join(root, "home");
			const agentDir = join(home, ".omp", "agent");
			const pluginsDir = join(home, ".omp", "plugins");
			const pkgDir = join(pluginsDir, "node_modules", "fx-member");
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(pkgDir, { recursive: true });
			writeFileSync(join(pluginsDir, "package.json"), JSON.stringify({ dependencies: { "fx-member": "0.2.0" } }));
			writeFileSync(
				join(pkgDir, "package.json"),
				JSON.stringify({ name: "fx-member", version: "0.2.0", omomp: { changelog: "CHANGELOG.md" } }),
			);
			writeFileSync(
				join(pkgDir, "CHANGELOG.md"),
				["# Changelog", "", "## [0.2.0] - 2026-11-27", "", "### Fixed", "", "- isolated changelog entry", ""].join("\n"),
			);

			const out = runFixture("idle-send-changelog-command.ts", home, agentDir);
			const parsed = JSON.parse(out.trim()) as {
				agentDir: string;
				pluginsDir: string;
				sent: Array<{
					message: { customType: string; content: string; display: boolean; attribution: string };
					options: unknown;
				}>;
			};
			expect(parsed.agentDir).toBe(agentDir);
			expect(parsed.pluginsDir).toBe(pluginsDir);
			expect(parsed.sent).toHaveLength(1);
			expect(parsed.sent[0]?.message.customType).toBe("omomp-changelog");
			expect(parsed.sent[0]?.message.display).toBe(true);
			expect(parsed.sent[0]?.message.content).toContain("fx-member v0.2.0");
			expect(parsed.sent[0]?.options).toEqual({ deliverAs: "nextTurn", triggerTurn: false });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("a component update at startup sends one display-only entry kept out of context, and sets no widget", () => {
		const root = mkdtempSync(join(tmpdir(), "omomp-changelog-start-"));
		try {
			const home = join(root, "home");
			const agentDir = join(home, ".omp", "agent");
			const pluginsDir = join(home, ".omp", "plugins");
			const pkgDir = join(pluginsDir, "node_modules", "fx-member");
			mkdirSync(join(agentDir, "omomp-changelog"), { recursive: true });
			mkdirSync(pkgDir, { recursive: true });
			writeFileSync(join(agentDir, "omomp-changelog", "seen.json"), JSON.stringify({ "fx-member": "0.1.0" }));
			writeFileSync(join(pluginsDir, "package.json"), JSON.stringify({ dependencies: { "fx-member": "0.2.0" } }));
			writeFileSync(
				join(pkgDir, "package.json"),
				JSON.stringify({ name: "fx-member", version: "0.2.0", omomp: { changelog: "CHANGELOG.md" } }),
			);
			writeFileSync(
				join(pkgDir, "CHANGELOG.md"),
				["# Changelog", "", "## [0.2.0] - 2026-11-27", "", "### Fixed", "", "- isolated changelog entry", ""].join("\n"),
			);

			const out = runFixture("idle-send-changelog-start.ts", home, agentDir);
			const parsed = JSON.parse(out.trim()) as {
				renderers: string[];
				sent: Array<{
					message: { customType: string; content: string; display: boolean; excludeFromContext: boolean; details: unknown };
					options: unknown;
				}>;
				widgets: unknown[];
				warnings: unknown[];
				handlers: string[];
			};
			expect(parsed.warnings).toEqual([]);
			expect(parsed.renderers).toEqual(["omomp-changelog-start"]);
			expect(parsed.widgets).toEqual([]);
			expect(parsed.handlers).toEqual(["session_start"]);
			expect(parsed.sent).toHaveLength(1);
			const [entry] = parsed.sent;
			expect(entry?.message).toMatchObject({ customType: "omomp-changelog-start", display: true, excludeFromContext: true });
			expect(entry?.message.details).toEqual({
				layout: "summary",
				digest: {
					components: [{ name: "fx-member", from: "0.1.0", to: "0.2.0", changes: 1 }],
					dayCount: 1,
					changeCount: 1,
					categories: [{ category: "Fixed", count: 1 }],
				},
			});
			expect(entry?.options).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("/omp-config-autoupdate run delivers its idle report with deliverAs nextTurn and triggerTurn false in an isolated HOME", () => {
		const root = mkdtempSync(join(tmpdir(), "omp-autoupdate-send-"));
		try {
			const home = join(root, "home");
			const agentDir = join(home, ".omp", "agent");
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(join(home, ".omp", "omp-config-update.lock"), { recursive: true });

			const out = runFixture("idle-send-autoupdate-command.ts", home, agentDir);
			const parsed = JSON.parse(out.trim()) as {
				agentDir: string;
				sent: Array<{
					message: { customType: string; content: string; display: boolean; attribution: string };
					options: unknown;
				}>;
			};
			expect(parsed.agentDir).toBe(agentDir);
			expect(parsed.sent).toHaveLength(1);
			expect(parsed.sent[0]?.message.customType).toBe("omp-config-update");
			expect(parsed.sent[0]?.message.display).toBe(true);
			expect(parsed.sent[0]?.message.content).toContain("omp-config-update.lock");
			expect(parsed.sent[0]?.options).toEqual({ deliverAs: "nextTurn", triggerTurn: false });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);
});
