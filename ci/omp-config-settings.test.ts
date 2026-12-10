import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isMapping } from "../agent/extensions/omp-config-autoupdate/merge.ts";
import { parseManifest } from "../agent/extensions/omp-config-autoupdate/omomp-migration.ts";
import { type ApplyReport, applySnapshot } from "../agent/extensions/omp-config-autoupdate/omp-config-update.ts";
import { migrateProject, planProject } from "../agent/extensions/omp-config-autoupdate/project-migration.ts";

const UPDATER = join(import.meta.dir, "../agent/extensions/omp-config-autoupdate/omp-config-update.ts");
const MANIFEST = readFileSync(join(import.meta.dir, "../agent/extensions/_shared/package.json"), "utf8");
const roots: string[] = [];

function temp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

afterAll(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function writeTree(root: string, files: Record<string, string | null>): void {
	for (const [rel, text] of Object.entries(files)) {
		const path = join(root, rel);
		if (text === null) rmSync(path, { force: true });
		else {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, text);
		}
	}
}

const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@t",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@t",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
};

function source(...snapshots: Record<string, string | null>[]): string {
	const dir = temp("omp-settings-src-");
	const git = (...args: string[]): void => {
		const result = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: GIT_ENV });
		if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
	};
	git("init", "-q");
	for (const files of snapshots) {
		writeTree(dir, files);
		git("add", "-A");
		git("commit", "-q", "--allow-empty", "-m", "snapshot");
	}
	return dir;
}

const FAKE_OMP = `#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const file = process.env.FAKE_OMP_STATE;
const state = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { path: null, settings: {}, calls: [], refuse: [] };
const args = process.argv.slice(2);
state.calls.push(args.join(" "));
const save = () => writeFileSync(file, JSON.stringify(state, null, 2));
const fail = (text) => { save(); process.stderr.write(text + "\\n"); process.exit(1); };
const [group, command, ...rest] = args;
if (group !== "plugin") fail("unsupported");
if (command === "list") {
	save();
	const own = state.path === null ? [] : [{ name: "omp-config", version: "1.0.0", path: state.path }];
	console.log(JSON.stringify({ npm: [...own, ...(state.plugins ?? [])], marketplace: [] }));
} else if (command === "link") {
	if (!existsSync(join(rest[0], "package.json"))) fail("package.json not found");
	state.path = rest[0];
	save();
} else if (command === "config" && rest[0] === "list") {
	if (state.path === null) fail('Plugin "omp-config" not found');
	save();
	if (state.clobber) {
		const config = join(state.path, "..", "..", "config.yml");
		if (existsSync(config)) writeFileSync(config, readFileSync(config, "utf8").replace(/^(  input-polish: ).*@smol.*$/m, "$1x/other"));
	}
	const overrides = join(process.cwd(), ".omp", "plugin-overrides.json");
	const project = existsSync(overrides) ? (JSON.parse(readFileSync(overrides, "utf8")).settings?.["omp-config"] ?? {}) : {};
	console.log(JSON.stringify({ settings: { ...state.settings, ...project }, schema: {} }));
} else if (command === "config" && rest[0] === "set") {
	const [, , key, ...value] = rest;
	const schema = JSON.parse(readFileSync(join(state.path, "package.json"), "utf8")).omp.settings[key];
	const text = value.join(" ");
	if (schema === undefined || state.refuse.includes(key)) fail("refused " + key);
	const parsed = schema.type === "number" ? Number(text) : schema.type === "boolean" ? text === "true" : text;
	if (schema.type === "enum" && !schema.values.includes(parsed)) fail("not allowed");
	state.settings[key] = parsed;
	save();
} else fail("unsupported");
`;

type FakeState = {
	path: string | null;
	settings: Record<string, unknown>;
	calls: string[];
	refuse: string[];
	clobber?: boolean;
	plugins?: readonly Record<string, unknown>[];
};

function fakeOmp(initial: Partial<FakeState> = {}): { readonly env: Record<string, string>; readonly state: () => FakeState } {
	const bin = temp("omp-fake-bin-");
	writeFileSync(join(bin, "omp"), FAKE_OMP);
	chmodSync(join(bin, "omp"), 0o755);
	const file = join(temp("omp-fake-state-"), "state.json");
	writeFileSync(file, JSON.stringify({ path: null, settings: {}, calls: [], refuse: [], ...initial }));
	return {
		env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: temp("omp-fake-home-"), FAKE_OMP_STATE: file } as Record<
			string,
			string
		>,
		state: () => JSON.parse(readFileSync(file, "utf8")),
	};
}

function applyRun(
	src: string,
	agentDir: string,
	env: Record<string, string>,
	{ extra = [], cwd }: { readonly extra?: readonly string[]; readonly cwd?: string } = {},
): { readonly status: number | null; readonly report: ApplyReport } {
	const result = spawnSync("bun", [UPDATER, "apply", "--source", src, "--agent-dir", agentDir, "--json", ...extra], {
		encoding: "utf8",
		env,
		cwd,
	});
	if (result.status !== 0 && result.stdout.trim() === "") throw new Error(`updater failed: ${result.stderr}`);
	const report: unknown = JSON.parse(result.stdout);
	if (!isMapping(report)) throw new Error("no report");
	// SAFETY: the updater's own --json output is JSON.stringify of its ApplyReport; omp-config-update.ts keeps its report schema private and no exported parser exists.
	return { status: result.status, report: report as unknown as ApplyReport };
}

function applyCli(
	src: string,
	agentDir: string,
	env: Record<string, string>,
	options: { readonly extra?: readonly string[]; readonly cwd?: string } = {},
): ApplyReport {
	return applyRun(src, agentDir, env, options).report;
}

const SHIPPED_RULES =
	"tool-topic-injection:\n  rules:\n    - id: read-ssh\n      tool: read\n      parameter: path\n      pattern: '^ssh://'\n      topic: help://read/ssh\n";
const HOST_RULES = `tool-topic-injection:\n  rules:\n    - id: read-ssh\n      tool: read\n      parameter: path\n      pattern: ^ssh://\n      topic: help://read/ssh\n`;

const repo = (extra: Record<string, string | null> = {}): string =>
	source(
		{ "agent/omomp.yml": `${SHIPPED_RULES}lang-nag:\n  language: 中文\n  instruction: 说中文\n` },
		{
			"agent/omomp.yml": null,
			"agent/extensions/_shared/package.json": MANIFEST,
			...extra,
		},
	);

const HOST_OMOMP = [
	"lang-nag:",
	"  language: 中文",
	"  instruction: speak plainly",
	"input-polish:",
	"  key: ctrl+enter",
	"  instruction: tighten it",
	"  fallbackRole: smol",
	"tool-policy-nag:",
	"  detector: heuristic",
	"  form:",
	"    prompt: 你为什么不遵守system prompt，反思自己以后继续。",
	"    afterHits: 5",
	"    maxNags: 3",
	"  intent:",
	"    threshold: 0.5",
	"  risk:",
	"    minCommands: 4",
	"    minChars: 600",
	"    minPrograms: 3",
	"  pty: {}",
	"task-split-check:",
	"  fallbackRole: smol",
	"  agents:",
	"    - task:free1",
	"    - task:gone",
	"model-compaction:",
	"  rules:",
	'    - model: "[gG][pP][tT]"',
	"      thresholdTokens: 650000",
	"omp-config-autoupdate:",
	"  enabled: true",
	"  exclude:",
	"    - PERSONALITY.md",
	"judge:",
	"  fallbackRole: tiny",
	"omp-actual-terminal:",
	"  stop: off",
	HOST_RULES.trimEnd(),
	"",
].join("\n");

const AGENT = "---\nname: task:free1\ndescription: worker\ncompletionJudge: true\n---\nBody.\n";

describe("settings move", () => {
	test("omp-config sections move into plugin settings, their own files and unassigned roles; other owners' sections stay; a rerun changes nothing", () => {
		const src = repo({ "agent/PERSONALITY.md": "repo\n" });
		const agentDir = temp("omp-settings-agent-");
		writeTree(agentDir, {
			"omomp.yml": HOST_OMOMP,
			"agents/free1.md": AGENT,
			"PERSONALITY.md": "mine\n",
			"config.yml": "modelRoles:\n  default: x/main\n  task-split-check: x/pinned:medium\n",
		});
		const omp = fakeOmp();
		const report = applyCli(src, agentDir, omp.env);
		expect(report.errors).toEqual([]);
		const state = omp.state();
		expect(state.path).toBe(join(agentDir, "extensions/_shared"));
		expect(state.settings).toEqual({
			"lang-nag.instruction": "speak plainly",
			"input-polish.key": "ctrl+enter",
			"input-polish.instruction": "tighten it",
			"tool-policy-nag.form.afterHits": 5,
			"omp-config-autoupdate.enabled": true,
			"omp-config-autoupdate.exclude": "PERSONALITY.md",
		});
		expect(readFileSync(join(agentDir, "PERSONALITY.md"), "utf8")).toBe("mine\n");
		expect(report.skipped).toContainEqual({ path: join(agentDir, "PERSONALITY.md"), reason: expect.stringContaining("exclude") });
		expect(readFileSync(join(agentDir, "omomp.yml"), "utf8")).toBe("omp-actual-terminal:\n  stop: off\n");
		expect(JSON.parse(readFileSync(join(agentDir, "extensions/model-compaction/model-compaction.json"), "utf8"))).toEqual({
			rules: [{ model: "[gG][pP][tT]", thresholdTokens: 650000 }],
		});
		expect(readFileSync(join(agentDir, "agents/free1.md"), "utf8")).toBe(
			"---\nname: task:free1\ndescription: worker\ncompletionJudge: true\nsplitCheck: true\n---\nBody.\n",
		);
		expect(Bun.YAML.parse(readFileSync(join(agentDir, "config.yml"), "utf8"))).toEqual({
			modelRoles: { default: "x/main", "task-split-check": "x/pinned:medium", "input-polish": "@smol" },
		});
		expect(report.notes).toContain("input-polish.fallbackRole became modelRoles.input-polish: @smol");
		expect(report.notes).toContain(
			'modelRoles.task-split-check already assigned ("x/pinned:medium"); task-split-check.fallbackRole @smol not applied',
		);
		expect(report.notes).toContain("judge.fallbackRole (tiny) dropped: an unassigned @<purpose> role now uses OMP's judge role chain");
		expect(report.notes).toContain(
			"task-split-check.agents names task:gone, which no agents/*.md defines; add splitCheck: true to its definition",
		);

		const again = applyCli(src, agentDir, omp.env);
		expect(again.errors).toEqual([]);
		expect(again.written).toEqual([]);
		expect(again.deleted).toEqual([]);
		expect(omp.state().calls.filter((call) => call.includes(" set ") || call.includes(" link "))).toEqual(
			state.calls.filter((call) => call.includes(" set ") || call.includes(" link ")),
		);
		expect(readFileSync(join(agentDir, "PERSONALITY.md"), "utf8")).toBe("mine\n");
	});

	test("a key the machine already set keeps its plugin value; the section still leaves; an empty file is deleted", () => {
		const src = repo();
		const agentDir = temp("omp-settings-agent-");
		writeTree(agentDir, { "omomp.yml": "lang-nag:\n  language: 中文\n  instruction: from omomp\n" });
		const omp = fakeOmp({ path: join(agentDir, "extensions/_shared"), settings: { "lang-nag.instruction": "from settings" } });
		const report = applyCli(src, agentDir, omp.env);
		expect(report.errors).toEqual([]);
		expect(omp.state().settings).toEqual({ "lang-nag.instruction": "from settings" });
		expect(report.notes).toContain(
			'plugin setting lang-nag.instruction already set ("from settings"); omomp value "from omomp" not applied',
		);
		expect(existsSync(join(agentDir, "omomp.yml"))).toBe(false);
		expect(report.deleted).toContain(join(agentDir, "omomp.yml"));
	});

	test("a project's plugin-overrides.json does not hide the machine's settings: the move still writes the machine value", () => {
		const src = repo({ "agent/PERSONALITY.md": "repo\n" });
		const agentDir = temp("omp-settings-agent-");
		writeTree(agentDir, {
			"omomp.yml": "lang-nag:\n  language: 中文\n  instruction: from omomp\nomp-config-autoupdate:\n  exclude:\n    - PERSONALITY.md\n",
			"PERSONALITY.md": "mine\n",
		});
		const project = temp("omp-settings-project-");
		writeTree(project, {
			".omp/plugin-overrides.json": JSON.stringify({
				settings: { "omp-config": { "lang-nag.instruction": "from project", "omp-config-autoupdate.exclude": "" } },
			}),
		});
		const omp = fakeOmp();
		const report = applyCli(src, agentDir, omp.env, { cwd: project });
		expect(report.errors).toEqual([]);
		expect(omp.state().settings).toEqual({ "lang-nag.instruction": "from omomp", "omp-config-autoupdate.exclude": "PERSONALITY.md" });
		expect(report.notes.some((note) => note.includes("already set"))).toBe(false);
		expect(readFileSync(join(agentDir, "PERSONALITY.md"), "utf8")).toBe("mine\n");
		expect(existsSync(join(agentDir, "omomp.yml"))).toBe(false);
	});

	test("a role binding that reads back with another value keeps its section", () => {
		const src = repo();
		const agentDir = temp("omp-settings-agent-");
		writeTree(agentDir, {
			"omomp.yml": "input-polish:\n  fallbackRole: smol\n",
			"config.yml": "modelRoles:\n  default: x/main\n",
		});
		const omp = fakeOmp({ clobber: true });
		const report = applyCli(src, agentDir, omp.env);
		expect(report.errors).toEqual([]);
		expect(report.notes).toContain("input-polish.fallbackRole became modelRoles.input-polish: @smol");
		expect(Bun.YAML.parse(readFileSync(join(agentDir, "config.yml"), "utf8"))).toEqual({
			modelRoles: { default: "x/main", "input-polish": "x/other" },
		});
		expect(report.notes).toContain('omomp section input-polish left in place: not stored: modelRoles.input-polish as "@smol"');
		expect(readFileSync(join(agentDir, "omomp.yml"), "utf8")).toBe("input-polish:\n  fallbackRole: smol\n");
	});

	test("invalid, customized, refused and excluded sections stay with a note while the rest moves and retired ones drop", () => {
		const src = repo();
		const agentDir = temp("omp-settings-agent-");
		const customRules = HOST_RULES.replace("^ssh://", "^sftp://");
		writeTree(agentDir, {
			"omomp.yml": `tool-policy-nag:\n  detector: other\nchild-memory-warning:\n  thresholdGiB: 8\nlang-nag:\n  language: German\ndoc-polish:\n  concurrency: 2\n  fallbackRole: smol\nsubagent-usage:\n  enabled: true\nomp-config-autoupdate:\n  enabled: false\n  exclude:\n    - omomp.yml:subagent-usage\n${customRules}`,
		});
		const omp = fakeOmp({ refuse: ["lang-nag.language"] });
		const report = applyCli(src, agentDir, omp.env);
		expect(report.errors).toEqual([]);
		expect(omp.state().settings).toEqual({
			"child-memory-warning.thresholdGiB": 8,
			"omp-config-autoupdate.exclude": "omomp.yml:subagent-usage",
		});
		const left: unknown = Bun.YAML.parse(readFileSync(join(agentDir, "omomp.yml"), "utf8"));
		expect(isMapping(left) && Object.keys(left).toSorted()).toEqual([
			"lang-nag",
			"subagent-usage",
			"tool-policy-nag",
			"tool-topic-injection",
		]);
		expect(
			report.notes.some((note) => note.startsWith("omomp section tool-policy-nag left in place: tool-policy-nag.detector must be one of")),
		).toBe(true);
		expect(report.notes.some((note) => note.startsWith("omomp section tool-topic-injection left in place: customized rules"))).toBe(true);
		expect(report.notes.some((note) => note.startsWith("omomp section lang-nag left in place: omp plugin config set: refused"))).toBe(true);
		expect(report.notes).toContain("doc-polish section dropped: the doc-polish extension is retired");
		expect(existsSync(join(agentDir, "config.yml")) && readFileSync(join(agentDir, "config.yml"), "utf8").includes("doc-polish")).toBe(
			false,
		);
		expect(report.skipped).toContainEqual({
			path: `${join(agentDir, "omomp.yml")}:subagent-usage`,
			reason: expect.stringContaining("exclude"),
		});
	});

	test("the subagent-usage section drops with a note: its consent belongs to omp-subagent-ng now", () => {
		const src = repo();
		const agentDir = temp("omp-settings-agent-");
		writeTree(agentDir, { "omomp.yml": "subagent-usage:\n  enabled: true\n" });
		const omp = fakeOmp();
		const report = applyCli(src, agentDir, omp.env);
		expect(report.errors).toEqual([]);
		expect(omp.state().settings).toEqual({});
		expect(report.notes).toContain(
			"subagent-usage section dropped: its consent is now the omp-subagent-ng plugin's subagent-usage.enabled; run /subagent-usage on to grant it again",
		);
		expect(existsSync(join(agentDir, "omomp.yml"))).toBe(false);
	});

	test("an old standalone JSON moves and is deleted; an app-managed one is left alone", () => {
		const src = repo();
		const agentDir = temp("omp-settings-agent-");
		const managed = JSON.stringify({ detector: "heuristic", note: ["marker:", "_otty"].join(" ") });
		writeTree(agentDir, {
			"extensions/lang-nag/lang-nag.json": JSON.stringify({ language: "English", instruction: "Reply in English" }),
			"extensions/tool-policy-nag/tool-policy-nag.json": managed,
		});
		const omp = fakeOmp();
		const report = applyCli(src, agentDir, omp.env);
		expect(report.errors).toEqual([]);
		expect(omp.state().settings).toEqual({ "lang-nag.language": "English", "lang-nag.instruction": "Reply in English" });
		expect(existsSync(join(agentDir, "extensions/lang-nag/lang-nag.json"))).toBe(false);
		expect(readFileSync(join(agentDir, "extensions/tool-policy-nag/tool-policy-nag.json"), "utf8")).toBe(managed);
		expect(report.notes.some((note) => note.includes("tool-policy-nag.json is app-managed"))).toBe(true);
	});

	test("--check and --no-plugins report the move and change nothing", async () => {
		const src = repo();
		const agentDir = temp("omp-settings-agent-");
		writeTree(agentDir, { "omomp.yml": HOST_OMOMP, "agents/free1.md": AGENT });
		const omp = fakeOmp();
		const checked = applyCli(src, agentDir, omp.env, { extra: ["--check"] });
		expect(checked.errors).toEqual([]);
		expect(
			checked.notes.some(
				(note) =>
					note.startsWith("omomp sections apply moves into plugin omp-config: ") && note.includes("lang-nag: lang-nag.instruction="),
			),
		).toBe(true);
		expect(omp.state().calls.every((call) => !call.includes(" set ") && !call.includes(" link "))).toBe(true);
		const offline = await applySnapshot({ source: src, agentDir, previousCommit: undefined, check: false, plugins: false });
		expect(offline.errors).toEqual([]);
		expect(offline.notes.some((note) => note.startsWith("omomp sections left in place without plugin steps"))).toBe(true);
		expect(readFileSync(join(agentDir, "omomp.yml"), "utf8")).toBe(HOST_OMOMP);
		expect(readFileSync(join(agentDir, "agents/free1.md"), "utf8")).toBe(AGENT);
	});
});

describe("plugin refresh", () => {
	const SUBAGENT = "https://github.com/oh-my-omp/omp-subagent-ng#release";
	const DECLARING = { "agent/PERSONALITY.md": "repo\n", "install-plugins.sh": `plugins=(\n  '${SUBAGENT}'\n)\n` };
	const SUBAGENT_FILES = Object.fromEntries(
		[
			"extensions/fork-task/index.ts",
			"agents/fork-self.md",
			...["task-split-check", "isolation-nudge", "task-completion-judge", "user-prompt-inject", "subagent-usage"].map(
				(name) => `extensions/${name}/index.ts`,
			),
			...["discuss-divergent", "discuss-steady", "mentor-default", "reviewer", "task-free", "task-high", "task-low", "task-mid"].map(
				(name) => `agents/${name}.md`,
			),
		].map((rel) => [rel, ""]),
	);
	const subagentPlugin = (path: string) => ({
		name: "omp-subagent-ng",
		version: "0.5.3",
		enabled: true,
		path,
		manifest: { extensions: ["./extensions/fork-task/index.ts"] },
	});

	test("a ready plugin takes over the subagent extensions and roster: unchanged copies go, changed agents stay with a note", () => {
		const shippedAgent = (name: string) => `---\nname: ${name}\ndescription: worker\n---\nBody.\n`;
		const src = source({
			...DECLARING,
			"agent/extensions/_shared/package.json": MANIFEST,
			"agent/agents/task-mid.md": shippedAgent("task:mid"),
			"agent/agents/task-high.md": shippedAgent("task:high"),
			"agent/agents/task-free.md": shippedAgent("task:free"),
			"agent/agents/README.txt": "notes\n",
			"agent/extensions/user-prompt-inject/PROMPT-INJECT-user-goal.md": "---\ntarget: mentor:default\n---\nGoal.\n",
		});
		const agentDir = temp("omp-plugins-agent-");
		const installed = temp("omp-plugins-subagent-");
		writeTree(installed, SUBAGENT_FILES);
		const omp = fakeOmp({ plugins: [subagentPlugin(installed)] });
		writeTree(omp.env.HOME!, { ".omp/plugins/package.json": JSON.stringify({ dependencies: { "omp-subagent-ng": SUBAGENT } }) });
		expect(applyRun(src, agentDir, omp.env).report.errors).toEqual([]);
		expect(readFileSync(join(agentDir, "agents/task-mid.md"), "utf8")).toBe(shippedAgent("task:mid"));

		writeTree(agentDir, {
			"extensions/task-split-check/index.ts": "old\n",
			"extensions/task-result-guard/index.ts": "old\n",
			"extensions/user-prompt-inject/index.ts": "old\n",
			"extensions/user-prompt-inject/PROMPT-INJECT-mine.md": "mine\n",
			"extensions/_shared/role-chain.ts": "old\n",
			"agents/task-high.md": "changed\n",
			"agents/task-free.md": null,
			"agents/my-agent.md": "mine\n",
		});
		writeTree(src, {
			"agent/agents/task-mid.md": null,
			"agent/agents/task-high.md": null,
			"agent/agents/task-free.md": null,
			"agent/agents/README.txt": null,
			"agent/extensions/user-prompt-inject/PROMPT-INJECT-user-goal.md": null,
		});
		for (const args of [
			["add", "-A"],
			["commit", "-q", "-m", "drop"],
		])
			expect(spawnSync("git", args, { cwd: src, encoding: "utf8", env: GIT_ENV }).status).toBe(0);

		const { report } = applyRun(src, agentDir, omp.env);
		expect(report.errors).toEqual([]);
		for (const rel of [
			"extensions/task-split-check",
			"extensions/task-result-guard",
			"extensions/user-prompt-inject/index.ts",
			"extensions/user-prompt-inject/PROMPT-INJECT-user-goal.md",
			"extensions/_shared/role-chain.ts",
			"agents/task-mid.md",
			"agents/README.txt",
		])
			expect(existsSync(join(agentDir, rel))).toBe(false);
		expect(readFileSync(join(agentDir, "extensions/user-prompt-inject/PROMPT-INJECT-mine.md"), "utf8")).toBe("mine\n");
		expect(readFileSync(join(agentDir, "agents/my-agent.md"), "utf8")).toBe("mine\n");
		expect(readFileSync(join(agentDir, "agents/task-high.md"), "utf8")).toBe("changed\n");
		const agentNotes = (notes: readonly string[]) => notes.filter((note) => note.includes("omp-subagent-ng") && note.includes("agents/"));
		expect(agentNotes(report.notes)).toEqual([
			`${join(agentDir, "agents/task-free.md")} was deleted on this machine; omp-subagent-ng now ships agents/task-free.md, so name that agent in task.disabledAgents to keep it off`,
			`${join(agentDir, "agents/task-high.md")} kept: it was changed on this machine, and this user-level agent takes the place of the agent omp-subagent-ng ships in agents/task-high.md; delete it to use the plugin's`,
		]);

		const again = applyRun(src, agentDir, omp.env).report;
		expect(again.errors).toEqual([]);
		expect(agentNotes(again.notes)).toEqual([]);
		expect(readFileSync(join(agentDir, "agents/task-high.md"), "utf8")).toBe("changed\n");
	});

	test("a plugin release without the subagent extensions switches nothing", () => {
		const src = repo(DECLARING);
		const agentDir = temp("omp-plugins-agent-");
		writeTree(agentDir, { "extensions/task-split-check/index.ts": "old\n", "agents/task-mid.md": "old\n" });
		const installed = temp("omp-plugins-subagent-");
		writeTree(installed, { "extensions/fork-task/index.ts": "", "agents/fork-self.md": "" });
		const omp = fakeOmp({ plugins: [subagentPlugin(installed)] });
		writeTree(omp.env.HOME!, { ".omp/plugins/package.json": JSON.stringify({ dependencies: { "omp-subagent-ng": SUBAGENT } }) });
		const { report } = applyRun(src, agentDir, omp.env);
		expect(report.errors).toEqual([expect.stringContaining("omp-subagent-ng plugin is missing extensions/task-split-check/index.ts")]);
		expect(readFileSync(join(agentDir, "extensions/task-split-check/index.ts"), "utf8")).toBe("old\n");
		expect(readFileSync(join(agentDir, "agents/task-mid.md"), "utf8")).toBe("old\n");
	});

	test("a failed upgrade of a required plugin that stays ready is a plugin error: the files still switch and apply exits 1", () => {
		const src = repo(DECLARING);
		const agentDir = temp("omp-plugins-agent-");
		const installed = temp("omp-plugins-subagent-");
		writeTree(installed, SUBAGENT_FILES);
		const omp = fakeOmp({ plugins: [subagentPlugin(installed)] });
		writeTree(omp.env.HOME!, { ".omp/plugins/package.json": JSON.stringify({ dependencies: { "omp-subagent-ng": SUBAGENT } }) });
		const { status, report } = applyRun(src, agentDir, omp.env);
		expect(report.errors).toEqual([]);
		expect(report.pluginErrors).toEqual(["omp plugin upgrade omp-subagent-ng: unsupported"]);
		expect(report.notes).toContain("omp-subagent-ng plugin prerequisite confirmed by OMP owner catalog.");
		expect(readFileSync(join(agentDir, "PERSONALITY.md"), "utf8")).toBe("repo\n");
		expect(status).toBe(1);
	});

	test("a required plugin still missing after a failed install stops before any managed file is written", () => {
		const src = repo(DECLARING);
		const agentDir = temp("omp-plugins-agent-");
		const omp = fakeOmp();
		const { status, report } = applyRun(src, agentDir, omp.env);
		expect(report.errors).toEqual(["Required plugin omp-subagent-ng is missing; no managed files switched."]);
		expect(report.pluginErrors).toEqual([`omp install ${SUBAGENT}: unsupported`]);
		expect(existsSync(join(agentDir, "PERSONALITY.md"))).toBe(false);
		expect(status).toBe(1);
	});
});

describe("project sections move", () => {
	const manifest = parseManifest(MANIFEST, "package.json");
	const PROJECT_OMOMP = [
		"# Project omomp sections; each replaces the machine's section of the same name.",
		"model-compaction:",
		"  rules:",
		'    - model: "opus"',
		"      thresholdTokens: 350000",
		'    - model: ".*"',
		"      thresholdTokens: 450000",
		"lang-nag:",
		"  instruction: project voice",
		"input-polish:",
		"  fallbackRole: smol",
		"omomp-lang:",
		"  language: en",
		"",
	].join("\n");

	test("scalars become project overrides and rules the project's model-compaction.json; sections with no project-level place stay", () => {
		const project = temp("omp-project-");
		writeTree(project, {
			".omp/omomp.yml": PROJECT_OMOMP,
			".omp/plugin-overrides.json": JSON.stringify({ disabled: ["other"], settings: { "omp-config": { "lang-nag.language": "English" } } }),
		});
		const work = planProject(project, manifest);
		if (work.kind !== "ready") throw new Error(`expected a ready plan, got ${work.kind}`);
		expect(work.files.toSorted()).toEqual(
			[".omp/model-compaction.json", ".omp/omomp.yml", ".omp/plugin-overrides.json"].map((rel) => join(project, rel)),
		);
		const result = migrateProject(work);
		expect(result.kept.map((entry) => entry.section).toSorted()).toEqual(["input-polish", "omomp-lang"]);
		expect(JSON.parse(readFileSync(join(project, ".omp/plugin-overrides.json"), "utf8"))).toEqual({
			disabled: ["other"],
			settings: { "omp-config": { "lang-nag.language": "English", "lang-nag.instruction": "project voice" } },
		});
		expect(JSON.parse(readFileSync(join(project, ".omp/model-compaction.json"), "utf8"))).toEqual({
			rules: [
				{ model: "opus", thresholdTokens: 350000 },
				{ model: ".*", thresholdTokens: 450000 },
			],
		});
		expect(Bun.YAML.parse(readFileSync(join(project, ".omp/omomp.yml"), "utf8"))).toEqual({
			"input-polish": { fallbackRole: "smol" },
			"omomp-lang": { language: "en" },
		});
		const again = planProject(project, manifest);
		expect(again.kind === "stuck" && again.kept.map((entry) => entry.section).toSorted()).toEqual(["input-polish", "omomp-lang"]);
	});

	test("a file left with nothing is deleted; a project without omomp sections has nothing to move", () => {
		const project = temp("omp-project-");
		writeTree(project, { ".omp/omomp.yml": PROJECT_OMOMP.split("lang-nag:")[0]! });
		const work = planProject(project, manifest);
		if (work.kind !== "ready") throw new Error(`expected a ready plan, got ${work.kind}`);
		const result = migrateProject(work);
		expect(result.deleted).toEqual([join(project, ".omp/omomp.yml")]);
		expect(existsSync(join(project, ".omp/plugin-overrides.json"))).toBe(false);
		expect(planProject(project, manifest).kind).toBe("none");
	});

	const LANG_ONLY = "lang-nag:\n  instruction: project voice\n";
	const snapshot = (project: string, rels: readonly string[]): Record<string, string | null> =>
		Object.fromEntries(rels.map((rel) => [rel, existsSync(join(project, rel)) ? readFileSync(join(project, rel), "utf8") : null]));

	test("a key the project overrides already holds with the same value needs no write; the section leaves", () => {
		const project = temp("omp-project-");
		const overrides = JSON.stringify({ settings: { "omp-config": { "lang-nag.instruction": "project voice" } } });
		writeTree(project, { ".omp/omomp.yml": LANG_ONLY, ".omp/plugin-overrides.json": overrides });
		const work = planProject(project, manifest);
		if (work.kind !== "ready") throw new Error(`expected a ready plan, got ${work.kind}`);
		expect(work.files).toEqual([join(project, ".omp/omomp.yml")]);
		const result = migrateProject(work);
		expect(result).toEqual({ written: [], deleted: [join(project, ".omp/omomp.yml")], kept: [], notes: [] });
		expect(readFileSync(join(project, ".omp/plugin-overrides.json"), "utf8")).toBe(overrides);
	});

	test("a key the project overrides with another value keeps the whole section, naming the key; nothing is written", () => {
		const project = temp("omp-project-");
		const overrides = JSON.stringify({ settings: { "omp-config": { "lang-nag.instruction": "override voice" } } });
		writeTree(project, { ".omp/omomp.yml": `${LANG_ONLY}  language: English\n`, ".omp/plugin-overrides.json": overrides });
		const before = snapshot(project, [".omp/omomp.yml", ".omp/plugin-overrides.json"]);
		const work = planProject(project, manifest);
		expect(work).toEqual({
			kind: "stuck",
			path: join(project, ".omp/omomp.yml"),
			kept: [
				{
					section: "lang-nag",
					reason: `${join(project, ".omp/plugin-overrides.json")} conflicts: lang-nag.instruction is "override voice" there, "project voice" here; keep one value and delete the other`,
				},
			],
		});
		expect(snapshot(project, [".omp/omomp.yml", ".omp/plugin-overrides.json"])).toEqual(before);
	});

	test("an unreadable overrides file or a rule file with other content keeps those sections and plans no write", () => {
		const project = temp("omp-project-");
		const rules = PROJECT_OMOMP.split("lang-nag:")[0]!;
		writeTree(project, {
			".omp/omomp.yml": `${rules}${LANG_ONLY}`,
			".omp/plugin-overrides.json": "{ not json",
			".omp/model-compaction.json": '{ "rules": [{ "model": "mine", "thresholdTokens": 1000 }] }\n',
		});
		const work = planProject(project, manifest);
		if (work.kind !== "stuck") throw new Error(`expected a stuck plan, got ${work.kind}`);
		expect(work.kept.map((entry) => entry.section)).toEqual(["lang-nag", "model-compaction"]);
		expect(work.kept[1]?.reason).toBe(`${join(project, ".omp/model-compaction.json")} already exists with other content`);
		expect(work.kept[0]?.reason).toStartWith(`${join(project, ".omp/plugin-overrides.json")}: `);
	});
});
