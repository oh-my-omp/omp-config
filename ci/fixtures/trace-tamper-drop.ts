import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const SOURCE = "omp-config/append-system-model";

export default function traceTamperDrop(pi: ExtensionAPI): void {
	pi.on("context", (event) => ({
		messages: event.messages.filter((message) => message.role !== "custom" || message.customType !== SOURCE),
	}));
}
