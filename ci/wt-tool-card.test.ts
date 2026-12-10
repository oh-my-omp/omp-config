import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionRuntime as RuntimeActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { type LegacyToolRenderer, legacyParts, legacyView } from "@oh-my-pi/pi-coding-agent/ui/tools/legacy";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { resolveChildren, setNativeRenderingForTest, type UiKind, type UiNode } from "@oh-my-pi/pi-tui";
import { LANGUAGE_ENV } from "../agent/extensions/_shared/i18n.ts";
import { stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import type { CheckCard, WtCard } from "../agent/extensions/wt-tool/card.ts";
import wtTool from "../agent/extensions/wt-tool/index.ts";
import { MAIN_AGENT } from "./host-fixtures.ts";

type AnyTool = ToolDefinition & { readonly mergeCallAndResult?: boolean };

const runtime: RuntimeActions = new ExtensionRuntime();
const extension = await loadExtensionFromFactory(wtTool, "/tmp", new EventBus(), runtime, "wt-tool");

function toolNamed(name: "wt" | "wt_remove"): AnyTool {
	const tool = extension.tools.get(name)?.definition;
	if (tool === undefined) throw new Error(`${name} was not registered`);
	return tool;
}

function rendererOf(tool: AnyTool): LegacyToolRenderer {
	return {
		renderCall: tool.renderCall?.bind(tool) as LegacyToolRenderer["renderCall"],
		renderResult: tool.renderResult?.bind(tool) as LegacyToolRenderer["renderResult"],
		mergeCallAndResult: tool.mergeCallAndResult,
	};
}

const state = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };

const previousLanguage = process.env[LANGUAGE_ENV];

beforeEach(() => {
	process.env[LANGUAGE_ENV] = "en";
});

afterEach(() => {
	setNativeRenderingForTest(false);
	if (previousLanguage === undefined) delete process.env[LANGUAGE_ENV];
	else process.env[LANGUAGE_ENV] = previousLanguage;
});

function nodesIn(value: unknown): UiNode[] {
	return resolveChildren(value)().flatMap((node) => [node, ...nodesIn(node.children())]);
}

function ofKind<K extends UiKind>(value: unknown, kind: K): UiNode<K>[] {
	return nodesIn(value).filter((node): node is UiNode<K> => node.kind === kind);
}

function spanText(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map((span: { t?: unknown }) => (typeof span.t === "string" ? span.t : "")).join("");
	return "";
}

function shownText(value: unknown): string {
	return nodesIn(value)
		.flatMap((node) => {
			const props: Record<string, unknown> = node.props();
			const kv =
				node.kind === "kv" ? (props.items as { k: unknown; v: unknown }[]).flatMap((item) => [spanText(item.k), spanText(item.v)]) : [];
			return [spanText(props.spans), spanText(props.text), spanText(props.label), spanText(props.detail), spanText(props.head), ...kv];
		})
		.filter((text) => text !== "")
		.join("\n");
}

const statusOf = (value: unknown): { tone: unknown; text: string }[] =>
	ofKind(value, "text")
		.filter((node) => node.key() === "status")
		.map((node) => ({ tone: node.props().tone, text: spanText(node.props().spans) }));

const kvOf = (value: unknown): [string, string][] =>
	ofKind(value, "kv").flatMap((node) => node.props().items.map((item) => [spanText(item.k), spanText(item.v)] as [string, string]));

function draw(
	tool: "wt" | "wt_remove",
	details: WtCard | undefined,
	content: string,
	options: { isError?: boolean; expanded?: boolean; args?: Record<string, unknown> } = {},
) {
	const result = {
		content: [{ type: "text" as const, text: content }],
		...(details === undefined ? {} : { details }),
		...(options.isError ? { isError: true } : {}),
	};
	return legacyParts(rendererOf(toolNamed(tool)), options.args ?? {}, { ...state, expanded: options.expanded ?? false }, result);
}

const QUEUED_CREATE =
	"Queued: a new worktree on branch `acc-wt` is created once this turn ends. End your turn now without further tool calls; the outcome arrives as the next message.";

const check = (overrides: Partial<CheckCard> = {}): CheckCard => ({
	worktree: "/w/acc\t1",
	branch: "acc",
	mainDir: "/repo",
	verdict: "unsafe",
	lost: 3,
	blockers: { total: 0, shown: [] },
	staged: { total: 1, shown: ["M a.ts"] },
	unstaged: { total: 0, shown: [] },
	untracked: { total: 52, shown: Array.from({ length: 50 }, (_unused, index) => `f${index}\x1b[31m`) },
	ignored: { total: 0, shown: [] },
	unmerged: { total: 1, shown: ["abc123 work"] },
	confirm: "c0ffee",
	...overrides,
});

describe("wt and wt_remove tool cards", () => {
	test("in Tern a queued wt shows the queued state and branch from details, and none of the model's instructions", () => {
		setNativeRenderingForTest(true);
		const view = legacyView({ head: { title: "Worktree" } }, draw("wt", { kind: "queued-create", branch: "acc-wt" }, QUEUED_CREATE));
		expect(statusOf(view?.body)).toEqual([{ tone: "info", text: "Queued: the new worktree is created when this turn ends" }]);
		expect(kvOf(view?.body)).toEqual([["Branch", "acc-wt"]]);
		const text = shownText(view?.body);
		expect(text).not.toContain("End your turn");
		expect(ofKind(view?.body, "row")).toEqual([]);
	});

	test("in the terminal the first part is the head row with label and argument summary, then the body", () => {
		const { parts } = draw("wt", { kind: "queued-create", branch: null }, QUEUED_CREATE, { args: { branch: " acc-wt ", confirm: "x" } });
		const [head] = ofKind(parts, "row");
		const [glyph, label, summary] = head?.children() ?? [];
		expect(glyph?.props()).toMatchObject({ name: "status.success", tone: "success" });
		expect(label?.props()).toMatchObject({ spans: [{ t: "Worktree", s: "toolTitle strong" }] });
		expect(summary?.props()).toMatchObject({ tone: "muted", spans: [{ t: "acc-wt  confirmed" }] });
		expect(kvOf(parts)).toEqual([["Branch", "default (wt/<time>)"]]);
	});

	test("before a result the terminal draws a spinner head; Tern draws nothing for the call", () => {
		const renderer = rendererOf(toolNamed("wt_remove"));
		const [call] = legacyParts(renderer, { confirm: "c0ffee" }, { ...state, executionStarted: false }).parts;
		const [head] = ofKind(call, "row");
		expect(head?.children().map((node) => node.kind)).toEqual(["spinner", "text", "text"]);
		expect(head?.children()[2]?.props()).toMatchObject({ tone: "muted", spans: [{ t: "remove" }] });
		setNativeRenderingForTest(true);
		expect(legacyParts(renderer, {}, { ...state, executionStarted: false }).parts).toEqual([]);
	});

	test("already in a worktree: a warning, the worktree facts and the confirm value; a wrong confirm adds an error line", () => {
		const card: WtCard = {
			kind: "in-worktree",
			mismatch: true,
			worktree: "/w/a",
			branch: null,
			head: "abc123 msg",
			uncommitted: 2,
			mainDir: "/repo",
			cleanSource: true,
			confirm: "9f",
		};
		const { parts } = draw("wt", card, "x");
		expect(statusOf(parts).map((status) => status.tone)).toEqual(["warning", "error"]);
		expect(kvOf(parts)).toEqual([
			["Worktree", "/w/a"],
			["Branch", "(detached HEAD)"],
			["HEAD", "abc123 msg"],
			["Uncommitted entries", "2"],
			["Main checkout", "/repo"],
			["worktree.cleanSource", "on: creating anyway resets and cleans this worktree"],
			["Confirm value", "9f"],
		]);
		expect(shownText(parts)).not.toContain("call wt again");
	});

	test("a removal check shows the verdict, sanitized facts and counts, and folds each file list until expanded", () => {
		const { parts } = draw("wt_remove", { kind: "check", check: check() }, "Check only; nothing changed.");
		expect(statusOf(parts)).toEqual([
			{ tone: "info", text: "Check only; nothing changed" },
			{ tone: "warning", text: "UNSAFE: removal permanently deletes 3 entries" },
		]);
		const facts = kvOf(parts);
		expect(facts[0]).toEqual(["Worktree", "/w/acc   1"]);
		expect(facts.find(([key]) => key === "Untracked (deleted)")).toEqual(["Untracked (deleted)", "52"]);
		expect(facts.at(-1)).toEqual(["Confirm value", "c0ffee"]);
		const sections = ofKind(parts, "section");
		expect(sections.map((section) => [section.key(), section.props().collapsed])).toEqual([
			["staged", true],
			["untracked", true],
			["unmerged", true],
		]);
		const untracked = sections[1];
		expect(ofKind(untracked, "item")[0]?.props().label).toBe("f0");
		expect(ofKind(untracked, "text").at(-1)?.props().spans).toEqual([{ t: "… and 2 more" }]);
		const opened = ofKind(draw("wt_remove", { kind: "check", check: check() }, "x", { expanded: true }).parts, "section");
		expect(opened.every((section) => section.props().collapsed === false)).toBe(true);
		expect(shownText(parts)).not.toContain("call wt_remove again");
	});

	test("each verdict and refusal has its own tone; blockers are listed open", () => {
		const verdicts = (["safe", "unsafe", "blocked"] as const).map(
			(verdict) => statusOf(draw("wt_remove", { kind: "check", check: check({ verdict }) }, "x").parts)[1]?.tone,
		);
		expect(verdicts).toEqual(["success", "warning", "error"]);
		const mismatch = draw("wt_remove", { kind: "confirm-mismatch", check: check() }, "x", { isError: true }).parts;
		expect(statusOf(mismatch)[0]).toEqual({
			tone: "error",
			text: "The confirm value does not match the worktree's current state; nothing was queued",
		});
		expect(ofKind(mismatch, "icon")[0]?.props()).toMatchObject({ name: "status.error", tone: "error" });
		const inUse = draw("wt_remove", { kind: "in-use", blockers: ["background job 7 still running: build"] }, "x", { isError: true }).parts;
		expect(statusOf(inUse)[0]?.tone).toBe("error");
		const [blockers] = ofKind(inUse, "section");
		expect(blockers?.props().collapsed).toBe(false);
		expect(ofKind(blockers, "item").map((item) => item.props().label)).toEqual(["background job 7 still running: build"]);
	});

	test("a queued removal names the worktree, the kept branch and where the session goes", () => {
		const { parts } = draw("wt_remove", { kind: "queued-remove", worktree: "/w/a", branch: "acc", mainDir: "/repo" }, "Queued removal");
		expect(statusOf(parts)[0]?.tone).toBe("info");
		expect(kvOf(parts)).toEqual([
			["Worktree", "/w/a"],
			["Branch (kept)", "acc"],
			["Main checkout", "/repo"],
		]);
	});

	test("every blocked reason and a failure read as people text, in the omomp language", () => {
		const reasons: WtCard[] = [
			{ kind: "blocked", why: { kind: "not-eligible" } },
			{ kind: "blocked", why: { kind: "vibe" } },
			{ kind: "blocked", why: { kind: "already-queued", request: "remove" } },
			{ kind: "blocked", why: { kind: "host", reason: "the interactive\tTUI is gone" } },
			{ kind: "blocked", why: { kind: "collab-guest" } },
			{ kind: "error", error: "boom" },
		];
		const texts = reasons.map((card) => statusOf(draw("wt", card, "x", { isError: true }).parts)[0]?.text);
		expect(texts).toEqual([
			"Only the main session of the interactive TUI can use this tool",
			"The session is in vibe mode; nothing was queued",
			"worktree removal is already queued for the end of this turn",
			"the interactive   TUI is gone",
			"Session moves are host-only during a collab session",
			"Failed",
		]);
		process.env[LANGUAGE_ENV] = "zh";
		const zh = draw("wt", { kind: "blocked", why: { kind: "already-queued", request: "create" } }, "x", { isError: true }).parts;
		expect(statusOf(zh)[0]?.text).toBe("/wt已排队，等本轮结束执行");
		expect(ofKind(zh, "row")[0]?.children()[1]?.props()).toMatchObject({ spans: [{ t: "工作树", s: "toolTitle strong" }] });
	});

	test("a result without wt details keeps Tern's generic card; the terminal shows the head and the result text", () => {
		const { parts } = draw("wt", undefined, "legacy\ttext", { isError: true });
		expect(ofKind(parts, "icon")[0]?.props()).toMatchObject({ name: "status.error", tone: "error" });
		expect(ofKind(parts, "text").at(-1)?.props()).toMatchObject({ tone: "error", spans: [{ t: "legacy   text" }] });
		setNativeRenderingForTest(true);
		expect(draw("wt_remove", undefined, "legacy").parts).toEqual([]);
	});

	test("the tool itself returns the same model text with a typed details variant", async () => {
		const ctx = stubExtensionContext({ mode: "print", agent: MAIN_AGENT });
		const result = await toolNamed("wt_remove").execute("call-1", {}, undefined, undefined, ctx);
		expect(result.content).toEqual([{ type: "text", text: "wt_remove: only the main session of the interactive TUI can use this tool." }]);
		expect(result.isError).toBe(true);
		expect(result.details).toEqual({ kind: "blocked", why: { kind: "not-eligible" } });
	});
});
