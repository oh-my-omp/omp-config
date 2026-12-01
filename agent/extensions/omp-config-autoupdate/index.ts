import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, z } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { errorText } from "../_shared/errors.ts";
import { tr } from "../_shared/i18n.ts";
import { defineSettings, readSettings, writeSetting } from "../_shared/plugin-settings.ts";
import { applyCompactionRules, planCompactionRules, RULES_FILE } from "./compaction-rules.ts";
import { type Kept, parseManifest } from "./omomp-migration.ts";
import { migrateProject, planProject } from "./project-migration.ts";

const SCRIPT = "omp-config-update.ts";
const REPORT_TYPE = "omp-config-update";

type ConflictMode = "notify" | "agent";

type Switch =
	| { readonly kind: "on"; readonly conflicts: ConflictMode }
	| { readonly kind: "off"; readonly conflicts: ConflictMode }
	| { readonly kind: "invalid"; readonly reason: string };

const switchSchema = z.object({ enabled: z.boolean(), conflicts: z.enum(["notify", "agent"]), exclude: z.string() }).strict();
const switchSection = defineSettings(import.meta.dir, switchSchema);

const switchLocation = (): string => `/settings → Plugins → omp-config (${switchSection.id}.*)`;

async function readSwitch(): Promise<Switch> {
	const loaded = await readSettings(switchSection, { kind: "machine" });
	switch (loaded.kind) {
		case "ok":
			return loaded.value.enabled ? { kind: "on", conflicts: loaded.value.conflicts } : { kind: "off", conflicts: loaded.value.conflicts };
		case "invalid":
			return { kind: "invalid", reason: loaded.reason };
		default: {
			const exhaustive: never = loaded;
			return exhaustive;
		}
	}
}

const pluginChangeSchema = z.object({ spec: z.string(), name: z.string(), from: z.string().nullable(), to: z.string().nullable() });
type PluginChange = z.infer<typeof pluginChangeSchema>;

const conflictSchema = z.union([
	z.object({ kind: z.literal("file"), id: z.string(), rel: z.string(), target: z.string(), reason: z.string() }),
	z.object({ kind: z.literal("key"), id: z.string(), rel: z.string(), target: z.string(), path: z.array(z.string()), reason: z.string() }),
]);
type Conflict = z.infer<typeof conflictSchema>;

const conflictScanSchema = z.union([
	z.object({ kind: z.literal("scanned"), conflicts: z.array(conflictSchema) }),
	z.object({ kind: z.literal("failed"), error: z.string() }),
]);

const applyReportSchema = z.object({
	written: z.array(z.string()),
	moved: z.array(z.object({ from: z.string(), to: z.string() })),
	deleted: z.array(z.string()),
	skipped: z.array(z.object({ path: z.string(), reason: z.string() })),
	errors: z.array(z.string()),
	pluginErrors: z.array(z.string()).default(() => []),
	notes: z.array(z.string()),
	pluginsInstalled: z.array(z.string()),
	pluginsUpgraded: z.array(z.string()).default(() => []),
	pluginsMissing: z.array(z.string()),
	pluginChanges: z.array(pluginChangeSchema).default(() => []),
	conflicts: z.array(conflictSchema).default(() => []),
	overwritten: z.array(z.string()).default(() => []),
	restartNeeded: z.boolean(),
});

const pluginRefreshSchema = z.object({
	installed: z.array(z.string()),
	upgraded: z.array(z.string()),
	errors: z.array(z.string()),
	changes: z.array(pluginChangeSchema).default(() => []),
	notes: z.array(z.string()).default(() => []),
});

const autoResultSchema = z.union([
	z.object({ kind: z.literal("busy") }),
	z.object({ kind: z.literal("offline"), error: z.string() }),
	z.object({
		kind: z.literal("up-to-date"),
		commit: z.string(),
		plugins: pluginRefreshSchema,
		scan: conflictScanSchema.default(() => ({ kind: "scanned" as const, conflicts: [] })),
	}),
	z.object({ kind: z.literal("applied"), commit: z.string(), previous: z.string().optional(), report: applyReportSchema }),
	z.object({ kind: z.literal("failed"), error: z.string() }),
]);
type AutoResult = z.infer<typeof autoResultSchema>;

type RunOutcome<T> =
	| { readonly kind: "no-script"; readonly script: string }
	| { readonly kind: "no-bun" }
	| { readonly kind: "no-result"; readonly code: number | null; readonly stderr: string }
	| { readonly kind: "result"; readonly result: T };

// Never run the automatic update once per session: child sessions share this module.
let started = false;

type Parser<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };

function parseResult<T>(stdout: string, schema: Parser<T>): T | undefined {
	const line = stdout.trim().split("\n").at(-1);
	if (!line) return undefined;
	try {
		const value: unknown = JSON.parse(line);
		const parsed = schema.safeParse(value);
		return parsed.success ? parsed.data : undefined;
	} catch {
		return undefined;
	}
}

type ChildRun = { code: number | null; stdout: string; stderr: string };

function runChild(bun: string, args: readonly string[]): Promise<ChildRun> {
	const { promise, resolve } = Promise.withResolvers<ChildRun>();
	const child = spawn(bun, args, { stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
	child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
	child.on("error", (error) => resolve({ code: null, stdout, stderr: error.message }));
	child.on("close", (code) => resolve({ code, stdout, stderr }));
	return promise;
}

async function runUpdater<T>(command: "auto" | "conflicts", agentDir: string, schema: Parser<T>): Promise<RunOutcome<T>> {
	const script = join(import.meta.dir, SCRIPT);
	if (!existsSync(script)) return { kind: "no-script", script };
	const bun = Bun.which("bun");
	if (!bun) return { kind: "no-bun" };
	const run = await runChild(bun, [script, command, "--agent-dir", agentDir, "--json"]);
	const result = parseResult(run.stdout, schema);
	return result !== undefined ? { kind: "result", result } : { kind: "no-result", code: run.code, stderr: run.stderr.trim() };
}

const short = (commit: string): string => commit.slice(0, 7);

function section(title: string, items: readonly string[]): string[] {
	return items.length === 0 ? [] : ["", `## ${title} (${items.length})`, ...items.map((item) => `- \`${item}\``)];
}

type Text = (en: string, zh: string) => string;

const english: Text = (en) => en;

function pluginLines(changes: readonly PluginChange[], text: Text): string[] {
	return changes.map((change) => {
		const to = change.to ?? "?";
		if (change.from === null) return `${change.name} ${text(`new ${to}`, `新增 ${to}`)}`;
		return `${change.name} ${change.from === change.to ? text(`${to} (new commit)`, `${to}（新提交）`) : `${change.from} → ${to}`}`;
	});
}

function conflictSection(conflicts: readonly Conflict[]): string[] {
	if (conflicts.length === 0) return [];
	return [
		...section(
			tr("Conflicts — local copy kept", "冲突 — 已保留本机内容"),
			conflicts.map((conflict) => `${conflict.id}\` — \`${conflict.reason}`),
		),
		"",
		tr("Run `/omp-config-autoupdate adapt` to adapt them.", "运行 `/omp-config-autoupdate adapt` 适配这些冲突。"),
	];
}

function detailedReport(outcome: RunOutcome<AutoResult>, agentDir: string): string {
	const head = [tr("# omp-config update", "# omp-config 更新"), "", `- **${tr("Agent dir", "Agent 目录")}:** \`${agentDir}\``];
	switch (outcome.kind) {
		case "no-script":
			return [
				...head,
				`- **${tr("Result", "结果")}:** ${tr(
					`not run: \`${outcome.script}\` is missing. Run \`/update-omp\` once from the omp-config checkout to install the updater.`,
					`未运行：找不到 \`${outcome.script}\`。请在 omp-config 检出目录中运行一次 \`/update-omp\` 以安装更新器。`,
				)}`,
			].join("\n");
		case "no-bun":
			return [...head, `- **${tr("Result", "结果")}:** ${tr("not run: `bun` is not on PATH.", "未运行：PATH 中找不到 `bun`。")}`].join(
				"\n",
			);
		case "no-result":
			return [
				...head,
				`- **${tr("Result", "结果")}:** ${tr(
					`the updater exited ${outcome.code} without a result.`,
					`更新器退出码为 ${outcome.code}，未返回结果。`,
				)}`,
				"",
				"```",
				outcome.stderr || tr("(no stderr)", "（无标准错误输出）"),
				"```",
			].join("\n");
		case "result":
			break;
		default: {
			const exhaustive: never = outcome;
			return exhaustive;
		}
	}
	const result = outcome.result;
	switch (result.kind) {
		case "busy":
			return [
				...head,
				`- **${tr("Result", "结果")}:** ${tr(
					"skipped: another update holds `~/.omp/omp-config-update.lock`. Retry when it finishes.",
					"已跳过：另一个更新正在持有 `~/.omp/omp-config-update.lock`。请在其完成后重试。",
				)}`,
			].join("\n");
		case "offline":
			return [
				...head,
				`- **${tr("Result", "结果")}:** ${tr(
					"not updated: fetching GitHub failed, so nothing was compared or applied.",
					"未更新：获取 GitHub 失败，因此未进行比较或应用。",
				)}`,
				"",
				"```",
				result.error,
				"```",
			].join("\n");
		case "failed":
			return [
				...head,
				`- **${tr("Result", "结果")}:** ${tr("failed; nothing was recorded as applied.", "失败；未记录应用结果。")}`,
				"",
				"```",
				result.error,
				"```",
			].join("\n");
		case "up-to-date": {
			const { plugins } = result;
			const changed = plugins.installed.length + plugins.upgraded.length;
			const outcomeLine =
				plugins.errors.length > 0
					? tr(
							`config up to date; refreshing plugins hit ${plugins.errors.length} error(s), retried next start`,
							`配置已是最新；刷新插件时遇到 ${plugins.errors.length} 个错误，下次启动将重试`,
						)
					: changed > 0
						? tr("config up to date; plugins updated", "配置已是最新；插件已更新")
						: tr("up to date; config and plugins unchanged", "已是最新；配置和插件均未改变");
			return [
				...head,
				`- **${tr("Result", "结果")}:** ${outcomeLine}`,
				`- **${tr("Commit", "提交")}:** \`${short(result.commit)}\` (\`${result.commit}\`)${tr(", nothing applied", "，未应用任何更改")}`,
				`- **${tr("Restart needed", "需要重启")}:** ${changed > 0 ? tr("yes — plugins changed", "是 — 插件发生变化") : tr("no", "否")}`,
				...section(tr("Errors", "错误"), [...plugins.errors, ...(result.scan.kind === "failed" ? [result.scan.error] : [])]),
				...section(tr("Plugins", "插件"), pluginLines(plugins.changes, tr)),
				...section(tr("Notes", "备注"), plugins.notes),
				...conflictSection(result.scan.kind === "scanned" ? result.scan.conflicts : []),
			].join("\n");
		}
		case "applied": {
			const { report } = result;
			const changed =
				report.written.length +
				report.moved.length +
				report.deleted.length +
				report.pluginsInstalled.length +
				report.pluginsUpgraded.length;
			const pluginTail =
				report.pluginErrors.length > 0
					? tr(
							`; refreshing plugins hit ${report.pluginErrors.length} error(s), retried next start`,
							`；刷新插件时遇到 ${report.pluginErrors.length} 个错误，下次启动将重试`,
						)
					: "";
			const outcomeLine =
				report.errors.length > 0
					? tr(
							`applied with ${report.errors.length} error(s); the applied commit is not recorded, so the next run retries`,
							`已应用，但出现 ${report.errors.length} 个错误；未记录已应用的提交，因此下次运行将重试`,
						)
					: `${changed === 0 ? tr("applied; this machine already matched, nothing written", "已应用；此机器已经匹配，未写入任何内容") : tr("updated", "已更新")}${pluginTail}`;
			const lines = [
				...head,
				`- **${tr("Result", "结果")}:** ${outcomeLine}`,
				`- **${tr("Commit", "提交")}:** ${result.previous ? `\`${short(result.previous)}\` → ` : tr("(no previous record) → ", "（无先前记录）→ ")}\`${short(result.commit)}\` (\`${result.commit}\`)`,
				`- **${tr("Restart needed", "需要重启")}:** ${report.restartNeeded ? tr("yes — extensions, APPEND_SYSTEM.md or plugins changed", "是 — 扩展、APPEND_SYSTEM.md 或插件发生变化") : tr("no", "否")}`,
				...section(tr("Errors", "错误"), report.errors),
				...section(tr("Plugin errors", "插件错误"), report.pluginErrors),
				...section(tr("Written", "已写入"), report.written),
				...section(
					tr("Moved", "已移动"),
					report.moved.map((entry) => `${entry.from}\` → \`${entry.to}`),
				),
				...section(tr("Deleted", "已删除"), report.deleted),
				...section(
					tr("Skipped", "已跳过"),
					report.skipped.map((entry) => `${entry.path}\` — \`${entry.reason}`),
				),
				...section(tr("Customized code overwritten", "被覆盖的本机代码修改"), report.overwritten),
				...section(tr("Plugins", "插件"), pluginLines(report.pluginChanges, tr)),
				...section(tr("Plugins still missing", "仍缺少的插件"), report.pluginsMissing),
				...section(tr("Notes", "备注"), report.notes),
				...conflictSection(report.conflicts),
			];
			return lines.join("\n");
		}
		default: {
			const exhaustive: never = result;
			return exhaustive;
		}
	}
}

function notRun(outcome: Exclude<RunOutcome<unknown>, { readonly kind: "result" }>): { readonly en: string; readonly zh: string } {
	switch (outcome.kind) {
		case "no-script":
			return {
				en: `omp-config: ${outcome.script} missing; run /update-omp once to install the updater`,
				zh: `omp-config：缺少 ${outcome.script}；请运行一次 /update-omp 以安装更新器`,
			};
		case "no-bun":
			return { en: "omp-config: bun is not on PATH; updater not run", zh: "omp-config：PATH 中找不到 bun；未运行更新器" };
		case "no-result":
			return {
				en: `omp-config: updater exited ${outcome.code} without a result: ${outcome.stderr.slice(0, 500)}`,
				zh: `omp-config：更新器退出码为 ${outcome.code}，未返回结果：${outcome.stderr.slice(0, 500)}`,
			};
		default: {
			const exhaustive: never = outcome;
			return exhaustive;
		}
	}
}

function adaptPrompt(agentDir: string, count: number): string {
	return [
		`omp-config kept ${count} local customization(s) in ${agentDir} that conflict with upstream changes.`,
		`Run \`bun "${join(import.meta.dir, SCRIPT)}" conflicts --agent-dir "${agentDir}"\` and follow the procedure it prints to adapt them with the user.`,
	].join("\n");
}

async function adaptNow(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
	const agentDir = getAgentDir();
	const outcome = await runUpdater("conflicts", agentDir, conflictScanSchema);
	if (outcome.kind !== "result") {
		const failure = notRun(outcome);
		ctx.ui.notify(tr(failure.en, failure.zh), "warning");
		return;
	}
	const scan = outcome.result;
	switch (scan.kind) {
		case "failed":
			ctx.ui.notify(tr(`omp-config: conflict scan failed: ${scan.error}`, `omp-config：冲突扫描失败：${scan.error}`), "warning");
			return;
		case "scanned":
			if (scan.conflicts.length === 0) {
				ctx.ui.notify(tr("omp-config: no conflicts to adapt", "omp-config：没有需要适配的冲突"), "info");
				return;
			}
			await ctx.waitForIdle();
			pi.sendUserMessage(adaptPrompt(agentDir, scan.conflicts.length), { attribution: "agent" });
			return;
		default: {
			const exhaustive: never = scan;
			return exhaustive;
		}
	}
}

async function setSwitch(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	write: () => Promise<void>,
	en: string,
	zh: string,
): Promise<void> {
	try {
		await write();
	} catch (error) {
		pi.logger.warn("omp-config: cannot write auto-update switch", { error: errorText(error) });
		ctx.ui.notify(
			tr(
				`omp-config: cannot write ${switchLocation()}: ${errorText(error)}`,
				`omp-config：无法写入 ${switchLocation()}：${errorText(error)}`,
			),
			"error",
		);
		return;
	}
	ctx.ui.notify(tr(`${en} (${switchLocation()})`, `${zh}（${switchLocation()}）`), "info");
}

async function showStatus(ctx: ExtensionCommandContext): Promise<void> {
	const state = await readSwitch();
	switch (state.kind) {
		case "on":
		case "off": {
			const mode =
				state.conflicts === "agent"
					? tr("conflicts start the adaptation agent", "冲突时自动启动适配 agent")
					: tr("conflicts are only notified", "冲突时只通知");
			ctx.ui.notify(
				state.kind === "on"
					? tr(
							`omp-config: auto-update is on, ${mode} (${switchLocation()}); /omp-config-autoupdate run updates now`,
							`omp-config：自动更新已开启，${mode}（${switchLocation()}）；运行 /omp-config-autoupdate run 立即更新`,
						)
					: tr(
							`omp-config: auto-update is off, ${mode} (${switchLocation()}); enable with /omp-config-autoupdate on, or update once now with /omp-config-autoupdate run`,
							`omp-config：自动更新已关闭，${mode}（${switchLocation()}）；请使用 /omp-config-autoupdate on 启用，或使用 /omp-config-autoupdate run 立即更新`,
						),
				"info",
			);
			return;
		}
		case "invalid":
			ctx.ui.notify(
				tr(
					`omp-config: ${switchLocation()} is invalid (${state.reason}); auto-update is off`,
					`omp-config：${switchLocation()} 无效（${state.reason}）；自动更新已关闭`,
				),
				"warning",
			);
			return;
		default: {
			const exhaustive: never = state;
			throw new Error(`unknown switch state ${String(exhaustive)}`);
		}
	}
}

const COMMAND_ACTIONS: readonly { readonly value: string; readonly en: string; readonly zh: string }[] = [
	{ value: "status", en: "status", zh: "状态" },
	{ value: "on", en: "on", zh: "开启" },
	{ value: "off", en: "off", zh: "关闭" },
	{ value: "run", en: "run", zh: "运行" },
	{ value: "adapt", en: "adapt conflicts", zh: "适配冲突" },
	{ value: "conflicts notify", en: "conflicts: notify only", zh: "冲突：只通知" },
	{ value: "conflicts agent", en: "conflicts: start the agent", zh: "冲突：自动启动 agent" },
];

function registerAutoupdateCommand(pi: ExtensionAPI): void {
	pi.registerCommand("omp-config-autoupdate", {
		description: tr(
			"omp-config auto-update: /omp-config-autoupdate [status|on|off|run|adapt|conflicts notify|agent] (run = update from GitHub now; adapt = adapt conflicting customizations)",
			"omp-config 自动更新：/omp-config-autoupdate [status|on|off|run|adapt|conflicts notify|agent]（run = 立即从 GitHub 更新；adapt = 适配与上游冲突的本机定制）",
		),
		getArgumentCompletions: (prefix) => {
			const typed = prefix.trim().toLowerCase();
			const matches = COMMAND_ACTIONS.filter((action) => action.value.startsWith(typed)).map((action) => ({
				value: action.value,
				label: tr(action.en, action.zh),
			}));
			return matches.length ? matches : null;
		},
		handler: async (args, ctx) => {
			try {
				const action = args.trim().toLowerCase().replace(/\s+/g, " ") || "status";
				switch (action) {
					case "run": {
						const agentDir = getAgentDir();
						ctx.ui.notify(tr("omp-config: updating from GitHub…", "omp-config：正在从 GitHub 更新…"), "info");
						const outcome = await runUpdater("auto", agentDir, autoResultSchema);
						await ctx.waitForIdle();
						pi.sendMessage(
							{ customType: REPORT_TYPE, content: detailedReport(outcome, agentDir), display: true, attribution: "agent" },
							{ deliverAs: "nextTurn", triggerTurn: false },
						);
						return;
					}
					case "adapt":
						await adaptNow(pi, ctx);
						return;
					case "on":
					case "off":
						await setSwitch(
							pi,
							ctx,
							() => writeSetting("omp-config-autoupdate.enabled", action === "on"),
							`omp-config: auto-update ${action}; takes effect from the next OMP start`,
							`omp-config：自动更新已${action === "on" ? "开启" : "关闭"}；将从下次 OMP 启动时生效`,
						);
						return;
					case "conflicts notify":
					case "conflicts agent": {
						const mode: ConflictMode = action === "conflicts agent" ? "agent" : "notify";
						await setSwitch(
							pi,
							ctx,
							() => writeSetting("omp-config-autoupdate.conflicts", mode),
							`omp-config: conflicts ${mode === "agent" ? "start the adaptation agent" : "are only notified"} from the next OMP start`,
							`omp-config：从下次 OMP 启动起，冲突时${mode === "agent" ? "自动启动适配 agent" : "只通知"}`,
						);
						return;
					}
					case "status":
						await showStatus(ctx);
						return;
					default:
						ctx.ui.notify(
							tr(
								"Usage: /omp-config-autoupdate [status|on|off|run|adapt|conflicts notify|conflicts agent]",
								"用法：/omp-config-autoupdate [status|on|off|run|adapt|conflicts notify|conflicts agent]",
							),
							"warning",
						);
				}
			} catch (error) {
				pi.logger.warn("omp-config: command failed", { error: errorText(error) });
			}
		},
	});
}

interface ConfigMove {
	readonly change: string;
	readonly logChange: string;
}

type StartupOutcome =
	| { readonly kind: "quiet"; readonly log: string }
	| { readonly kind: "updated"; readonly config: ConfigMove | null; readonly plugins: readonly string[]; readonly restart: boolean }
	| { readonly kind: "failed"; readonly en: string; readonly zh: string };

function startupOutcome(outcome: RunOutcome<AutoResult>): StartupOutcome {
	if (outcome.kind !== "result") return { kind: "failed", ...notRun(outcome) };
	const result = outcome.result;
	switch (result.kind) {
		case "busy":
			return { kind: "quiet", log: "omp-config: another update is running; skipped" };
		case "offline":
			return { kind: "quiet", log: `omp-config: fetch failed, not updated: ${result.error}` };
		case "failed":
			return {
				kind: "failed",
				en: `omp-config: auto-update failed: ${result.error}`,
				zh: `omp-config：自动更新失败：${result.error}`,
			};
		case "up-to-date": {
			const { plugins } = result;
			if (plugins.errors.length > 0)
				return {
					kind: "failed",
					en: `omp-config: plugin refresh hit ${plugins.errors.length} error(s), will retry next start: ${plugins.errors[0]}; /omp-config-autoupdate run shows the full report`,
					zh: `omp-config：刷新插件时遇到 ${plugins.errors.length} 个错误，将在下次启动时重试：${plugins.errors[0]}；运行 /omp-config-autoupdate run 可查看完整报告`,
				};
			if (plugins.changes.length === 0) return { kind: "quiet", log: `omp-config: up to date at ${short(result.commit)}, plugins current` };
			return { kind: "updated", config: null, plugins: pluginLines(plugins.changes, english), restart: true };
		}
		case "applied": {
			const { report } = result;
			if (report.errors.length > 0)
				return {
					kind: "failed",
					en: `omp-config: applied ${short(result.commit)} with ${report.errors.length} error(s), will retry next start: ${report.errors[0]}; /omp-config-autoupdate run shows the full report`,
					zh: `omp-config：已应用 ${short(result.commit)}，但出现 ${report.errors.length} 个错误，将在下次启动时重试：${report.errors[0]}；运行 /omp-config-autoupdate run 可查看完整报告`,
				};
			const files = report.written.length + report.moved.length + report.deleted.length;
			const plugins = pluginLines(report.pluginChanges, english);
			let config: ConfigMove | null = null;
			if (files > 0) {
				const previous = result.previous ? short(result.previous) : undefined;
				const describe = (text: Text): string =>
					text(
						`${previous ?? "new"} → ${short(result.commit)} (${files} file${files === 1 ? "" : "s"})`,
						`${previous ?? "新建"} → ${short(result.commit)}（${files} 个文件）`,
					);
				config = { change: describe(tr), logChange: describe(english) };
			}
			if (config === null && plugins.length === 0)
				return { kind: "quiet", log: `omp-config: ${short(result.commit)} applied, host already matched` };
			return { kind: "updated", config, plugins, restart: report.restartNeeded };
		}
		default: {
			const exhaustive: never = result;
			return exhaustive;
		}
	}
}

function pluginRefreshWarning(outcome: RunOutcome<AutoResult>): { readonly en: string; readonly zh: string } | undefined {
	if (outcome.kind !== "result" || outcome.result.kind !== "applied") return undefined;
	const { errors, pluginErrors } = outcome.result.report;
	if (errors.length > 0 || pluginErrors.length === 0) return undefined;
	return {
		en: `omp-config: plugin refresh hit ${pluginErrors.length} error(s), will retry next start: ${pluginErrors[0]}; /omp-config-autoupdate run shows the full report`,
		zh: `omp-config：刷新插件时遇到 ${pluginErrors.length} 个错误，将在下次启动时重试：${pluginErrors[0]}；运行 /omp-config-autoupdate run 可查看完整报告`,
	};
}

type ConflictState =
	| { readonly kind: "none" }
	| { readonly kind: "pending"; readonly conflicts: readonly Conflict[]; readonly fresh: boolean }
	| { readonly kind: "scan-failed"; readonly error: string };

function conflictState(outcome: RunOutcome<AutoResult>): ConflictState {
	if (outcome.kind !== "result") return { kind: "none" };
	const result = outcome.result;
	switch (result.kind) {
		case "applied":
			return result.report.conflicts.length > 0 ? { kind: "pending", conflicts: result.report.conflicts, fresh: true } : { kind: "none" };
		case "up-to-date":
			if (result.scan.kind === "failed") return { kind: "scan-failed", error: result.scan.error };
			return result.scan.conflicts.length > 0 ? { kind: "pending", conflicts: result.scan.conflicts, fresh: false } : { kind: "none" };
		case "busy":
		case "offline":
		case "failed":
			return { kind: "none" };
		default: {
			const exhaustive: never = result;
			return exhaustive;
		}
	}
}

function hasUserMessage(ctx: ExtensionContext): boolean {
	return ctx.sessionManager.getBranch().some((entry) => entry.type === "message" && entry.message.role === "user");
}

function handleConflicts(pi: ExtensionAPI, ctx: ExtensionContext, state: ConflictState, mode: ConflictMode): void {
	switch (state.kind) {
		case "none":
			return;
		case "scan-failed":
			pi.logger.warn(`omp-config: conflict scan failed: ${state.error}`);
			return;
		case "pending": {
			const count = state.conflicts.length;
			pi.logger.info(`omp-config: conflicts pending: ${state.conflicts.map((conflict) => conflict.id).join(", ")}`);
			if (mode === "agent" && state.fresh && ctx.hasUI && ctx.isIdle() && !ctx.hasPendingMessages() && !hasUserMessage(ctx)) {
				pi.sendUserMessage(adaptPrompt(getAgentDir(), count), { attribution: "agent" });
				return;
			}
			if (ctx.hasUI)
				ctx.ui.notify(
					tr(
						`omp-config: ${count} local customization(s) conflict with upstream and were kept; /omp-config-autoupdate adapt adapts them`,
						`omp-config：${count} 项本机定制与上游更新冲突，已保留本机内容；运行 /omp-config-autoupdate adapt 进行适配`,
					),
					"warning",
				);
			return;
		}
		default: {
			const exhaustive: never = state;
			throw new Error(`unknown conflict state ${String(exhaustive)}`);
		}
	}
}

const WIDGET_KEY = "omp-config-update";
const WIDGET_MS = 5_000;

function showUpdates(ctx: ExtensionContext, config: ConfigMove | null, restart: boolean): void {
	const { theme } = ctx.ui;
	ctx.ui.setWidget(WIDGET_KEY, [
		`${theme.fg("accent", tr("omp-config updated", "omp-config 已更新"))}${restart ? theme.fg("muted", tr(" · restart OMP to load", " · 重启 OMP 以加载")) : ""}`,
		...(config === null ? [] : [`  omp-config  ${config.change}`]),
	]);
	ctx.setTimeout(() => ctx.ui.setWidget(WIDGET_KEY, undefined), WIDGET_MS);
}

const MANIFEST = join(import.meta.dir, "../_shared/package.json");
const namedProjects = new Set<string>();

const keptText = (kept: readonly Kept[]): string => kept.map(({ section, reason }) => `${section} (${reason})`).join("; ");

function settleProject(pi: ExtensionAPI, ctx: ExtensionContext, warn: (ctx: ExtensionContext, en: string, zh: string) => void): void {
	const work = planProject(ctx.cwd, parseManifest(readFileSync(MANIFEST, "utf8"), MANIFEST));
	const nameOnce = (en: string, zh: string): void => {
		if (namedProjects.has(ctx.cwd)) return;
		namedProjects.add(ctx.cwd);
		warn(ctx, en, zh);
	};
	switch (work.kind) {
		case "none":
			return;
		case "blocked":
			nameOnce(
				`omp-config: this project's omomp sections were not moved: ${work.reason}`,
				`omp-config：本项目的 omomp 段未迁移：${work.reason}`,
			);
			return;
		case "stuck":
			nameOnce(
				`omp-config: ${work.path} keeps sections omp-config did not move: ${keptText(work.kept)}`,
				`omp-config：${work.path} 中的段未迁移：${keptText(work.kept)}`,
			);
			return;
		case "ready":
			break;
		default: {
			const exhaustive: never = work;
			throw new Error(`unknown project plan ${String(exhaustive)}`);
		}
	}
	const files = work.files.join(", ");
	pi.logger.info(`omp-config: moving project omomp sections: ${files}`);
	if (ctx.hasUI)
		ctx.ui.notify(
			tr(
				`omp-config: moving this project's omp-config sections out of ${work.path}; changing ${files}`,
				`omp-config：正在把本项目 ${work.path} 中的 omp-config 段迁出；将改动 ${files}`,
			),
			"info",
		);
	const result = migrateProject(work);
	const changed = [...result.written, ...result.deleted.map((path) => `${path} (deleted)`)];
	pi.logger.info("omp-config: project omomp sections moved", { changed, kept: result.kept, notes: result.notes });
	if (changed.length > 0 && ctx.hasUI)
		ctx.ui.notify(
			tr(
				`omp-config: changed ${changed.join(", ")} in this project; review and commit them (omp-config does not commit)`,
				`omp-config：已改动本项目的 ${changed.join("、")}；请检查并提交（omp-config 不会代为提交）`,
			),
			"info",
		);
	if (result.kept.length > 0)
		nameOnce(
			`omp-config: sections left in this project's omomp file: ${keptText(result.kept)}`,
			`omp-config：本项目 omomp 文件中保留的段：${keptText(result.kept)}`,
		);
}

const keptRuleProjects = new Set<string>();

function settleProjectCompactionRules(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	warn: (ctx: ExtensionContext, en: string, zh: string) => void,
): void {
	const plan = planCompactionRules(join(ctx.cwd, ".omp"));
	switch (plan.kind) {
		case "none":
			return;
		case "kept":
			if (keptRuleProjects.has(ctx.cwd)) return;
			keptRuleProjects.add(ctx.cwd);
			warn(
				ctx,
				`omp-config: this project's COMPACTION-*.md rules were not moved into ${RULES_FILE}: ${plan.reason}`,
				`omp-config：本项目的 COMPACTION-*.md 规则未迁入 ${RULES_FILE}：${plan.reason}`,
			);
			return;
		case "ready":
			break;
		default: {
			const unreachable: never = plan;
			throw new Error(`unknown compaction rules plan ${JSON.stringify(unreachable)}`);
		}
	}
	const result = applyCompactionRules(plan);
	const changed = [...result.written, ...result.deleted.map((path) => `${path} (deleted)`)];
	pi.logger.info("omp-config: project COMPACTION-*.md rules moved", { changed });
	if (ctx.hasUI)
		ctx.ui.notify(
			tr(
				`omp-config: moved this project's COMPACTION-*.md rules into ${plan.target}; changed ${changed.join(", ")}; review and commit them (omp-config does not commit)`,
				`omp-config：已把本项目的 COMPACTION-*.md 规则迁入 ${plan.target}；改动 ${changed.join("、")}；请检查并提交（omp-config 不会代为提交）`,
			),
			"info",
		);
}

export default function ompConfigAutoupdate(pi: ExtensionAPI): void {
	registerAutoupdateCommand(pi);

	const warn = (ctx: ExtensionContext, en: string, zh: string): void => {
		if (ctx.hasUI) ctx.ui.notify(tr(en, zh), "warning");
		pi.logger.warn(en);
	};

	pi.on("session_start", async (_event, ctx) => {
		try {
			if (ctx.agent.kind !== "main") return;
			try {
				settleProject(pi, ctx, warn);
			} catch (error) {
				warn(
					ctx,
					`omp-config: moving this project's omomp sections failed: ${errorText(error)}`,
					`omp-config：迁移本项目的 omomp 段失败：${errorText(error)}`,
				);
			}
			try {
				settleProjectCompactionRules(pi, ctx, warn);
			} catch (error) {
				warn(
					ctx,
					`omp-config: moving this project's COMPACTION-*.md rules failed: ${errorText(error)}`,
					`omp-config：迁移本项目的 COMPACTION-*.md 规则失败：${errorText(error)}`,
				);
			}
			if (started) return;
			started = true;
			const state = await readSwitch();
			if (state.kind === "invalid")
				warn(
					ctx,
					`omp-config: ${switchLocation()} is invalid (${state.reason}); auto-update is off`,
					`omp-config：${switchLocation()} 无效（${state.reason}）；自动更新已关闭`,
				);
			if (state.kind !== "on") return;
			ctx.setTimeout(async () => {
				try {
					const run = await runUpdater("auto", getAgentDir(), autoResultSchema);
					const outcome = startupOutcome(run);
					switch (outcome.kind) {
						case "quiet":
							pi.logger.info(outcome.log);
							break;
						case "failed":
							warn(ctx, outcome.en, outcome.zh);
							break;
						case "updated":
							pi.logger.info(
								`omp-config: updated ${[...(outcome.config === null ? [] : [`omp-config ${outcome.config.logChange}`]), ...outcome.plugins].join("; ")}${outcome.restart ? "; restart to load" : ""}`,
							);
							if (ctx.hasUI) showUpdates(ctx, outcome.config, outcome.restart);
							break;
						default: {
							const exhaustive: never = outcome;
							return exhaustive;
						}
					}
					const pluginWarning = pluginRefreshWarning(run);
					if (pluginWarning !== undefined) warn(ctx, pluginWarning.en, pluginWarning.zh);
					handleConflicts(pi, ctx, conflictState(run), state.conflicts);
				} catch (error) {
					pi.logger.warn("omp-config: auto-update failed unexpectedly", { error: errorText(error) });
				}
			}, 0);
		} catch (error) {
			pi.logger.warn("omp-config: session_start failed", { error: errorText(error) });
		}
	});
}
