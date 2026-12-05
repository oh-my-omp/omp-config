import { describe, expect, test } from "bun:test";
import type { CustomMessage, ExtensionAPI, MessageRenderer } from "@oh-my-pi/pi-coding-agent";
import { resolveChildren, type UiKind, type UiNode } from "@oh-my-pi/pi-tui";
import wtTool from "../agent/extensions/wt-tool/index.ts";
import { type WtOutcome, wtContent } from "../agent/extensions/wt-tool/message.ts";

function registeredRenderer(): MessageRenderer {
	const renderers = new Map<string, MessageRenderer>();
	// SAFETY: wtTool only calls on, registerTool, registerMessageRenderer and logger while it registers.
	const pi = {
		on: () => {},
		registerTool: () => {},
		registerMessageRenderer: (customType: string, renderer: MessageRenderer) => {
			renderers.set(customType, renderer);
		},
		logger: { info: () => {}, warn: () => {} },
	} as unknown as ExtensionAPI;
	wtTool(pi);
	const renderer = renderers.get("wt-tool");
	if (renderer === undefined) throw new Error("wt-tool registered no message renderer");
	return renderer;
}

function message(outcome: WtOutcome | undefined): CustomMessage<unknown> {
	return {
		role: "custom",
		customType: "wt-tool",
		content: outcome === undefined ? "legacy" : wtContent(outcome),
		display: true,
		details: outcome,
		attribution: "agent",
		timestamp: 1_700_000_000_000,
	};
}

function render(outcome: WtOutcome | undefined, expanded = false): UiNode | undefined {
	const theme: Parameters<MessageRenderer>[2] = Object.create(null);
	const [node] = resolveChildren(registeredRenderer()(message(outcome), { expanded }, theme))();
	return node;
}

function nodeOf<K extends UiKind>(node: UiNode | undefined, kind: K): UiNode<K> {
	if (node === undefined || node.kind !== kind) throw new Error(`expected a ${kind} node, got ${node?.kind ?? "nothing"}`);
	const narrowed: UiNode<K> = node as UiNode<K>;
	return narrowed;
}

const childOf = (node: UiNode, kind: UiKind): UiNode | undefined => node.children().find((child) => child.kind === kind);

const kvValues = (section: UiNode): unknown[] =>
	nodeOf(childOf(section, "kv"), "kv")
		.props()
		.items.map((item) => item.v);

const created: WtOutcome = {
	kind: "created",
	from: "/repo",
	to: "/worktrees/issue-1\t",
	branch: "wt/issue-1",
	output: ["Connecting to MCP servers: windows-mcp…", "Created worktree\n\x1b[31mon branch\x1b[0m wt/issue-1"],
};

describe("wt-tool message renderer", () => {
	test("a moved session renders a success section whose kv lists both directories and the branch", () => {
		const section = nodeOf(render(created), "section");
		expect(section.props().tone).toBe("success");
		const head = section.props().head;
		expect(Array.isArray(head) ? head.map((span) => span.s) : head).toEqual(["strong"]);
		expect(kvValues(section)).toEqual([[{ t: "/repo", s: "path" }], [{ t: "/worktrees/issue-1   ", s: "path" }], [{ t: "wt/issue-1" }]]);
	});

	test("the /wt output is a collapsed list of sanitized lines that opens when the message is expanded", () => {
		const collapsed = nodeOf(childOf(nodeOf(render(created), "section"), "section"), "section");
		expect(collapsed.props().collapsed).toBe(true);
		const opened = nodeOf(childOf(nodeOf(render(created, true), "section"), "section"), "section");
		expect(opened.props().collapsed).toBe(false);
		const items = nodeOf(childOf(opened, "list"), "list")
			.children()
			.map((item) => nodeOf(item, "item").props().label);
		expect(items).toEqual(["Connecting to MCP servers: windows-mcp…", "Created worktree", "on branch wt/issue-1"]);
	});

	test("each failure kind renders an error or warning section, with the reason as the last kv value", () => {
		const cases: readonly (readonly [WtOutcome, "warning" | "error"])[] = [
			[{ kind: "not-created", cwd: "/repo", output: [] }, "warning"],
			[{ kind: "removal-stopped", cwd: "/w", worktree: "/w", reason: "a job is running" }, "warning"],
			[{ kind: "move-failed", mainDir: "/repo", cwd: "/w", worktree: "/w", output: ["Error: nope"] }, "error"],
			[{ kind: "not-removed", mainDir: "/repo", worktree: "/w", reason: "HEAD moved" }, "warning"],
			[{ kind: "removal-failed", mainDir: "/repo", worktree: "/w", error: "busy", exists: true }, "error"],
			[{ kind: "not-run", request: "create", reason: "the interactive TUI instance is not reachable" }, "error"],
			[{ kind: "failed", request: "remove", error: "boom" }, "error"],
			[{ kind: "cancelled", request: "create" }, "warning"],
		];
		const tones: unknown[] = cases.map(([outcome]) => [outcome.kind, nodeOf(render(outcome), "section").props().tone]);
		expect(tones).toEqual(cases.map(([outcome, tone]) => [outcome.kind, tone]));
		expect(kvValues(nodeOf(render(cases[1]?.[0]), "section")).at(-1)).toEqual([{ t: "a job is running" }]);
		expect(kvValues(nodeOf(render(cases[5]?.[0]), "section"))).toEqual([[{ t: "the interactive TUI instance is not reachable" }]]);
		expect(childOf(nodeOf(render({ kind: "cancelled", request: "create" }), "section"), "kv")).toBeUndefined();
	});

	test("a removed worktree reports the main checkout, the removed path, the branch and its state", () => {
		const section = nodeOf(
			render({ kind: "removed", mainDir: "/repo", worktree: "/w", branch: "wt/a", branchState: "kept", unmerged: 2 }),
			"section",
		);
		expect(section.props().tone).toBe("success");
		const values = kvValues(section);
		expect(values.slice(0, 3)).toEqual([[{ t: "/repo", s: "path" }], [{ t: "/w", s: "path" }], [{ t: "wt/a" }]]);
		expect(values).toHaveLength(4);
	});

	test("a message without wt details keeps the host's default card", () => {
		expect(render(undefined)).toBeUndefined();
	});
});

describe("wt-tool message content", () => {
	test("the model-facing content stays byte-identical for every outcome", () => {
		expect(wtContent(created)).toBe(
			"New worktree created; this session moved from `/repo` to `/worktrees/issue-1\t`. Continue the task there.\nConnecting to MCP servers: windows-mcp…\nCreated worktree\n\x1b[31mon branch\x1b[0m wt/issue-1",
		);
		expect(wtContent({ kind: "not-created", cwd: "/repo", output: [] })).toBe(
			"No worktree was created; the session is still in `/repo`.\n(it showed nothing)",
		);
		expect(wtContent({ kind: "removal-stopped", cwd: "/w", worktree: "/w", reason: "x." })).toBe(
			"Worktree removal stopped before anything changed: x.\nThe session is still in `/w` and `/w` is untouched.",
		);
		expect(wtContent({ kind: "move-failed", mainDir: "/repo", cwd: "/w", worktree: "/w", output: ["Error: e"] })).toBe(
			"Worktree removal stopped: `/move /repo` did not move the session; it is in `/w` and `/w` is untouched. What /move showed the user:\nError: e",
		);
		expect(wtContent({ kind: "not-removed", mainDir: "/repo", worktree: "/w", reason: "y." })).toBe(
			"The session moved to the main checkout `/repo`. Continue the task there.\nThe worktree was NOT removed: y.\n`/w` is untouched.",
		);
		expect(wtContent({ kind: "removal-failed", mainDir: "/repo", worktree: "/w", error: null, exists: true })).toBe(
			"The session moved to the main checkout `/repo`. Continue the task there.\nRemoving the worktree failed: the removal reported success but the directory still exists; `/w` still exists.",
		);
		expect(wtContent({ kind: "removal-failed", mainDir: "/repo", worktree: "/w", error: "the removal was refused", exists: false })).toBe(
			"The session moved to the main checkout `/repo`. Continue the task there.\nRemoving the worktree failed: the removal was refused; `/w` is gone.",
		);
		expect(wtContent({ kind: "removed", mainDir: "/repo", worktree: "/w", branch: "b", branchState: "kept", unmerged: 0 })).toBe(
			"The session moved to the main checkout `/repo`. Continue the task there.\nRemoved the worktree `/w`. Branch `b` is kept. All its commits are reachable from the main checkout's HEAD.",
		);
		expect(wtContent({ kind: "removed", mainDir: "/repo", worktree: "/w", branch: "b", branchState: "kept", unmerged: 3 })).toBe(
			"The session moved to the main checkout `/repo`. Continue the task there.\nRemoved the worktree `/w`. Branch `b` is kept. It has 3 commit(s) not reachable from the main checkout's HEAD.",
		);
		expect(wtContent({ kind: "removed", mainDir: "/repo", worktree: "/w", branch: "b", branchState: "gone", unmerged: 0 })).toBe(
			"The session moved to the main checkout `/repo`. Continue the task there.\nRemoved the worktree `/w`. Branch `b` no longer exists.",
		);
		expect(wtContent({ kind: "removed", mainDir: "/repo", worktree: "/w", branch: "b", branchState: "unknown", unmerged: 0 })).toBe(
			"The session moved to the main checkout `/repo`. Continue the task there.\nRemoved the worktree `/w`. Could not check whether branch `b` still exists.",
		);
		expect(wtContent({ kind: "not-run", request: "create", reason: "r" })).toBe("The queued /wt did not run: r");
		expect(wtContent({ kind: "failed", request: "remove", error: "e" })).toBe("The queued worktree removal failed: e");
		expect(wtContent({ kind: "cancelled", request: "create" })).toBe(
			"The queued /wt was cancelled because the user interrupted the turn; nothing changed.",
		);
	});
});
