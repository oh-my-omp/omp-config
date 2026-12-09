import { type ToolRenderResultOptions, z } from "@oh-my-pi/pi-coding-agent";
import { type JSX, type JSXNode, jsx, nativeRendering } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { tr } from "../_shared/i18n.ts";

const requestKind = z.enum(["create", "remove"]);
const verdict = z.enum(["safe", "unsafe", "blocked"]);
const listed = z.object({ total: z.number(), shown: z.array(z.string()) });

const checkCardSchema = z.object({
	worktree: z.string(),
	branch: z.string(),
	mainDir: z.string(),
	verdict,
	lost: z.number(),
	blockers: listed,
	staged: listed,
	unstaged: listed,
	untracked: listed,
	ignored: listed,
	unmerged: listed,
	confirm: z.string(),
});

const blockedSchema = z.union([
	z.object({ kind: z.literal("not-eligible") }),
	z.object({ kind: z.literal("vibe") }),
	z.object({ kind: z.literal("already-queued"), request: requestKind }),
	z.object({ kind: z.literal("host"), reason: z.string() }),
	z.object({ kind: z.literal("collab-guest") }),
]);

const cardSchema = z.union([
	z.object({ kind: z.literal("queued-create"), branch: z.string().nullable() }),
	z.object({
		kind: z.literal("in-worktree"),
		mismatch: z.boolean(),
		worktree: z.string(),
		branch: z.string().nullable(),
		head: z.string(),
		uncommitted: z.number(),
		mainDir: z.string(),
		cleanSource: z.boolean(),
		confirm: z.string(),
	}),
	z.object({ kind: z.literal("check"), check: checkCardSchema }),
	z.object({ kind: z.literal("confirm-mismatch"), check: checkCardSchema }),
	z.object({ kind: z.literal("queued-remove"), worktree: z.string(), branch: z.string(), mainDir: z.string() }),
	z.object({ kind: z.literal("in-use"), blockers: z.array(z.string()) }),
	z.object({ kind: z.literal("blocked"), why: blockedSchema }),
	z.object({ kind: z.literal("error"), error: z.string() }),
]);

export type WtCard = z.infer<typeof cardSchema>;
export type CheckCard = z.infer<typeof checkCardSchema>;
export type Blocked = z.infer<typeof blockedSchema>;
export type Verdict = z.infer<typeof verdict>;
export type Listed = z.infer<typeof listed>;

type Tone = "success" | "warning" | "error" | "info";
type Outcome = "running" | "success" | "error";
type KvItem = { readonly k: string; readonly v: readonly { readonly t: string; readonly s?: string }[] };
type ToolName = "wt" | "wt_remove";
type CardResult = {
	readonly details?: unknown;
	readonly isError?: boolean;
	readonly content: readonly { readonly type: string; readonly text?: string }[];
};

function unexpected(value: never): never {
	throw new Error(`Unexpected wt card variant: ${String(value)}`);
}

function node<K extends keyof JSX.IntrinsicElements>(kind: K, props: JSX.IntrinsicElements[K] & Parameters<typeof jsx>[1]): JSXNode {
	return jsx(kind, props);
}

const clean = (value: string): string => replaceTabs(sanitizeText(value));
const oneLine = (value: string): string => clean(value).replace(/\s+/g, " ").trim();

const pathItem = (k: string, path: string): KvItem => ({ k, v: [{ t: clean(path), s: "path" }] });
const textItem = (k: string, value: string): KvItem => ({ k, v: [{ t: clean(value) }] });
const numItem = (k: string, value: number): KvItem => ({ k, v: [{ t: String(value), s: "num" }] });

function requestName(request: z.infer<typeof requestKind>): string {
	switch (request) {
		case "create":
			return "/wt";
		case "remove":
			return tr("worktree removal", "工作树移除");
		default:
			return unexpected(request);
	}
}

function blockedText(why: Blocked): string {
	switch (why.kind) {
		case "not-eligible":
			return tr("Only the main session of the interactive TUI can use this tool", "只有交互式 TUI 的主会话能用这个工具");
		case "vibe":
			return tr("The session is in vibe mode; nothing was queued", "会话处于 vibe 模式，未排队");
		case "already-queued":
			return tr(
				`${requestName(why.request)} is already queued for the end of this turn`,
				`${requestName(why.request)}已排队，等本轮结束执行`,
			);
		case "host":
			return clean(why.reason);
		case "collab-guest":
			return tr("Session moves are host-only during a collab session", "协作会话中只有主持方能移动会话");
		default:
			return unexpected(why);
	}
}

function status(tone: Tone, text: string): JSXNode {
	return node("text", { key: "status", tone, spans: [{ t: text, s: "strong" }], wrap: "word" });
}

function facts(items: readonly KvItem[]): JSXNode {
	return items.length > 0 ? node("kv", { key: "facts", items }) : undefined;
}

function listSection(key: string, title: string, list: Listed, expanded: boolean): JSXNode {
	if (list.total === 0) return undefined;
	const items = list.shown.map((entry, index) => node("item", { key: String(index), label: oneLine(entry) }));
	const rest = list.total - list.shown.length;
	return node("section", {
		key,
		head: [
			{ t: title, s: "muted" },
			{ t: ` ${list.total}`, s: "num" },
		],
		collapsible: true,
		collapsed: !expanded,
		children: [
			node("list", { children: items }),
			rest > 0 && node("text", { tone: "muted", spans: [{ t: tr(`… and ${rest} more`, `… 另有 ${rest} 项`) }], wrap: "word" }),
		],
	});
}

function verdictStatus(check: CheckCard): JSXNode {
	switch (check.verdict) {
		case "safe":
			return status("success", tr("SAFE: no file in the worktree would be lost", "安全：工作树里没有文件会丢失"));
		case "unsafe":
			return status("warning", tr(`UNSAFE: removal permanently deletes ${check.lost} entries`, `不安全：移除会永久删除 ${check.lost} 项`));
		case "blocked":
			return status("error", tr("BLOCKED: removal is refused until the blockers are gone", "被阻止：阻止项消失前不能移除"));
		default:
			return unexpected(check.verdict);
	}
}

function checkBody(check: CheckCard, expanded: boolean): JSXNode[] {
	return [
		verdictStatus(check),
		facts([
			pathItem(tr("Worktree", "工作树"), check.worktree),
			textItem(tr("Branch (kept)", "分支（保留）"), check.branch),
			pathItem(tr("Main checkout", "主检出"), check.mainDir),
			numItem(tr("Blockers", "阻止项"), check.blockers.total),
			numItem(tr("Staged (deleted)", "已暂存（删除）"), check.staged.total),
			numItem(tr("Unstaged (deleted)", "未暂存（删除）"), check.unstaged.total),
			numItem(tr("Untracked (deleted)", "未跟踪（删除）"), check.untracked.total),
			numItem(tr("Ignored (deleted)", "已忽略（删除）"), check.ignored.total),
			numItem(tr("Commits not on the main checkout (kept)", "不在主检出上的提交（保留）"), check.unmerged.total),
			...(check.verdict === "blocked" ? [] : [textItem(tr("Confirm value", "确认值"), check.confirm)]),
		]),
		listSection("blockers", tr("Blockers", "阻止项"), check.blockers, true),
		listSection("staged", tr("Staged changes", "已暂存的改动"), check.staged, expanded),
		listSection("unstaged", tr("Unstaged changes", "未暂存的改动"), check.unstaged, expanded),
		listSection("untracked", tr("Untracked files", "未跟踪文件"), check.untracked, expanded),
		listSection("ignored", tr("Ignored files and directories", "已忽略的文件和目录"), check.ignored, expanded),
		listSection("unmerged", tr("Commits not on the main checkout", "不在主检出上的提交"), check.unmerged, expanded),
	];
}

function cardBody(card: WtCard, expanded: boolean): JSXNode[] {
	switch (card.kind) {
		case "queued-create":
			return [
				status("info", tr("Queued: the new worktree is created when this turn ends", "已排队：本轮结束后新建工作树")),
				facts([textItem(tr("Branch", "分支"), card.branch ?? tr("default (wt/<time>)", "默认（wt/<时间>）"))]),
			];
		case "in-worktree":
			return [
				status("warning", tr("Nothing created: the session is already in a linked worktree", "未新建：会话已在链接工作树中")),
				card.mismatch && status("error", tr("The given confirm value does not match this worktree", "给出的确认值与这个工作树不匹配")),
				facts([
					pathItem(tr("Worktree", "工作树"), card.worktree),
					textItem(tr("Branch", "分支"), card.branch ?? tr("(detached HEAD)", "（分离的 HEAD）")),
					textItem("HEAD", card.head),
					numItem(tr("Uncommitted entries", "未提交的条目"), card.uncommitted),
					pathItem(tr("Main checkout", "主检出"), card.mainDir),
					...(card.cleanSource
						? [
								textItem(
									"worktree.cleanSource",
									tr("on: creating anyway resets and cleans this worktree", "开启：仍要新建时会重置并清理这个工作树"),
								),
							]
						: []),
					textItem(tr("Confirm value", "确认值"), card.confirm),
				]),
			];
		case "check":
			return [status("info", tr("Check only; nothing changed", "仅检查，未做任何改动")), ...checkBody(card.check, expanded)];
		case "confirm-mismatch":
			return [
				status(
					"error",
					tr("The confirm value does not match the worktree's current state; nothing was queued", "确认值与工作树当前状态不匹配，未排队"),
				),
				...checkBody(card.check, expanded),
			];
		case "queued-remove":
			return [
				status(
					"info",
					tr(
						"Queued: when this turn ends the session moves to the main checkout and the worktree is removed",
						"已排队：本轮结束后会话移到主检出，并移除工作树",
					),
				),
				facts([
					pathItem(tr("Worktree", "工作树"), card.worktree),
					textItem(tr("Branch (kept)", "分支（保留）"), card.branch),
					pathItem(tr("Main checkout", "主检出"), card.mainDir),
				]),
			];
		case "in-use":
			return [
				status("error", tr("The worktree is in use; nothing was queued", "工作树正在使用，未排队")),
				listSection("blockers", tr("Blockers", "阻止项"), { total: card.blockers.length, shown: card.blockers }, true),
			];
		case "blocked":
			return [status("error", blockedText(card.why))];
		case "error":
			return [status("error", tr("Failed", "失败")), facts([textItem(tr("Error", "错误"), card.error)])];
		default:
			return unexpected(card);
	}
}

function parseCard(raw: unknown): WtCard | undefined {
	const parsed = cardSchema.safeParse(raw);
	return parsed.success ? parsed.data : undefined;
}

const callArgs = z.object({ branch: z.string().optional().catch(undefined), confirm: z.string().optional().catch(undefined) });

function argsSummary(tool: ToolName, raw: unknown): string {
	const parsed = callArgs.safeParse(raw);
	const args: z.infer<typeof callArgs> = parsed.success ? parsed.data : { branch: undefined, confirm: undefined };
	const confirmed = args.confirm !== undefined && args.confirm.trim() !== "";
	switch (tool) {
		case "wt": {
			const branch = args.branch === undefined ? "" : oneLine(args.branch);
			return [branch, confirmed ? tr("confirmed", "已确认") : ""].filter((part) => part !== "").join("  ");
		}
		case "wt_remove":
			return confirmed ? tr("remove", "移除") : tr("check", "检查");
		default:
			return unexpected(tool);
	}
}

export function toolLabel(tool: ToolName): string {
	switch (tool) {
		case "wt":
			return tr("Worktree", "工作树");
		case "wt_remove":
			return tr("Remove Worktree", "移除工作树");
		default:
			return unexpected(tool);
	}
}

function glyph(outcome: Outcome): JSXNode {
	switch (outcome) {
		case "running":
			return node("spinner", {});
		case "success":
			return node("icon", { name: "status.success", tone: "success" });
		case "error":
			return node("icon", { name: "status.error", tone: "error" });
		default:
			return unexpected(outcome);
	}
}

function headRow(tool: ToolName, args: unknown, outcome: Outcome): JSXNode {
	return node("row", {
		key: "head",
		gap: "sm",
		align: "baseline",
		children: [
			glyph(outcome),
			node("text", { spans: [{ t: toolLabel(tool), s: "toolTitle strong" }], wrap: "none" }),
			node("text", { tone: "muted", spans: [{ t: argsSummary(tool, args) }], wrap: "none", truncate: "end" }),
		],
	});
}

export function renderWtCall(tool: ToolName, args: unknown): JSXNode | undefined {
	if (nativeRendering()) return undefined;
	return headRow(tool, args, "running");
}

export function renderWtResult(tool: ToolName, result: CardResult, options: ToolRenderResultOptions, args: unknown): JSXNode | undefined {
	const card = parseCard(result.details);
	if (nativeRendering()) return card === undefined ? undefined : cardBody(card, options.expanded);
	const failed = result.isError === true;
	const outcome: Outcome = options.isPartial ? "running" : failed ? "error" : "success";
	const body = card === undefined ? [contentText(result, failed)] : cardBody(card, options.expanded);
	return [headRow(tool, args, outcome), ...body];
}

function contentText(result: CardResult, failed: boolean): JSXNode {
	const text = clean(
		result.content.flatMap((part) => (part.type === "text" && part.text !== undefined ? [part.text] : [])).join("\n"),
	).trim();
	return text === "" ? undefined : node("text", { tone: failed ? "error" : "muted", spans: [{ t: text }], wrap: "word" });
}
