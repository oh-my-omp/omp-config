import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { reportSchema } from "./ast-top-level-child.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const CHILD = join(import.meta.dir, "ast-top-level-child.ts");

type Report = ReturnType<typeof reportSchema.parse>;
type Snapshot = Report["baseline"];
type SessionReport = Report["sessions"][number];

type ChildRun = { readonly exitCode: number; readonly stdout: string; readonly stderr: string };

async function runChild(scenario: string): Promise<ChildRun> {
	const home = mkdtempSync(join(tmpdir(), "ast-top-level-"));
	try {
		const child = Bun.spawn([process.execPath, CHILD, scenario], {
			cwd: REPO_ROOT,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: home,
				PI_CODING_AGENT_DIR: join(home, ".omp", "agent"),
				OMOMP_LANG: "en",
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		return { exitCode, stdout, stderr };
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

function once<T>(make: () => Promise<T>): () => Promise<T> {
	let cached: Promise<T> | undefined;
	return () => {
		cached ??= make();
		return cached;
	};
}

function sessionOf(report: Report, name: string): SessionReport {
	const found = report.sessions.find((candidate) => candidate.name === name);
	if (found === undefined) throw new Error(`child reported no session ${name}`);
	return found;
}

const TOOLS = ["ast_grep", "ast_edit"] as const;

type DegradedHost = { readonly kind: "frozen" } | { readonly kind: "ignoring"; readonly mounted: readonly (typeof TOOLS)[number][] };

function expectedPin(report: Report, host: DegradedHost): unknown {
	switch (host.kind) {
		case "frozen":
			return { kind: "rejected", error: report.hostWriteError };
		case "ignoring":
			return { kind: "ignored", mounted: host.mounted };
		default: {
			const unreachable: never = host;
			return unreachable;
		}
	}
}

function stillMounted(host: DegradedHost): { readonly astGrep: boolean; readonly astEdit: boolean } {
	switch (host.kind) {
		case "frozen":
			return { astGrep: true, astEdit: true };
		case "ignoring":
			return { astGrep: host.mounted.includes("ast_grep"), astEdit: host.mounted.includes("ast_edit") };
		default: {
			const unreachable: never = host;
			return unreachable;
		}
	}
}

function expectedEntries(report: Report, host: DegradedHost): Snapshot["entries"] {
	switch (host.kind) {
		case "frozen":
			return report.baseline.entries;
		case "ignoring":
			return [...report.baseline.entries, ...TOOLS.filter((name) => !host.mounted.includes(name)).map((name) => ({ name, value: true }))];
		default: {
			const unreachable: never = host;
			return unreachable;
		}
	}
}

function noticeFacts(report: Report, host: DegradedHost): { readonly contains: readonly string[]; readonly omits: readonly string[] } {
	switch (host.kind) {
		case "frozen":
			if (report.hostWriteError === null) throw new Error("the frozen host table accepted the write");
			return { contains: [report.hostWriteError], omits: [] };
		case "ignoring":
			return { contains: [host.mounted.join("/")], omits: TOOLS.filter((name) => !host.mounted.includes(name)) };
		default: {
			const unreachable: never = host;
			return unreachable;
		}
	}
}

function expectNoticeNamesFailure(report: Report, host: DegradedHost, message: string): void {
	const { contains, omits } = noticeFacts(report, host);
	for (const text of contains) expect(message).toContain(text);
	for (const text of omits) expect(message).not.toContain(text);
}

const HAN = /\p{Script=Han}/u;

async function reportOf(run: () => Promise<ChildRun>): Promise<Report> {
	const child = await run();
	expect(child.exitCode, child.stderr).toBe(0);
	return reportSchema.parse(JSON.parse(child.stdout));
}

const pristineRun = once(() => runChild("pristine"));
const pristine = () => reportOf(pristineRun);

const DEGRADED_SCENARIOS: readonly { readonly arg: string; readonly label: string; readonly host: DegradedHost }[] = [
	{ arg: "frozen", label: "the host table rejects the write", host: { kind: "frozen" } },
	{ arg: "ignore-both", label: "the host ignores a pin on both tools", host: { kind: "ignoring", mounted: ["ast_grep", "ast_edit"] } },
	{ arg: "ignore-edit", label: "the host ignores a pin on ast_edit only", host: { kind: "ignoring", mounted: ["ast_edit"] } },
];

const DEGRADED_HOSTS = DEGRADED_SCENARIOS.map((scenario) => {
	const childRun = once(() => runChild(scenario.arg));
	return { ...scenario, childRun, run: () => reportOf(childRun) };
});

beforeAll(async () => {
	await Promise.all([pristineRun(), ...DEGRADED_HOSTS.map(({ childRun }) => childRun())]);
}, 120_000);

describe("ast-top-level against the real host table, one child process per scenario", () => {
	describe("host pins on write", () => {
		test("before the extension loads the host mounts ast_grep and ast_edit as tool commands, and pins nothing for them", async () => {
			const { baseline } = await pristine();
			expect(baseline.mountable).toEqual({ astGrep: true, astEdit: true, astGrepEssential: false, todo: false, control: true });
			expect(baseline.entries.map((entry) => entry.name)).not.toContain("ast_grep");
			expect(baseline.entries.map((entry) => entry.name)).not.toContain("ast_edit");
		});

		test("importing the module leaves the host table untouched until the factory runs", async () => {
			const { baseline, imported } = await pristine();
			expect(imported).toEqual(baseline);
		});

		test("after the factory runs the host mounts neither ast_grep nor ast_edit", async () => {
			const report = await pristine();
			const first = sessionOf(report, "all-active-shuffled");
			expect(first.after.mountable.astGrep).toBe(false);
			expect(first.after.mountable.astEdit).toBe(false);
		});

		test("the pin adds exactly ast_grep then ast_edit as true and leaves every other tool's mounting alone", async () => {
			const report = await pristine();
			const first = sessionOf(report, "all-active-shuffled");
			expect(first.after.entries).toEqual([
				...report.baseline.entries,
				{ name: "ast_grep", value: true },
				{ name: "ast_edit", value: true },
			]);
			expect(first.after.mountable.control).toBe(report.baseline.mountable.control);
			expect(first.after.mountable.todo).toBe(report.baseline.mountable.todo);
			expect(first.after.mountable.astGrepEssential).toBe(report.baseline.mountable.astGrepEssential);
		});

		test("the factory only hooks session_start and logs nothing when the pin holds", async () => {
			const { sessions } = await pristine();
			for (const session of sessions) {
				expect(session.events).toEqual(["session_start"]);
				expect(session.factoryLogged).toEqual([]);
			}
		});

		test("running the factory again leaves the table exactly as the first run left it", async () => {
			const { sessions } = await pristine();
			const [first, ...rest] = sessions;
			if (first === undefined) throw new Error("child reported no sessions");
			expect(rest.length).toBeGreaterThan(0);
			for (const session of rest) expect(session.after).toEqual(first.after);
		});
	});

	describe("session_start while the pin holds", () => {
		test("re-applies active tools in canonical order: builtins in registry order, then the rest by code point", async () => {
			const session = sessionOf(await pristine(), "all-active-shuffled");
			expect(session.applied).toEqual([["read", "bash", "ast_grep", "ast_edit", "B_ext", "a_ext", "zz_ext"]]);
			expect(session.outcome).toEqual({ kind: "resolved" });
		});

		test("re-applies for a subagent session without UI too", async () => {
			const session = sessionOf(await pristine(), "subagent-headless");
			expect(session.applied).toEqual([["read", "ast_grep", "a_ext"]]);
		});

		test("re-applies when only ast_grep is active", async () => {
			expect(sessionOf(await pristine(), "only-ast-grep").applied).toEqual([["read", "ast_grep"]]);
		});

		test("re-applies when only ast_edit is active", async () => {
			expect(sessionOf(await pristine(), "only-ast-edit").applied).toEqual([["read", "ast_edit"]]);
		});

		test("leaves the active set alone when neither tool is active", async () => {
			expect(sessionOf(await pristine(), "neither").applied).toEqual([]);
		});

		test("shows no UI notice and logs nothing in a healthy session", async () => {
			const report = await pristine();
			for (const name of ["all-active-shuffled", "subagent-headless", "only-ast-grep", "only-ast-edit", "neither"]) {
				const session = sessionOf(report, name);
				expect(session.notices).toEqual([]);
				expect(session.sessionLogged).toEqual([]);
			}
		});

		test("an Error thrown while reading the active tools is logged with its message and does not reject the handler", async () => {
			const session = sessionOf(await pristine(), "active-tools-throw");
			expect(session.outcome).toEqual({ kind: "resolved" });
			expect(session.applied).toEqual([]);
			expect(session.sessionLogged.map((entry) => entry.meta)).toEqual([{ error: "active tools unavailable" }]);
		});

		test("a non-Error rejection from setActiveTools is logged as its string and does not reject the handler", async () => {
			const session = sessionOf(await pristine(), "apply-rejects-with-text");
			expect(session.outcome).toEqual({ kind: "resolved" });
			expect(session.applied).toEqual([["ast_grep"]]);
			expect(session.sessionLogged.map((entry) => entry.meta)).toEqual([{ error: "apply refused" }]);
		});
	});

	for (const { label, host, run } of DEGRADED_HOSTS) {
		describe(`when ${label}`, () => {
			test("the host still reflects exactly what its table accepted", async () => {
				const report = await run();
				const first = sessionOf(report, "main-ui-en");
				expect(first.after.entries).toEqual(expectedEntries(report, host));
				expect(first.after.mountable.astGrep).toBe(stillMounted(host).astGrep);
				expect(first.after.mountable.astEdit).toBe(stillMounted(host).astEdit);
				expect(first.after.mountable.control).toBe(report.baseline.mountable.control);
				expect(first.after.mountable.todo).toBe(report.baseline.mountable.todo);
			});

			test("the factory logs one warning carrying the pin outcome and still hooks only session_start", async () => {
				const report = await run();
				for (const session of report.sessions) {
					expect(session.events).toEqual(["session_start"]);
					expect(session.factoryLogged.map((entry) => entry.meta)).toEqual([{ pin: expectedPin(report, host) }]);
				}
			});

			test("a main session with UI gets one warning notice naming the failure, in English", async () => {
				const report = await run();
				const session = sessionOf(report, "main-ui-en");
				expect(session.notices).toHaveLength(1);
				const [notice] = session.notices;
				expect(notice?.level).toBe("warning");
				expect(notice?.message).not.toMatch(HAN);
				expectNoticeNamesFailure(report, host, notice?.message ?? "");
			});

			test("the notice switches to Chinese with OMOMP_LANG=zh and still names the failure", async () => {
				const report = await run();
				const session = sessionOf(report, "main-ui-zh");
				expect(session.notices).toHaveLength(1);
				const [notice] = session.notices;
				expect(notice?.level).toBe("warning");
				expect(notice?.message).toMatch(HAN);
				expectNoticeNamesFailure(report, host, notice?.message ?? "");
			});

			test("a headless main session and a subagent session with UI get no notice", async () => {
				const report = await run();
				expect(sessionOf(report, "main-headless").notices).toEqual([]);
				expect(sessionOf(report, "sub-ui").notices).toEqual([]);
			});

			test("session_start never re-applies the active tools", async () => {
				const { sessions } = await run();
				for (const session of sessions) expect(session.applied).toEqual([]);
			});

			test("a notify that throws is logged with its message and does not reject the handler", async () => {
				const session = sessionOf(await run(), "notify-throws");
				expect(session.outcome).toEqual({ kind: "resolved" });
				expect(session.sessionLogged.map((entry) => entry.meta)).toEqual([{ error: "notify broke" }]);
			});
		});
	}
});
