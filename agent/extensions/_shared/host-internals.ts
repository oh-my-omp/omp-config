import { stripVTControlCharacters } from "node:util";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { isUiNode, type JSXNode } from "@oh-my-pi/pi-tui";

export { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
export { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
export { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
export { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
export type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
export { type ReplayContext, type ReplayTarget, UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
export { isUserInterruptAbort } from "@oh-my-pi/pi-coding-agent/session/messages";
export { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
export { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
export { isTaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";

export type PresentFactory = Parameters<InteractiveModeContext["present"]>[0];

function nodeText(node: JSXNode, out: string[]): void {
	if (node === null || node === undefined || typeof node === "boolean") return;
	if (typeof node === "string" || typeof node === "number") {
		out.push(String(node));
		return;
	}
	if (typeof node === "function") {
		nodeText(node(), out);
		return;
	}
	if (isUiNode(node)) {
		const props = node.props();
		if ("text" in props && typeof props.text === "string") out.push(props.text);
		else if ("spans" in props && Array.isArray(props.spans)) out.push(props.spans.map((span) => span.t).join(""));
		for (const child of node.children()) nodeText(child, out);
		return;
	}
	for (const item of node) nodeText(item, out);
}

export function presentedText(factory: PresentFactory): string[] {
	const parts: string[] = [];
	nodeText(factory(), parts);
	const text = stripVTControlCharacters(parts.join("\n")).trim();
	return text ? [text] : [];
}
