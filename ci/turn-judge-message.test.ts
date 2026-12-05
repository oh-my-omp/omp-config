import { describe, expect, test } from "bun:test";
import type { CustomMessage, ExtensionAPI, MessageRenderer } from "@oh-my-pi/pi-coding-agent";
import { resolveChildren, type UiKind, type UiNode } from "@oh-my-pi/pi-tui";
import turnJudge from "../agent/extensions/turn-judge/index.ts";
import { type PromptDetails, promptLine } from "../agent/extensions/turn-judge/message.ts";

function registeredRenderer(): MessageRenderer {
	const renderers = new Map<string, MessageRenderer>();
	// SAFETY: turnJudge only calls on, registerMessageRenderer, events and logger while it registers.
	const pi = {
		events: {},
		on: () => {},
		registerMessageRenderer: (customType: string, renderer: MessageRenderer) => {
			renderers.set(customType, renderer);
		},
		logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
	} as unknown as ExtensionAPI;
	turnJudge(pi);
	const renderer = renderers.get("turn-judge");
	if (renderer === undefined) throw new Error("turn-judge registered no message renderer");
	return renderer;
}

function render(details: unknown, content = "TJ231-RULE-HELD"): readonly UiNode[] {
	const message: CustomMessage<unknown> = {
		role: "custom",
		customType: "turn-judge",
		content,
		display: true,
		details,
		attribution: "agent",
		timestamp: 1_700_000_000_000,
	};
	const theme: Parameters<MessageRenderer>[2] = Object.create(null);
	return resolveChildren(registeredRenderer()(message, { expanded: false }, theme))();
}

function nodeOf<K extends UiKind>(node: UiNode | undefined, kind: K): UiNode<K> {
	if (node === undefined || node.kind !== kind) throw new Error(`expected a ${kind} node, got ${node?.kind ?? "nothing"}`);
	const narrowed: UiNode<K> = node as UiNode<K>;
	return narrowed;
}

const judgment = {
	judge: "gpt-talk-only",
	rule: "held",
	scores: [
		{ question: "says_remaining", p: 0.8123 },
		{ question: "announces_future", p: 0.31 },
	],
	prompt: "TJ231-RULE-HELD\tkeep\x1b[31m going",
};

describe("turn-judge message renderer", () => {
	test("one judgment renders an info section headed by the judge, rule and scores, with the injected prompt as its body", () => {
		const details: PromptDetails = { inject: "system", judgments: [judgment] };
		const nodes = render(details);
		expect(nodes).toHaveLength(1);
		const section = nodeOf(nodes[0], "section");
		expect(section.props().tone).toBe("info");
		const head = section.props().head;
		const spans = Array.isArray(head) ? head : [];
		expect(spans.map((span) => span.s)).toEqual(["strong", "muted"]);
		expect(spans[0]?.t).toBe(promptLine(judgment));
		expect(spans[0]?.t).toContain("gpt-talk-only");
		expect(spans[0]?.t).toContain("when.held");
		expect(spans[0]?.t).toContain("says_remaining 0.81 · announces_future 0.31");
		const body = section.children();
		expect(body.map((node) => node.kind)).toEqual(["md"]);
		expect(nodeOf(body[0], "md").props().text).toBe("TJ231-RULE-HELD   keep going");
	});

	test("a subagent delivery that joined several judgments renders one section per judgment", () => {
		const details: PromptDetails = {
			inject: "system",
			deliveryId: "d-1",
			judgments: [judgment, { ...judgment, judge: "second", rule: "other", prompt: "B" }],
		};
		const [col] = render(details, "A\n\nB");
		const sections = nodeOf(col, "col").children();
		expect(sections.map((node) => node.kind)).toEqual(["section", "section"]);
		const heads = sections.map((node) => {
			const head = nodeOf(node, "section").props().head;
			return Array.isArray(head) ? head[0]?.t : head;
		});
		expect(heads[1]).toContain("second");
		expect(heads[1]).toContain("when.other");
	});

	test("a message without judgment details keeps the host's default card", () => {
		expect(render(undefined)).toEqual([]);
		expect(render({ deliveryId: "d-legacy" })).toEqual([]);
	});
});
