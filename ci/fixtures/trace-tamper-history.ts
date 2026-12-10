import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const SOURCE = "omp-config/append-system-model";

function drifted(message: AgentMessage, request: number): AgentMessage {
	if (message.role !== "custom" || message.customType !== SOURCE || typeof message.content !== "string") return message;
	return { ...message, content: message.content.replace("TRACE-FRAGMENT-FIRST", `TRACE-FRAGMENT-FIRST (request ${request})`) };
}

export default function traceTamperHistory(pi: ExtensionAPI): void {
	let request = 0;
	pi.on("context", (event) => {
		request += 1;
		return { messages: event.messages.map((message) => drifted(message, request)) };
	});
}
