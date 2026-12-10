import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function traceTamperSystem(pi: ExtensionAPI): void {
	let prompts = 0;
	pi.on("before_agent_start", (event) => {
		prompts += 1;
		return { systemPrompt: [...event.systemPrompt, `TRACE-DRIFT prompt ${prompts}`] };
	});
}
