import { type Agent, type WireTools, wireToolsHash } from "@oh-my-pi/pi-agent-core";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createDeltaStream, type Delta } from "../../extensions/_shared/omomp-shared/context-delta.ts";
import { headToRepeat, promptEdits, renderEdit, sessionOf } from "./sent-prompt.ts";

const PREAMBLE =
	"These tools stay declared as an earlier request declared them. Read each declaration with these edits; calls are checked against the edited form:";

type Tools = WireTools["tools"];
type Tool = Tools[number];

interface Held {
	readonly sent: WireTools;
	readonly folded: WireTools;
}

function samePlainSpec(sent: Tool, current: Tool): boolean {
	const { description: _sentText, parameters: _sentParameters, examples: _sentExamples, ...sentSpec } = sent;
	const { description: _text, parameters: _parameters, examples: _examples, ...currentSpec } = current;
	return Bun.deepEquals(sentSpec, currentSpec);
}

function pairs(sent: Tools, current: Tools): readonly (readonly [Tool, Tool])[] | undefined {
	if (sent.length !== current.length) return undefined;
	const byName = new Map(current.map((tool) => [tool.name, tool]));
	const paired: (readonly [Tool, Tool])[] = [];
	for (const tool of sent) {
		const counterpart = byName.get(tool.name);
		if (counterpart === undefined || !samePlainSpec(tool, counterpart)) return undefined;
		paired.push([tool, counterpart]);
	}
	return paired;
}

function samePairs(sent: WireTools, current: WireTools): readonly (readonly [Tool, Tool])[] | undefined {
	if (
		sent.modelKey !== current.modelKey ||
		sent.dialect !== current.dialect ||
		sent.intentTracing !== current.intentTracing ||
		sent.pruned !== current.pruned ||
		pairs(sent.standby, current.standby) === undefined
	) {
		return undefined;
	}
	return pairs(sent.tools, current.tools);
}

function declaration(tool: Tool): readonly string[] {
	return [tool.description, JSON.stringify(tool.parameters, null, 2)];
}

function toolsDelta(sent: WireTools | undefined, current: WireTools | undefined): Delta {
	const paired = sent && current && samePairs(sent, current);
	if (!paired) return { kind: "none" };
	const edits = paired.flatMap(([before, now]) =>
		promptEdits(declaration(before), declaration(now)).map((edit) => `Tool \`${now.name}\`: ${renderEdit(edit)}`),
	);
	return edits.length === 0 ? { kind: "none" } : { kind: "text", body: [PREAMBLE, ...edits].join("\n\n") };
}

export function sameToolSet(sent: WireTools, current: WireTools): boolean {
	return samePairs(sent, current) !== undefined;
}

export interface SentTools {
	settle(agent: Agent, sent: WireTools | undefined): void;
	deliver(): void;
}

export function keepSentTools(pi: ExtensionAPI): SentTools {
	const deltas = createDeltaStream("omp-config/sent-tools");
	let held: Held | undefined;

	const settle = (agent: Agent, sent: WireTools | undefined): void => {
		const current = agent.wireTools;
		if (held !== undefined && current !== held.sent) held = undefined;
		if (held !== undefined) {
			if (sent !== undefined) return;
			agent.setWireTools(held.folded);
			held = undefined;
		} else if (sent && current && wireToolsHash(sent) !== wireToolsHash(current) && samePairs(sent, current)) {
			agent.setWireTools(sent);
			held = { sent, folded: current };
		}
	};

	return {
		settle,
		deliver() {
			pi.on("turn_start", () => deltas.turnStarted());
			pi.on("before_agent_start", (event, ctx) => {
				if (event.reason === "revive") return;
				const sent = headToRepeat(ctx)?.wire;
				return deltas.atPrompt(ctx, sent === undefined ? { kind: "none" } : toolsDelta(sent, sessionOf(ctx)?.agent.liveWireTools()));
			});
			pi.on("tool_result", (_event, ctx) => {
				if (held === undefined) return;
				return deltas.afterTools(ctx, toolsDelta(held.sent, sessionOf(ctx)?.agent.liveWireTools()));
			});
		},
	};
}
