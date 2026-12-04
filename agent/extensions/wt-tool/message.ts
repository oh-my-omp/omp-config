import { type CustomMessage, type MessageRenderOptions, z } from "@oh-my-pi/pi-coding-agent";
import { type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { tr } from "../_shared/i18n.ts";

const requestKind = z.enum(["create", "remove"]);
const branchState = z.enum(["kept", "gone", "unknown"]);
const output = z.array(z.string());

const outcomeSchema = z.union([
	z.object({ kind: z.literal("created"), from: z.string(), to: z.string(), branch: z.string().nullable(), output }),
	z.object({ kind: z.literal("not-created"), cwd: z.string(), output }),
	z.object({ kind: z.literal("removal-stopped"), cwd: z.string(), worktree: z.string(), reason: z.string() }),
	z.object({ kind: z.literal("move-failed"), mainDir: z.string(), cwd: z.string(), worktree: z.string(), output }),
	z.object({ kind: z.literal("not-removed"), mainDir: z.string(), worktree: z.string(), reason: z.string() }),
	z.object({
		kind: z.literal("removal-failed"),
		mainDir: z.string(),
		worktree: z.string(),
		error: z.string().nullable(),
		exists: z.boolean(),
	}),
	z.object({
		kind: z.literal("removed"),
		mainDir: z.string(),
		worktree: z.string(),
		branch: z.string(),
		branchState,
		unmerged: z.number(),
	}),
	z.object({ kind: z.literal("not-run"), request: requestKind, reason: z.string() }),
	z.object({ kind: z.literal("failed"), request: requestKind, error: z.string() }),
	z.object({ kind: z.literal("cancelled"), request: requestKind }),
]);

export type WtOutcome = z.infer<typeof outcomeSchema>;
type WtRequestKind = z.infer<typeof requestKind>;
export type BranchState = z.infer<typeof branchState>;

type Tone = "success" | "warning" | "error";
type KvItem = { readonly k: string; readonly v: readonly { readonly t: string; readonly s?: string }[] };

function unexpected(value: never): never {
	throw new Error(`Unexpected wt variant: ${String(value)}`);
}

export function requestLabel(request: WtRequestKind): string {
	switch (request) {
		case "create":
			return "/wt";
		case "remove":
			return "worktree removal";
		default:
			return unexpected(request);
	}
}

const describeShown = (shown: readonly string[]): string => (shown.length > 0 ? shown.join("\n") : "(it showed nothing)");

function branchReport(branch: string, state: BranchState, unmerged: number): string {
	switch (state) {
		case "unknown":
			return `Could not check whether branch \`${branch}\` still exists.`;
		case "gone":
			return `Branch \`${branch}\` no longer exists.`;
		case "kept":
			return `Branch \`${branch}\` is kept. ${
				unmerged > 0
					? `It has ${unmerged} commit(s) not reachable from the main checkout's HEAD.`
					: "All its commits are reachable from the main checkout's HEAD."
			}`;
		default:
			return unexpected(state);
	}
}

const movedText = (mainDir: string): string => `The session moved to the main checkout \`${mainDir}\`. Continue the task there.`;
const untouchedText = (worktree: string): string => `\`${worktree}\` is untouched.`;

export function wtContent(outcome: WtOutcome): string {
	switch (outcome.kind) {
		case "created":
			return `New worktree created; this session moved from \`${outcome.from}\` to \`${outcome.to}\`. Continue the task there.\n${describeShown(outcome.output)}`;
		case "not-created":
			return `No worktree was created; the session is still in \`${outcome.cwd}\`.\n${describeShown(outcome.output)}`;
		case "removal-stopped":
			return `Worktree removal stopped before anything changed: ${outcome.reason}\nThe session is still in \`${outcome.cwd}\` and ${untouchedText(outcome.worktree)}`;
		case "move-failed":
			return `Worktree removal stopped: \`/move ${outcome.mainDir}\` did not move the session; it is in \`${outcome.cwd}\` and ${untouchedText(outcome.worktree)} What /move showed the user:\n${describeShown(outcome.output)}`;
		case "not-removed":
			return `${movedText(outcome.mainDir)}\nThe worktree was NOT removed: ${outcome.reason}\n${untouchedText(outcome.worktree)}`;
		case "removal-failed":
			return `${movedText(outcome.mainDir)}\nRemoving the worktree failed: ${outcome.error ?? "the removal reported success but the directory still exists"}; \`${outcome.worktree}\` ${outcome.exists ? "still exists" : "is gone"}.`;
		case "removed":
			return `${movedText(outcome.mainDir)}\nRemoved the worktree \`${outcome.worktree}\`. ${branchReport(outcome.branch, outcome.branchState, outcome.unmerged)}`;
		case "not-run":
			return `The queued ${requestLabel(outcome.request)} did not run: ${outcome.reason}`;
		case "failed":
			return `The queued ${requestLabel(outcome.request)} failed: ${outcome.error}`;
		case "cancelled":
			return `The queued ${requestLabel(outcome.request)} was cancelled because the user interrupted the turn; nothing changed.`;
		default:
			return unexpected(outcome);
	}
}

const clean = (value: string): string => replaceTabs(sanitizeText(value));

const pathItem = (k: string, path: string): KvItem => ({ k, v: [{ t: clean(path), s: "path" }] });
const textItem = (k: string, value: string): KvItem => ({ k, v: [{ t: clean(value) }] });

function requestName(request: WtRequestKind): string {
	switch (request) {
		case "create":
			return "/wt";
		case "remove":
			return tr("worktree removal", "工作树移除");
		default:
			return unexpected(request);
	}
}

function branchText(state: BranchState, unmerged: number): string {
	switch (state) {
		case "unknown":
			return tr("could not be checked", "无法确认");
		case "gone":
			return tr("no longer exists", "已不存在");
		case "kept":
			return unmerged > 0
				? tr(`kept; ${unmerged} commit(s) not on the main checkout's HEAD`, `保留；${unmerged} 个提交不在主检出的 HEAD 上`)
				: tr("kept; all commits are on the main checkout's HEAD", "保留；全部提交都在主检出的 HEAD 上");
		default:
			return unexpected(state);
	}
}

type View = { readonly head: string; readonly tone: Tone; readonly items: readonly KvItem[]; readonly output?: readonly string[] };

function view(outcome: WtOutcome): View {
	const from = (path: string): KvItem => pathItem(tr("From", "原目录"), path);
	const cwd = (path: string): KvItem => pathItem(tr("Session in", "会话所在"), path);
	const worktree = (path: string): KvItem => pathItem(tr("Worktree", "工作树"), path);
	const main = (path: string): KvItem => pathItem(tr("Main checkout", "主检出"), path);
	const reason = (value: string): KvItem => textItem(tr("Reason", "原因"), value);
	switch (outcome.kind) {
		case "created":
			return {
				head: tr("Moved to a new worktree", "已移到新工作树"),
				tone: "success",
				items: [
					from(outcome.from),
					pathItem(tr("New worktree", "新工作树"), outcome.to),
					...(outcome.branch === null ? [] : [textItem(tr("Branch", "分支"), outcome.branch)]),
				],
				output: outcome.output,
			};
		case "not-created":
			return { head: tr("No worktree was created", "未创建工作树"), tone: "warning", items: [cwd(outcome.cwd)], output: outcome.output };
		case "removal-stopped":
			return {
				head: tr("Worktree removal stopped; nothing changed", "工作树移除已停止，未做任何改动"),
				tone: "warning",
				items: [cwd(outcome.cwd), worktree(outcome.worktree), reason(outcome.reason)],
			};
		case "move-failed":
			return {
				head: tr("Worktree removal stopped: the session did not move", "工作树移除已停止：会话未移动"),
				tone: "error",
				items: [cwd(outcome.cwd), main(outcome.mainDir), worktree(outcome.worktree)],
				output: outcome.output,
			};
		case "not-removed":
			return {
				head: tr("Moved to the main checkout; the worktree was not removed", "已移到主检出；工作树未移除"),
				tone: "warning",
				items: [main(outcome.mainDir), worktree(outcome.worktree), reason(outcome.reason)],
			};
		case "removal-failed":
			return {
				head: tr("Moved to the main checkout; removing the worktree failed", "已移到主检出；移除工作树失败"),
				tone: "error",
				items: [
					main(outcome.mainDir),
					worktree(outcome.worktree),
					textItem(
						tr("Error", "错误"),
						outcome.error ?? tr("removal reported success but the directory still exists", "移除报告成功，但目录仍存在"),
					),
					textItem(tr("Directory", "目录"), outcome.exists ? tr("still exists", "仍存在") : tr("is gone", "已删除")),
				],
			};
		case "removed":
			return {
				head: tr("Worktree removed", "已移除工作树"),
				tone: "success",
				items: [
					main(outcome.mainDir),
					pathItem(tr("Removed", "已移除"), outcome.worktree),
					textItem(tr("Branch", "分支"), outcome.branch),
					textItem(tr("Branch state", "分支状态"), branchText(outcome.branchState, outcome.unmerged)),
				],
			};
		case "not-run":
			return {
				head: tr(`The queued ${requestName(outcome.request)} did not run`, `排队的${requestName(outcome.request)}未执行`),
				tone: "error",
				items: [reason(outcome.reason)],
			};
		case "failed":
			return {
				head: tr(`The queued ${requestName(outcome.request)} failed`, `排队的${requestName(outcome.request)}失败`),
				tone: "error",
				items: [textItem(tr("Error", "错误"), outcome.error)],
			};
		case "cancelled":
			return {
				head: tr(
					`The queued ${requestName(outcome.request)} was cancelled; nothing changed`,
					`排队的${requestName(outcome.request)}已取消，未做任何改动`,
				),
				tone: "warning",
				items: [],
			};
		default:
			return unexpected(outcome);
	}
}

function outputSection(lines: readonly string[], expanded: boolean): JSXNode {
	const items = lines
		.flatMap((line) => clean(line).split("\n"))
		.filter((line) => line.trim() !== "")
		.map((line, index) => jsx("item", { key: String(index), label: line }));
	return jsx("section", {
		key: "output",
		head: [{ t: tr("Command output", "命令输出"), s: "muted" }],
		collapsible: true,
		collapsed: !expanded,
		children: jsx("list", { empty: tr("(nothing shown)", "（没有输出）"), children: items }),
	});
}

export function renderWtMessage(message: CustomMessage<unknown>, options: MessageRenderOptions): JSXNode | undefined {
	const parsed = outcomeSchema.safeParse(message.details);
	if (!parsed.success) return undefined;
	const shown = view(parsed.data);
	const children: JSXNode[] = [];
	if (shown.items.length > 0) children.push(jsx("kv", { key: "facts", items: shown.items }));
	if (shown.output !== undefined) children.push(outputSection(shown.output, options.expanded));
	return jsx("section", { tone: shown.tone, head: [{ t: shown.head, s: "strong" }], children });
}
