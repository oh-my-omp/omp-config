import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter, unquote } from "../agent/extensions/_shared/spec-files.ts";
import { convertLegacySystemReplacements } from "../agent/extensions/omp-config-autoupdate/legacy-system-replacements.ts";
import { isMapping } from "../agent/extensions/omp-config-autoupdate/merge.ts";
import { apply, host, pluginHostlessEnv, removeTemps, source, temp, UPDATER, writeTree } from "./updater-fixtures.ts";

afterAll(removeTemps);

describe("legacy model appendix fragments", () => {
	const missingSourceNotes = ["agent/config.yml: not in source, host copy left alone"];
	const extensionDir = "extensions/append-system-model";
	const legacyLocations = ["APPEND_SYSTEM_MODEL.md", `${extensionDir}/APPEND_SYSTEM_MODEL.md`];
	const first = `${extensionDir}/APPEND-SYSTEM-model-01.md`;
	const second = `${extensionDir}/APPEND-SYSTEM-model-02.md`;
	const old = [
		"---",
		String.raw`model: '^gpt-\d+\."x"/$'`,
		"---",
		"  Model-only body.  ",
		"",
		"---",
		'model: "(opus|o3)"',
		"provider: ^anthropic$",
		"---",
		"Both constraints.",
		"Second line.",
		"",
	].join("\n");
	const expected = [
		["---", "target: *", String.raw`model: "^gpt-\d+\."x"/$"`, "---", "Model-only body.", ""].join("\n"),
		["---", "target: *", 'model: "(opus|o3)"', 'provider: "^anthropic$"', "---", "Both constraints.", "Second line.", ""].join("\n"),
	];

	for (const legacy of legacyLocations) {
		test(`splits two legacy blocks at ${legacy}, preserving regex strings, scope and order`, async () => {
			const src = source();
			src.commit({ "agent/.keep": "" });
			const agentDir = temp("omp-model-split-");
			writeTree(agentDir, { [legacy]: old });
			const report = await apply(src.dir, agentDir);
			expect(report.errors).toEqual([]);
			expect(report.notes).toEqual([...missingSourceNotes]);
			expect(report.moved).toEqual([
				{ from: join(agentDir, legacy), to: join(agentDir, first) },
				{ from: join(agentDir, legacy), to: join(agentDir, second) },
			]);
			expect(report.restartNeeded).toBe(false);
			expect(existsSync(join(agentDir, legacy))).toBe(false);
			expect(host(agentDir, first)).toBe(expected[0]!);
			expect(host(agentDir, second)).toBe(expected[1]!);
			for (const [index, rel] of [first, second].entries()) {
				const parsed = parseFrontmatter(host(agentDir, rel));
				expect(parsed).not.toBeNull();
				expect(unquote(parsed!.fields.target!)).toBe("*");
				expect(unquote(parsed!.fields.model!)).toBe(index === 0 ? String.raw`^gpt-\d+\."x"/$` : "(opus|o3)");
				if (index === 1) expect(unquote(parsed!.fields.provider!)).toBe("^anthropic$");
				else expect(parsed!.fields.provider).toBeUndefined();
			}
			const again = await apply(src.dir, agentDir);
			expect(again.errors).toEqual([]);
			expect(again.moved).toEqual([]);
			expect(again.written).toEqual([]);
			expect(again.deleted).toEqual([]);
			expect(host(agentDir, first)).toBe(expected[0]!);
			expect(host(agentDir, second)).toBe(expected[1]!);
		});

		test(`CLI --check plans the split at ${legacy} without writing files or directories`, () => {
			const src = source();
			src.commit({ "agent/.keep": "" });
			const agentDir = temp("omp-model-check-");
			writeTree(agentDir, { [legacy]: old });
			const before = readdirSync(agentDir, { recursive: true }).sort();
			const command = [UPDATER, "apply", "--source", src.dir, "--agent-dir", agentDir, "--no-plugins", "--check"];
			const result = spawnSync(process.execPath, command, { encoding: "utf8", env: pluginHostlessEnv() });
			expect(result.status).toBe(0);
			expect(result.stderr).toBe("");
			expect(result.stdout).toBe(
				`would move: ${join(agentDir, legacy)} -> ${join(agentDir, first)}\n` +
					`would move: ${join(agentDir, legacy)} -> ${join(agentDir, second)}\n` +
					missingSourceNotes.map((note) => `note: ${note}\n`).join(""),
			);
			expect(readdirSync(agentDir, { recursive: true }).sort()).toEqual(before);
			expect(host(agentDir, legacy)).toBe(old);
			expect(existsSync(join(agentDir, first))).toBe(false);
			expect(existsSync(join(agentDir, second))).toBe(false);
			expect(existsSync(join(agentDir, ".omp-config-base"))).toBe(false);
		}, 60_000);

		test(`an occupied second fragment keeps all legacy blocks at ${legacy}`, async () => {
			const src = source();
			src.commit({ "agent/.keep": "" });
			const agentDir = temp("omp-model-collision-");
			writeTree(agentDir, { [legacy]: old, [second]: "host-owned fragment\n" });
			for (const check of [true, false]) {
				const report = await apply(src.dir, agentDir, check);
				expect(report.errors).toEqual([]);
				expect(report.moved).toEqual([]);
				expect(report.notes).toEqual([
					...missingSourceNotes,
					`${join(agentDir, legacy)} left in place: ${join(agentDir, second)} already exists`,
				]);
				expect(host(agentDir, legacy)).toBe(old);
				expect(existsSync(join(agentDir, first))).toBe(false);
				expect(host(agentDir, second)).toBe("host-owned fragment\n");
			}
		});

		test(`a malformed later block leaves the whole legacy file at ${legacy}`, async () => {
			const src = source();
			src.commit({ "agent/.keep": "" });
			const agentDir = temp("omp-model-invalid-");
			const malformed = old.replace('model: "(opus|o3)"', "unknown: opus");
			writeTree(agentDir, { [legacy]: malformed });
			for (const check of [true, false]) {
				const report = await apply(src.dir, agentDir, check);
				expect(report.errors).toEqual([]);
				expect(report.moved).toEqual([]);
				expect(report.notes).toEqual([
					...missingSourceNotes,
					`${join(agentDir, legacy)} left in place: cannot split APPEND_SYSTEM_MODEL.md: line 6: unknown header key \`unknown\` (allowed: model, provider)`,
				]);
				expect(host(agentDir, legacy)).toBe(malformed);
				expect(existsSync(join(agentDir, first))).toBe(false);
				expect(existsSync(join(agentDir, second))).toBe(false);
			}
		});
	}

	test("shipped APPEND-SYSTEM templates are managed without a restart; host fragments stay untouched", async () => {
		const src = source();
		const template = `${extensionDir}/APPEND-SYSTEM-decision-support.md`;
		const shipped = '---\ntarget: *\nmodel: "gpt"\n---\nRepo instructions.\n';
		src.commit({ [`agent/${template}`]: shipped });
		const agentDir = temp("omp-model-managed-");
		writeTree(agentDir, { [first]: expected[0]! });
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(report.written).toEqual([join(agentDir, template)]);
		expect(report.restartNeeded).toBe(false);
		expect(host(agentDir, template)).toBe(shipped);
		expect(host(agentDir, first)).toBe(expected[0]!);
		src.commit({ [`agent/${template}`]: `${shipped}Updated.\n` });
		const updated = await apply(src.dir, agentDir);
		expect(updated.errors).toEqual([]);
		expect(updated.written).toEqual([join(agentDir, template)]);
		expect(updated.restartNeeded).toBe(false);
		expect(host(agentDir, template)).toBe(`${shipped}Updated.\n`);
		expect(host(agentDir, first)).toBe(expected[0]!);
	});

	test("both legacy locations keep their files when numbered destinations overlap", async () => {
		const src = source();
		src.commit({ "agent/.keep": "" });
		const agentDir = temp("omp-model-overlap-");
		writeTree(agentDir, Object.fromEntries(legacyLocations.map((legacy) => [legacy, old])));
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(report.moved).toEqual([]);
		expect(report.notes).toEqual([
			...missingSourceNotes,
			`${join(agentDir, legacyLocations[0]!)} left in place: numbered fragment targets overlap with ${join(agentDir, legacyLocations[1]!)}`,
			`${join(agentDir, legacyLocations[1]!)} left in place: numbered fragment targets overlap with ${join(agentDir, legacyLocations[0]!)}`,
		]);
		for (const legacy of legacyLocations) expect(host(agentDir, legacy)).toBe(old);
		expect(existsSync(join(agentDir, first))).toBe(false);
		expect(existsSync(join(agentDir, second))).toBe(false);
	});

	test("a numbered fragment shipped by the source is not overwritten by host migration", async () => {
		const src = source();
		src.commit({ [`agent/${second}`]: "source fragment\n" });
		const agentDir = temp("omp-model-source-collision-");
		writeTree(agentDir, { APPEND_SYSTEM_MODEL: "unrelated\n", "APPEND_SYSTEM_MODEL.md": old });
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(report.moved).toEqual([]);
		expect(report.notes).toEqual([
			...missingSourceNotes,
			`${join(agentDir, "APPEND_SYSTEM_MODEL.md")} left in place: ${join(agentDir, second)} is a managed source file`,
		]);
		expect(host(agentDir, "APPEND_SYSTEM_MODEL.md")).toBe(old);
		expect(existsSync(join(agentDir, first))).toBe(false);
		expect(host(agentDir, second)).toBe("source fragment\n");
	});

	test("legacy symlinks are noted and app-managed legacy files are skipped", async () => {
		const src = source();
		src.commit({ "agent/.keep": "" });
		const agentDir = temp("omp-model-links-");
		writeTree(agentDir, { "backing.md": old });
		symlinkSync(join(agentDir, "backing.md"), join(agentDir, "APPEND_SYSTEM_MODEL.md"));
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(report.moved).toEqual([]);
		expect(report.notes).toEqual([
			...missingSourceNotes,
			`${join(agentDir, "APPEND_SYSTEM_MODEL.md")} is a symlink and was not moved; split it into ${join(agentDir, extensionDir)}/APPEND-SYSTEM-model-NN.md yourself`,
		]);
		expect(lstatSync(join(agentDir, "APPEND_SYSTEM_MODEL.md")).isSymbolicLink()).toBe(true);
		expect(host(agentDir, "backing.md")).toBe(old);
		expect(existsSync(join(agentDir, first))).toBe(false);
		const managedDir = temp("omp-model-app-managed-");
		const managed = `// @orca-managed-pi-extension\n${old}`;
		writeTree(managedDir, { "APPEND_SYSTEM_MODEL.md": managed });
		const skipped = await apply(src.dir, managedDir);
		expect(skipped.errors).toEqual([]);
		expect(skipped.skipped).toEqual([{ path: join(managedDir, "APPEND_SYSTEM_MODEL.md"), reason: "app-managed" }]);
		expect(host(managedDir, "APPEND_SYSTEM_MODEL.md")).toBe(managed);
	});

	test("BOM, CRLF and provider-only YAML blocks preserve their decoded regex", async () => {
		const src = source();
		src.commit({ "agent/.keep": "" });
		const agentDir = temp("omp-model-yaml-");
		writeTree(agentDir, { "APPEND_SYSTEM_MODEL.md": '\uFEFF\r\n--- \t\r\nprovider: "^anthropic\\\\d+$"\r\n---\r\nProvider only.\r\n' });
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(report.notes).toEqual([...missingSourceNotes]);
		expect(host(agentDir, first)).toBe('---\ntarget: *\nprovider: "^anthropic\\d+$"\n---\nProvider only.\n');
		const parsed = parseFrontmatter(host(agentDir, first));
		expect(unquote(parsed!.fields.provider!)).toBe(String.raw`^anthropic\d+$`);
		expect(parsed!.fields.model).toBeUndefined();
	});

	const invalidFiles = [
		{ text: "preamble\n---\nmodel: gpt\n---\nbody\n", reason: "line 1: content before the first `---` header" },
		{
			text: "---\nmodel: gpt\n",
			reason: "line 1: `---` opens a header that is never closed (a body cannot contain a bare `---` line)",
		},
		{ text: "---\n{}\n---\nbody\n", reason: "line 1: header must set `model` and/or `provider`" },
		{ text: "---\nmodel: 42\n---\nbody\n", reason: "line 1: `model` must be a non-empty regex string" },
		{ text: "---\nmodel: gpt\n---\n \n", reason: "line 1: block has an empty body" },
		{
			text: '---\nmodel: " gpt "\n---\nbody\n',
			reason: "line 1: `model` cannot be preserved in single-line fragment frontmatter",
		},
		{
			text: '---\nmodel: "gpt\\nnext"\n---\nbody\n',
			reason: "line 1: `model` cannot be preserved in single-line fragment frontmatter",
		},
	];
	for (const { text, reason } of invalidFiles) {
		test(`invalid legacy input is left untouched: ${reason}`, async () => {
			const src = source();
			src.commit({ "agent/.keep": "" });
			const agentDir = temp("omp-model-invalid-input-");
			writeTree(agentDir, { "APPEND_SYSTEM_MODEL.md": text });
			const report = await apply(src.dir, agentDir);
			expect(report.errors).toEqual([]);
			expect(report.moved).toEqual([]);
			expect(report.notes).toEqual([
				...missingSourceNotes,
				`${join(agentDir, "APPEND_SYSTEM_MODEL.md")} left in place: cannot split APPEND_SYSTEM_MODEL.md: ${reason}`,
			]);
			expect(host(agentDir, "APPEND_SYSTEM_MODEL.md")).toBe(text);
			expect(existsSync(join(agentDir, first))).toBe(false);
		});
	}
});

describe("earlier layouts", () => {
	test("an agent-root template moves to its directory copy only when unmodified; a customized one stays with a note", async () => {
		const src = source();
		const shipped = "---\ntarget: *\n---\nShipped.\n";
		src.commit({
			"agent/extensions/user-prompt-inject/PROMPT-INJECT-a.md": shipped,
			"agent/extensions/user-prompt-inject/PROMPT-INJECT-b.md": shipped,
		});
		const agentDir = temp("omp-template-relocation-");
		const custom = "---\ntarget: *\n---\nMachine edit.\n";
		writeTree(agentDir, { "PROMPT-INJECT-a.md": shipped, "PROMPT-INJECT-b.md": custom });
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(existsSync(join(agentDir, "PROMPT-INJECT-a.md"))).toBe(false);
		expect(host(agentDir, "PROMPT-INJECT-b.md")).toBe(custom);
		expect(report.notes.some((entry) => entry.startsWith(`${join(agentDir, "PROMPT-INJECT-b.md")} left in place`))).toBe(true);
		expect(host(agentDir, "extensions/user-prompt-inject/PROMPT-INJECT-b.md")).toBe(shipped);
	});
});

describe("legacy system replacement rule files", () => {
	const ruleRel = "extensions-last/system-prompt-replace/REPLACE-SYSTEM-default.yml";
	const repoRuleRel = `agent/${ruleRel}`;
	const repoRoot = join(import.meta.dir, "..");
	const fixture = (name: string): string => readFileSync(join(import.meta.dir, "fixtures/legacy-system-replacements", name), "utf8");
	const beforeMigration = fixture("omomp-6a5def29.yml");
	const originalRoot: unknown = Bun.YAML.parse(beforeMigration);
	if (!isMapping(originalRoot) || !isMapping(originalRoot["system-prompt-replace"])) throw new Error("missing legacy fixture");
	const section = originalRoot["system-prompt-replace"];
	if (!Array.isArray(section.replacements)) throw new Error("missing replacement fixtures");
	const originalRules: unknown[] = section.replacements;
	const modelEra = fixture("omomp-8df685b.yml");
	const modelEraRoot: unknown = Bun.YAML.parse(modelEra);
	if (!isMapping(modelEraRoot) || !isMapping(modelEraRoot["system-prompt-replace"])) throw new Error("missing model-era fixture");
	const modelEraSection = modelEraRoot["system-prompt-replace"];
	if (!Array.isArray(modelEraSection.replacements)) throw new Error("missing model-era rules");
	const modelEraRules: unknown[] = modelEraSection.replacements;
	const shipped = readFileSync(join(repoRoot, repoRuleRel), "utf8");
	const migratedRules = fixture("REPLACE-SYSTEM-default-2428f5f.yml");
	const prefix = "# Host formatting stays intact.\nhost-only:\n  exact: 'keep these quotes' # and this comment\n";
	const suffix = "# Next section comment.\nother-host:\n  enabled: true\n";
	const oldOmomp = (value: unknown): string => `${prefix}system-prompt-replace:\n  ${JSON.stringify(value)}\n${suffix}`;
	const converted = (value: unknown): string => {
		const result = convertLegacySystemReplacements(value);
		if (result.kind !== "ok") throw new Error(result.reason);
		return result.text;
	};
	const migrationSource = () => {
		const src = source();
		src.commit({ "agent/omomp.yml": beforeMigration });
		src.commit({ "agent/omomp.yml": "{}\n", [repoRuleRel]: migratedRules });
		src.commit({ [repoRuleRel]: shipped });
		return src;
	};
	const migrationHost = (value: unknown, accepted: unknown = section, unknown: string[][] = []): string => {
		const agentDir = temp("omp-replacement-migration-");
		writeTree(agentDir, {
			"omomp.yml": oldOmomp(value),
			".omp-config-base/state.json": JSON.stringify({
				version: 1,
				unknownPlain: [],
				structured: {
					"agent/omomp.yml": {
						value: { "system-prompt-replace": accepted },
						unknown,
					},
				},
			}),
		});
		return agentDir;
	};
	const snapshot = (dir: string): Record<string, string> =>
		Object.fromEntries(
			readdirSync(dir, { recursive: true })
				.map(String)
				.map((rel) => [rel, lstatSync(join(dir, rel)).isFile() ? host(dir, rel) : "<directory>"]),
		);
	const note = (reason: string): string =>
		`system-prompt-replace migration left in place: ${reason}; move the section to REPLACE-SYSTEM-*.yml by hand`;

	test("starting HEAD section converts byte-for-byte to the rule file the migration shipped", () => {
		expect(converted(section)).toBe(migratedRules);
		expect(existsSync(join(repoRoot, "agent/omomp.yml"))).toBe(false);
	});

	test("converter preserves multiline strings, spaces, quotes, backticks, regex substitutions and scope exactly", () => {
		const strings = [
			"",
			"a\nb",
			" a\n b \n",
			"a\n\n",
			"\n",
			"\n\n",
			"line \ntrailing  ",
			"`x` \"$1\" '$&' \\",
			"a\rb",
			"\u0085\u2028\u2029",
			"\0\t",
		];
		for (const replace of strings) {
			const legacy = {
				replacements: [
					{ literal: 'literal `\nquoted" ', replace, scope: "all" },
					{ regex: "(x)\\n", replace, scope: "sub" },
					{ literal: "no scope", replace },
				],
			};
			const text = converted(legacy);
			expect(Bun.YAML.parse(text)).toEqual([
				{ literal: 'literal `\nquoted" ', replace, mode: "full" },
				{ regex: "(x)\\n", replace, target: "subagents", mode: "full" },
				{ literal: "no scope", replace, mode: "full" },
			]);
			expect(converted(legacy)).toBe(text);
		}
		expect(converted({ replacements: [] })).toBe("[]\n");
		expect(converted({ replacements: [{ literal: "x", replace: "a\nb" }] })).toContain("replace: |2-\n");
	});

	test("converter rejects malformed legacy rules rather than dropping fields", () => {
		for (const value of [
			null,
			{ replacements: [], extra: true },
			{ replacements: "wrong" },
			{ replacements: [null] },
			{ replacements: [{ literal: "x", regex: "x", replace: "" }] },
			{ replacements: [{ literal: "", replace: "" }] },
			{ replacements: [{ regex: "(", replace: "" }] },
			{ replacements: [{ literal: "x", replace: 1 }] },
			{ replacements: [{ literal: "x", replace: "", scope: "other" }] },
			{ replacements: [{ literal: "x", replace: "", model: 1 }] },
			{ replacements: [{ literal: "x", replace: "", model: "(" }] },
			{ replacements: [{ literal: "x", replace: "", unknown: true }] },
		])
			expect(convertLegacySystemReplacements(value).kind).toBe("invalid");
	});

	test("unchanged host section becomes the shipped template without conflicts, preserves neighbors and cleans old bases", async () => {
		const src = migrationSource();
		const agentDir = migrationHost(section);
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(report.conflicts).toEqual([]);
		expect(report.written).toEqual([join(agentDir, ruleRel), join(agentDir, "omomp.yml")]);
		expect(report.deleted).toEqual([]);
		expect(report.restartNeeded).toBe(false);
		expect(host(agentDir, ruleRel)).toBe(shipped);
		expect(host(agentDir, "omomp.yml")).toBe(prefix + suffix);
		const base: unknown = JSON.parse(host(agentDir, ".omp-config-base/state.json"));
		expect(isMapping(base) && isMapping(base.structured) && base.structured["agent/omomp.yml"]).toEqual({ value: {}, unknown: [] });
		const before = snapshot(agentDir);
		const again = await apply(src.dir, agentDir);
		expect(again.errors).toEqual([]);
		expect(again.conflicts).toEqual([]);
		expect(again.written).toEqual([]);
		expect(again.deleted).toEqual([]);
		expect(snapshot(agentDir)).toEqual(before);
	});

	for (const authority of ["recorded base", "committed history"] as const) {
		test(`unmodified 8df685b-era section follows ${authority} to the shipped default without conversion and stays idempotent`, async () => {
			const src = migrationSource();
			src.commit({ "agent/omomp.yml": modelEra });
			src.commit({ "agent/omomp.yml": "{}\n" });
			const agentDir =
				authority === "recorded base" ? migrationHost(modelEraSection, modelEraSection) : temp("omp-replacement-historical-");
			if (authority === "committed history") writeTree(agentDir, { "omomp.yml": oldOmomp(modelEraSection) });
			expect(converted(modelEraSection)).not.toBe(shipped);
			const env = pluginHostlessEnv();
			const command = [UPDATER, "apply", "--source", src.dir, "--agent-dir", agentDir, "--no-plugins"];
			const result = spawnSync(process.execPath, [...command, "--json"], { encoding: "utf8", env });
			expect(result.status).toBe(0);
			expect(result.stderr).toBe("");
			const report: unknown = JSON.parse(result.stdout);
			expect(report).toEqual({
				written: [join(agentDir, ruleRel), join(agentDir, "omomp.yml")],
				moved: [],
				deleted: [],
				skipped: [],
				errors: [],
				pluginErrors: [],
				notes: ["agent/config.yml: not in source, host copy left alone"],
				pluginsInstalled: [],
				pluginsUpgraded: [],
				pluginsMissing: [],
				pluginChanges: [],
				conflicts: [],
				overwritten: [],
				restartNeeded: false,
			});
			expect(host(agentDir, ruleRel)).toBe(shipped);
			expect(host(agentDir, "omomp.yml")).toBe(prefix + suffix);
			const before = snapshot(agentDir);
			const again = await apply(src.dir, agentDir);
			expect(again.errors).toEqual([]);
			expect(again.conflicts).toEqual([]);
			expect(again.written).toEqual([]);
			expect(again.deleted).toEqual([]);
			expect(snapshot(agentDir)).toEqual(before);
			const cliAgain = spawnSync(process.execPath, command, { encoding: "utf8", env });
			expect(cliAgain.status).toBe(0);
			expect(cliAgain.stdout).toBe("note: agent/config.yml: not in source, host copy left alone\nno file changes\n");
			expect(snapshot(agentDir)).toEqual(before);
		}, 60_000);
	}

	test("recorded base takes precedence over matching committed history", async () => {
		const src = migrationSource();
		src.commit({ "agent/omomp.yml": modelEra });
		src.commit({ "agent/omomp.yml": "{}\n" });
		const agentDir = migrationHost(modelEraSection);
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(report.conflicts.map((conflict) => [conflict.kind, conflict.rel, conflict.reason])).toEqual([
			["file", repoRuleRel, "unknown-base"],
		]);
		expect(host(agentDir, ruleRel)).toBe(converted(modelEraSection));
		expect(host(agentDir, "omomp.yml")).toBe(prefix + suffix);
	});

	test("unknown paths under a recorded section do not authorize discarding host rules", async () => {
		const src = migrationSource();
		const agentDir = migrationHost(modelEraSection, modelEraSection, [["system-prompt-replace", "replacements"]]);
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(report.conflicts.map((conflict) => [conflict.kind, conflict.rel, conflict.reason])).toEqual([
			["file", repoRuleRel, "unknown-base"],
		]);
		expect(host(agentDir, ruleRel)).toBe(converted(modelEraSection));
	});

	test("accepted obsolete rule data is removed without converter validation", async () => {
		const src = migrationSource();
		const accepted = { replacements: [{ obsolete: true }] };
		const agentDir = migrationHost(accepted, accepted);
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(report.conflicts).toEqual([]);
		expect(host(agentDir, ruleRel)).toBe(shipped);
		expect(host(agentDir, "omomp.yml")).toBe(prefix + suffix);
	});

	test("customized model-conditioned section emits its model condition and preserves host order", async () => {
		const src = migrationSource();
		const customRules = [{ literal: "HOST first", replace: "custom" }, ...modelEraRules];
		const customSection = { replacements: customRules };
		const agentDir = migrationHost(customSection, modelEraSection);
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(report.conflicts.map((conflict) => [conflict.kind, conflict.rel, conflict.reason])).toEqual([
			["file", repoRuleRel, "unknown-base"],
		]);
		const text = host(agentDir, ruleRel);
		expect(text).toBe(converted(customSection));
		expect(text).toContain('  model: "^claude-opus-5-5$"\n');
		const parsed: unknown = Bun.YAML.parse(text);
		expect(Array.isArray(parsed) && parsed[0]).toEqual({ literal: "HOST first", replace: "custom", mode: "full" });
		expect(Array.isArray(parsed) && parsed.at(-1)).toEqual({
			regex: "\\n*# Mandatory decision support\\n\\n[^\\n]+\\n\\n[^\\n]+",
			replace: "",
			model: "^claude-opus-5-5$",
			mode: "full",
		});
		expect(host(agentDir, "omomp.yml")).toBe(prefix + suffix);
		const before = snapshot(agentDir);
		const again = await apply(src.dir, agentDir);
		expect(again.errors).toEqual([]);
		expect(again.conflicts).toEqual(report.conflicts);
		expect(again.written).toEqual([]);
		expect(snapshot(agentDir)).toEqual(before);
	});

	test.each([
		["a model regex that does not compile", { literal: "x", replace: "", model: "(" }, "replacement 1: model regex is invalid"],
		["a replacement that is not a string", { literal: "x", replace: 5 }, "replacement 1: replace must be a string"],
	])("a customized section with %s is retained with a note and no rule file is installed", async (_name, rule, reason) => {
		const src = migrationSource();
		const customSection = { replacements: [rule] };
		const agentDir = migrationHost(customSection);
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(report.notes).toContain(note(reason));
		expect(host(agentDir, "omomp.yml")).toBe(oldOmomp(customSection));
		expect(existsSync(join(agentDir, ruleRel))).toBe(false);
		expect(report.written).toEqual([]);
		expect(report.conflicts).toEqual([]);
	});

	test("an empty legacy model regex matched every model and converts to a rule without a model condition", () => {
		const text = converted({ replacements: [{ literal: "x", replace: "y", model: "" }] });
		expect(Bun.YAML.parse(text)).toEqual([{ literal: "x", replace: "y", mode: "full" }]);
	});

	const modifiedRules = originalRules.map((rule, index) =>
		index === 1 && isMapping(rule) ? { ...rule, replace: "HOST replacement `$1`" } : rule,
	);
	const customizations = [
		{ name: "added", rules: [...originalRules, { literal: "HOST added", replace: "extra", scope: "sub" }] },
		{ name: "modified", rules: modifiedRules },
		{ name: "deleted", rules: originalRules.slice(1) },
	];
	for (const { name, rules } of customizations) {
		test(`${name} host rule remains in host order, conflicts only as a file and is not duplicated by the shipped rules`, async () => {
			const src = migrationSource();
			const legacy = { replacements: rules };
			const agentDir = migrationHost(legacy);
			const report = await apply(src.dir, agentDir);
			expect(report.errors).toEqual([]);
			expect(report.conflicts.map((conflict) => [conflict.kind, conflict.rel, conflict.reason])).toEqual([
				["file", repoRuleRel, "unknown-base"],
			]);
			expect(host(agentDir, ruleRel)).toBe(converted(legacy));
			expect(Bun.YAML.parse(host(agentDir, ruleRel))).toHaveLength(rules.length);
			expect(host(agentDir, "omomp.yml")).toBe(prefix + suffix);
			const before = snapshot(agentDir);
			const again = await apply(src.dir, agentDir);
			expect(again.errors).toEqual([]);
			expect(again.conflicts).toEqual(report.conflicts);
			expect(again.written).toEqual([]);
			expect(again.deleted).toEqual([]);
			expect(snapshot(agentDir)).toEqual(before);
		});
	}

	for (const legacy of ["system-prompt-replace.json", "extensions-last/system-prompt-replace/system-prompt-replace.json"]) {
		test(`standalone ${legacy} converts without recreating the old section`, async () => {
			const src = migrationSource();
			const agentDir = temp("omp-replacement-json-");
			writeTree(agentDir, { [legacy]: JSON.stringify(section) });
			const report = await apply(src.dir, agentDir);
			expect(report.errors).toEqual([]);
			expect(report.conflicts).toEqual([]);
			expect(host(agentDir, ruleRel)).toBe(shipped);
			expect(existsSync(join(agentDir, "omomp.yml"))).toBe(false);
			expect(report.deleted).toEqual([join(agentDir, legacy)]);
		});

		for (const authority of ["recorded base", "committed history"] as const) {
			test(`standalone ${legacy} accepted by ${authority} installs current shipped rules instead of obsolete defaults`, async () => {
				const src = migrationSource();
				const agentDir = temp("omp-replacement-json-accepted-");
				writeTree(agentDir, { [legacy]: JSON.stringify(modelEraSection) });
				if (authority === "recorded base")
					writeTree(agentDir, {
						".omp-config-base/state.json": JSON.stringify({
							version: 1,
							unknownPlain: [],
							structured: { [`agent/${legacy}`]: { value: modelEraSection, unknown: [] } },
						}),
					});
				else {
					src.commit({ [`agent/${legacy}`]: JSON.stringify(modelEraSection) });
					src.commit({ [`agent/${legacy}`]: null });
				}
				const report = await apply(src.dir, agentDir);
				expect(report.errors).toEqual([]);
				expect(report.conflicts).toEqual([]);
				expect(report.deleted).toEqual([join(agentDir, legacy)]);
				expect(host(agentDir, ruleRel)).toBe(shipped);
			});
		}
	}

	test("occupied destination leaves both authorities and legacy JSON untouched with a note", async () => {
		const src = migrationSource();
		const agentDir = migrationHost(section);
		writeTree(agentDir, { [ruleRel]: "[]\n", "system-prompt-replace.json": JSON.stringify(section) });
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(report.notes).toContain(note(`${join(agentDir, ruleRel)} already exists`));
		expect(host(agentDir, ruleRel)).toBe("[]\n");
		expect(host(agentDir, "omomp.yml")).toBe(oldOmomp(section));
		expect(host(agentDir, "system-prompt-replace.json")).toBe(JSON.stringify(section));
		expect(report.written).toEqual([]);
		expect(report.deleted).toEqual([]);
	});

	for (const legacy of [
		["system-prompt-replace.json"],
		["extensions-last/system-prompt-replace/system-prompt-replace.json"],
		["extensions-last/system-prompt-replace/system-prompt-replace.json", "system-prompt-replace.json"],
	]) {
		test(`section coexisting with legacy JSON at ${legacy.join(" and ")} blocks with a note naming every file`, async () => {
			const src = migrationSource();
			const agentDir = migrationHost(section);
			writeTree(agentDir, Object.fromEntries(legacy.map((rel) => [rel, JSON.stringify(section)])));
			const before = snapshot(agentDir);
			const report = await apply(src.dir, agentDir);
			expect(report.errors).toEqual([]);
			expect(report.notes).toContain(
				note(
					`the section and legacy JSON coexist: ${[join(agentDir, "omomp.yml"), ...legacy.map((rel) => join(agentDir, rel))].join(", ")}`,
				),
			);
			expect(report.written).toEqual([]);
			expect(report.deleted).toEqual([]);
			expect(snapshot(agentDir)).toEqual(before);
			expect(existsSync(join(agentDir, ruleRel))).toBe(false);
		});
	}

	test("ambiguous YAML section layout is retained with a note", async () => {
		const src = migrationSource();
		const agentDir = temp("omp-replacement-ambiguous-");
		const text = JSON.stringify({ "system-prompt-replace": section, other: true });
		writeTree(agentDir, { "omomp.yml": text });
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(report.notes).toContain(note("system-prompt-replace is not one direct top-level YAML block"));
		expect(host(agentDir, "omomp.yml")).toBe(text);
		expect(existsSync(join(agentDir, ruleRel))).toBe(false);
	});

	for (const filename of ["omomp.yaml", "omomp.json", "omomp.toml"]) {
		test(`${filename} requires manual migration and is never rewritten`, async () => {
			const src = migrationSource();
			const agentDir = temp("omp-replacement-format-");
			const text = filename.endsWith(".json")
				? JSON.stringify({ "system-prompt-replace": section })
				: filename.endsWith(".toml")
					? "[system-prompt-replace]\nreplacements = []\n"
					: oldOmomp(section);
			writeTree(agentDir, { [filename]: text });
			const report = await apply(src.dir, agentDir);
			expect(report.errors).toEqual([]);
			expect(report.notes).toContain(note(`unsupported or ambiguous omomp files: ${join(agentDir, filename)}`));
			expect(host(agentDir, filename)).toBe(text);
			expect(existsSync(join(agentDir, "omomp.yml"))).toBe(false);
			expect(existsSync(join(agentDir, ruleRel))).toBe(false);
		});

		test(`${filename} without legacy replacements does not block the shipped default`, async () => {
			const src = migrationSource();
			const agentDir = temp("omp-replacement-unrelated-");
			const text = filename.endsWith(".json") ? '{"other":true}\n' : filename.endsWith(".toml") ? "other = true\n" : "other: true\n";
			writeTree(agentDir, { [filename]: text });
			const report = await apply(src.dir, agentDir);
			expect(report.errors).toEqual([]);
			expect(report.notes.filter((entry) => entry.startsWith("system-prompt-replace migration"))).toEqual([]);
			expect(host(agentDir, filename)).toBe(text);
			expect(host(agentDir, ruleRel)).toBe(shipped);
		});

		test(`unparsable ${filename} is never rewritten or accompanied by a default`, async () => {
			const src = migrationSource();
			const agentDir = temp("omp-replacement-unparsable-");
			writeTree(agentDir, { [filename]: "[[[" });
			const report = await apply(src.dir, agentDir);
			expect(report.errors).toEqual([]);
			expect(
				report.notes.some((entry) => entry.startsWith(`system-prompt-replace migration left in place: ${join(agentDir, filename)}:`)),
			).toBe(true);
			expect(host(agentDir, filename)).toBe("[[[");
			expect(existsSync(join(agentDir, ruleRel))).toBe(false);
		});
	}

	test("multiple omomp files remain untouched with a note naming each", async () => {
		const src = migrationSource();
		const agentDir = migrationHost(section);
		writeTree(agentDir, { "omomp.yaml": oldOmomp(section) });
		const before = snapshot(agentDir);
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(report.notes).toContain(
			note(`unsupported or ambiguous omomp files: ${join(agentDir, "omomp.yml")}, ${join(agentDir, "omomp.yaml")}`),
		);
		expect(snapshot(agentDir)).toEqual(before);
	});

	test("multiple unrelated omomp files do not block the shipped default", async () => {
		const src = migrationSource();
		const agentDir = temp("omp-replacement-unrelated-many-");
		writeTree(agentDir, { "omomp.yml": "other: true\n", "omomp.yaml": "another: true\n" });
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(report.notes.filter((entry) => entry.startsWith("system-prompt-replace migration"))).toEqual([]);
		expect(host(agentDir, ruleRel)).toBe(shipped);
	});

	test("malformed standalone JSON is left in place with a note", async () => {
		const src = migrationSource();
		const agentDir = temp("omp-replacement-bad-json-");
		writeTree(agentDir, { "system-prompt-replace.json": "not JSON\n" });
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(
			report.notes.some((entry) => entry.startsWith("system-prompt-replace migration left in place: agent/system-prompt-replace.json:")),
		).toBe(true);
		expect(host(agentDir, "system-prompt-replace.json")).toBe("not JSON\n");
		expect(existsSync(join(agentDir, ruleRel))).toBe(false);
	});

	test("app-managed standalone JSON blocks the migration and stays in place", async () => {
		const src = migrationSource();
		const agentDir = temp("omp-replacement-app-json-");
		const managed = JSON.stringify({ ...section, note: ["marker:", "_otty"].join(" ") });
		writeTree(agentDir, { "system-prompt-replace.json": managed });
		const report = await apply(src.dir, agentDir);
		expect(report.errors).toEqual([]);
		expect(report.notes).toContain(note(`${join(agentDir, "system-prompt-replace.json")} is app-managed`));
		expect(host(agentDir, "system-prompt-replace.json")).toBe(managed);
		expect(existsSync(join(agentDir, ruleRel))).toBe(false);
	});

	test("check on a customized section without a base projects one file conflict and creates nothing", async () => {
		const src = migrationSource();
		const agentDir = temp("omp-replacement-custom-check-");
		writeTree(agentDir, { "omomp.yml": oldOmomp({ replacements: modifiedRules }) });
		const before = snapshot(agentDir);
		const report = await apply(src.dir, agentDir, true);
		expect(report.errors).toEqual([]);
		expect(report.conflicts.map((conflict) => [conflict.kind, conflict.rel, conflict.reason])).toEqual([
			["file", repoRuleRel, "unknown-base"],
		]);
		expect(report.written).toEqual([join(agentDir, ruleRel), join(agentDir, "omomp.yml")]);
		expect(snapshot(agentDir)).toEqual(before);
		expect(existsSync(join(agentDir, ".omp-config-base"))).toBe(false);
	});

	test("CLI --check plans conversion and cleanup without writing files, directories or base records", () => {
		const src = migrationSource();
		const agentDir = migrationHost(section);
		const before = snapshot(agentDir);
		const command = [UPDATER, "apply", "--source", src.dir, "--agent-dir", agentDir, "--no-plugins", "--check"];
		const result = spawnSync(process.execPath, command, { encoding: "utf8", env: pluginHostlessEnv() });
		expect(result.status).toBe(0);
		expect(result.stderr).toBe("");
		expect(result.stdout).toContain(`would write: ${join(agentDir, ruleRel)}\n`);
		expect(result.stdout).toContain(`would write: ${join(agentDir, "omomp.yml")}\n`);
		expect(snapshot(agentDir)).toEqual(before);
	}, 60_000);

	test("section-only omomp remains a valid empty mapping after conversion", async () => {
		const src = migrationSource();
		const agentDir = temp("omp-replacement-empty-");
		writeTree(agentDir, { "omomp.yml": `system-prompt-replace:\n  ${JSON.stringify(section)}\n` });
		expect((await apply(src.dir, agentDir)).errors).toEqual([]);
		expect(host(agentDir, "omomp.yml")).toBe("{}\n");
		expect((await apply(src.dir, agentDir)).notes).not.toContain(note("section must contain only a replacements array"));
	});
});
