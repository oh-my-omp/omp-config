import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ApplyReport, applySnapshot } from "../agent/extensions/omp-config-autoupdate/omp-config-update.ts";

export type Tree = Record<string, string | null>;

export type Source = { readonly dir: string; commit(files: Tree): void };

export const UPDATER = join(import.meta.dir, "../agent/extensions/omp-config-autoupdate/omp-config-update.ts");

export const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@t",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@t",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
};

const roots: string[] = [];

export function temp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

export function removeTemps(): void {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function git(cwd: string, ...args: string[]): void {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
	if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
}

export function writeTree(root: string, files: Tree): void {
	for (const [rel, text] of Object.entries(files)) {
		const path = join(root, rel);
		if (text === null) rmSync(path, { force: true });
		else {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, text);
		}
	}
}

export function source(): Source {
	const dir = temp("omp-src-");
	git(dir, "init", "-q");
	return {
		dir,
		commit: (files) => {
			writeTree(dir, files);
			git(dir, "add", "-A");
			git(dir, "commit", "-q", "--allow-empty", "-m", "snapshot");
		},
	};
}

export function apply(src: string, agentDir: string, check = false): Promise<ApplyReport> {
	return applySnapshot({ source: src, agentDir, previousCommit: undefined, check, plugins: false });
}

export function host(agentDir: string, rel: string): string {
	return readFileSync(join(agentDir, rel), "utf8");
}

const GIT = Bun.which("git");

export function pluginHostlessEnv(): NodeJS.ProcessEnv {
	if (GIT === null) throw new Error("git is not on PATH");
	const bin = temp("omp-hostless-bin-");
	symlinkSync(GIT, join(bin, "git"));
	return { ...process.env, HOME: temp("omp-home-"), PATH: bin };
}

export function resolveIds(src: string, agentDir: string, ids: readonly string[]): string {
	const result = spawnSync(process.execPath, [UPDATER, "resolve", "--source", src, "--agent-dir", agentDir, ...ids], {
		encoding: "utf8",
		env: pluginHostlessEnv(),
	});
	if (result.status !== 0) throw new Error(`resolve failed: ${result.stdout}${result.stderr}`);
	return result.stdout;
}
