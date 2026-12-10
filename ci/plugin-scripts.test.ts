import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { declaredPlugins } from "../agent/extensions/omp-config-autoupdate/plugins.ts";

type FakeOmp = { readonly kind: "absent" } | { readonly kind: "present"; readonly list?: string; readonly failInstall?: string };

type ScriptRun = { readonly code: number; readonly stdout: string; readonly stderr: string; readonly calls: readonly string[] };

const ROOT = join(import.meta.dir, "..");
const INSTALL = join(ROOT, "install-plugins.sh");
const AUDIT = join(ROOT, "plugin-audit.sh");
const BASE = /^BASE="([0-9a-f]{40})"$/m.exec(readFileSync(AUDIT, "utf8"))?.[1] ?? "";
const TOOLS = ["bash", "git", "awk", "sed", "grep", "tr", "sort", "comm", "mktemp", "rm", "cat"] as const;
const FAKE_OMP = `#!/bin/sh
printf '%s\\n' "$*" >> "$OMP_STUB_CALLS"
case "$1" in
  plugin) [ -n "$OMP_STUB_LIST" ] || exit 1; cat "$OMP_STUB_LIST" ;;
  install) [ "$2" != "$OMP_STUB_FAIL" ] || { printf 'install failed: %s\\n' "$2" >&2; exit 1; } ;;
esac
`;
const NO_PLUGINS = JSON.stringify({ marketplace: [], npm: [] });
const FIXTURE = "https://github.com/omp-audit-fixture";
const SCRATCH = mkdtempSync("/tmp/omp-config-plugin-scripts-");

afterAll(() => {
	rmSync(SCRATCH, { recursive: true, force: true });
});

function installed(...names: readonly string[]): string {
	return JSON.stringify({ marketplace: [], npm: names.map((name) => ({ name, version: "1.0.0", enabled: true })) }, null, 2);
}

function pluginBlock(...lines: readonly string[]): string {
	return `#!/usr/bin/env bash\nset -euo pipefail\n\nplugins=(\n${lines.map((line) => `  ${line}`).join("\n")}\n)\n`;
}

function git(cwd: string, ...args: readonly string[]): string {
	const result = Bun.spawnSync(["git", ...args], {
		cwd,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: SCRATCH,
			GIT_AUTHOR_NAME: "omp-config test",
			GIT_AUTHOR_EMAIL: "test@example.invalid",
			GIT_COMMITTER_NAME: "omp-config test",
			GIT_COMMITTER_EMAIL: "test@example.invalid",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
	return result.stdout.toString();
}

function historyOnBase(...scripts: readonly string[]): string {
	const repo = mkdtempSync(join(SCRATCH, "repo-"));
	git(SCRATCH, "clone", "--quiet", "--no-checkout", "--shared", ROOT, repo);
	git(repo, "reset", "--quiet", BASE);
	for (const [index, script] of scripts.entries()) {
		writeFileSync(join(repo, "install-plugins.sh"), script);
		git(repo, "add", "install-plugins.sh");
		git(repo, "commit", "--quiet", "--message", `install-plugins step ${index + 1}`);
	}
	return repo;
}

function runScript(script: string, cwd: string, omp: FakeOmp, pluginDependencies: Readonly<Record<string, string>> = {}): ScriptRun {
	const dir = mkdtempSync(join(SCRATCH, "run-"));
	const bin = join(dir, "bin");
	const home = join(dir, "home");
	const calls = join(dir, "calls");
	mkdirSync(bin);
	mkdirSync(join(home, ".omp", "plugins"), { recursive: true });
	writeFileSync(join(home, ".omp", "plugins", "package.json"), JSON.stringify({ dependencies: pluginDependencies }));
	for (const tool of TOOLS) {
		const target = Bun.which(tool);
		if (target === null) throw new Error(`${tool} is not on PATH`);
		symlinkSync(target, join(bin, tool));
	}
	symlinkSync(process.execPath, join(bin, "bun"));
	const env: Record<string, string> = { PATH: bin, HOME: home, OMP_STUB_CALLS: calls };
	if (omp.kind === "present") {
		writeFileSync(join(bin, "omp"), FAKE_OMP);
		chmodSync(join(bin, "omp"), 0o755);
		if (omp.list !== undefined) {
			writeFileSync(join(dir, "list.json"), omp.list);
			env.OMP_STUB_LIST = join(dir, "list.json");
		}
		if (omp.failInstall !== undefined) env.OMP_STUB_FAIL = omp.failInstall;
	}
	const result = Bun.spawnSync([script], { cwd, env, stdout: "pipe", stderr: "pipe" });
	return {
		code: result.exitCode,
		stdout: result.stdout.toString(),
		stderr: result.stderr.toString(),
		calls: existsSync(calls)
			? readFileSync(calls, "utf8")
					.split("\n")
					.filter((line) => line !== "")
			: [],
	};
}

function sections(stdout: string): ReadonlyMap<string, readonly string[]> {
	const found = new Map<string, string[]>();
	let current: string[] | undefined;
	for (const line of stdout.split("\n")) {
		const title = /^== (.+) ==$/.exec(line)?.[1];
		if (title !== undefined) {
			current = [];
			found.set(title, current);
		} else if (current !== undefined && line !== "" && line !== "(无)") current.push(line);
	}
	return found;
}

function section(report: ReadonlyMap<string, readonly string[]>, prefix: string): string[] {
	const entry = [...report].find(([title]) => title.startsWith(prefix));
	if (entry === undefined) throw new Error(`no section starting with ${prefix}`);
	return [...entry[1]].sort();
}

function packageName(spec: string): string {
	const bare = spec.split("#", 1)[0] ?? spec;
	if (bare.includes("://") || bare.startsWith("git@"))
		return (
			bare
				.replace(/\.git$/, "")
				.split("/")
				.at(-1) ?? bare
		);
	return /^(@?[^@]+)/.exec(bare)?.[1] ?? bare;
}

describe("install-plugins.sh with a fake omp on an isolated PATH", () => {
	const declared = declaredPlugins(ROOT);

	test("installs exactly the required entries the updater reads, in order, and none of the commented optional ones", () => {
		const run = runScript(INSTALL, SCRATCH, { kind: "present" });
		expect({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: "" });
		expect(run.calls).toEqual(declared.required.map((spec) => `install ${spec}`));
		expect(run.calls.filter((call) => declared.optional.some((spec) => call.endsWith(spec)))).toEqual([]);
	});

	test("stops at the first failing install and exits non-zero", () => {
		const [first] = declared.required;
		if (first === undefined) throw new Error("install-plugins.sh declares no required plugin");
		const run = runScript(INSTALL, SCRATCH, { kind: "present", failInstall: first });
		expect(run.code).not.toBe(0);
		expect(run.stderr).toContain(`install failed: ${first}`);
		expect(run.calls).toEqual([`install ${first}`]);
	});

	test("refuses to run without omp on PATH and installs nothing", () => {
		const run = runScript(INSTALL, SCRATCH, { kind: "absent" });
		expect({ code: run.code, stderr: run.stderr, calls: run.calls }).toEqual({ code: 1, stderr: "omp is required on PATH\n", calls: [] });
	});
});

describe("plugin-audit.sh against a synthetic install-plugins.sh history", () => {
	const first = pluginBlock(
		`'${FIXTURE}/alpha#release'`,
		`'${FIXTURE}/beta.git'`,
		`'${FIXTURE}/gamma#release'`,
		"'npm-delta@1.2.3'",
		`'${FIXTURE}/zeta#release'`,
	);
	const head = pluginBlock(
		`'${FIXTURE}/alpha#release'`,
		`'${FIXTURE}/beta.git'`,
		"'npm-delta@^2.0.0'",
		"'@scope/epsilon@1.0.0'",
		`# '${FIXTURE}/zeta#release'`,
	);
	const repo = historyOnBase(first, head);
	const recorded = { "beta-pkg": `${FIXTURE}/beta.git#release` };

	test("classifies by recorded package name across the history: missing, uninstall candidate, kept (an entry turned optional, a self-installed one) and synced", () => {
		const run = runScript(
			AUDIT,
			repo,
			{ kind: "present", list: installed("beta-pkg", "npm-delta", "gamma", "zeta", "user-own") },
			recorded,
		);
		expect({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: "" });
		const report = sections(run.stdout);
		expect(section(report, "脚本当前列表")).toEqual(["@scope/epsilon", "alpha", "beta-pkg", "npm-delta"]);
		expect(section(report, "脚本当前可选")).toEqual(["zeta"]);
		expect(section(report, "[安装]")).toEqual(["@scope/epsilon", "alpha"]);
		expect(section(report, "[卸载候选]")).toEqual(["gamma"]);
		expect(section(report, "[保留]")).toEqual(["user-own", "zeta"]);
		expect(section(report, "[已同步]")).toEqual(["beta-pkg", "npm-delta"]);
		const removed = section(report, "[仅供参考]");
		expect(removed).toContain("gamma");
		expect(removed.filter((name) => section(report, "脚本当前列表").includes(name))).toEqual([]);
	});

	test("with no plugin installed it still reports and succeeds, listing every current entry as missing", () => {
		const run = runScript(AUDIT, repo, { kind: "present", list: NO_PLUGINS }, recorded);
		expect({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: "" });
		const report = sections(run.stdout);
		expect(section(report, "已安装")).toEqual([]);
		expect(section(report, "[安装]")).toEqual(["@scope/epsilon", "alpha", "beta-pkg", "npm-delta"]);
		expect(section(report, "[卸载候选]")).toEqual([]);
	});

	test("a failing omp plugin list aborts without printing a report", () => {
		const run = runScript(AUDIT, repo, { kind: "present" }, recorded);
		expect(run.code).not.toBe(0);
		expect(run.stdout).not.toContain("==");
	});

	test("refuses to run without omp on PATH", () => {
		const run = runScript(AUDIT, repo, { kind: "absent" }, recorded);
		expect({ code: run.code, stderr: run.stderr, stdout: run.stdout }).toEqual({ code: 1, stderr: "omp 不在 PATH\n", stdout: "" });
	});
});

describe("plugin-audit.sh on the real install-plugins.sh and outside a usable history", () => {
	test("reads the real install-plugins.sh entries the way the updater does", () => {
		const repo = historyOnBase(readFileSync(INSTALL, "utf8"));
		const declared = declaredPlugins(ROOT);
		const run = runScript(AUDIT, repo, { kind: "present", list: NO_PLUGINS });
		expect({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: "" });
		const report = sections(run.stdout);
		expect(section(report, "脚本当前列表")).toEqual(declared.required.map(packageName).sort());
		expect(section(report, "脚本当前可选")).toEqual(declared.optional.map(packageName).sort());
	});

	test("refuses to run outside a git work tree", () => {
		const outside = mkdtempSync(join(SCRATCH, "plain-"));
		const run = runScript(AUDIT, outside, { kind: "present", list: NO_PLUGINS });
		expect({ code: run.code, stderr: run.stderr, stdout: run.stdout }).toEqual({
			code: 1,
			stderr: "需在 omp-config 仓库内运行\n",
			stdout: "",
		});
	});

	test("refuses to run when the base commit is not in the history", () => {
		const foreign = mkdtempSync(join(SCRATCH, "foreign-"));
		git(foreign, "init", "--quiet");
		writeFileSync(join(foreign, "install-plugins.sh"), pluginBlock(`'${FIXTURE}/alpha'`));
		git(foreign, "add", "install-plugins.sh");
		git(foreign, "commit", "--quiet", "--message", "foreign");
		const run = runScript(AUDIT, foreign, { kind: "present", list: NO_PLUGINS });
		expect({ code: run.code, stderr: run.stderr, stdout: run.stdout }).toEqual({
			code: 1,
			stderr: `基准提交 ${BASE} 不存在\n`,
			stdout: "",
		});
	});
});
