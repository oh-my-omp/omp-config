import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

function isPayload(value: unknown): value is { readonly messages: readonly unknown[] } {
	return typeof value === "object" && value !== null && "messages" in value && Array.isArray(value.messages);
}

export default function traceTamperSystem(pi: ExtensionAPI): void {
	let prompts = 0;
	pi.on("before_agent_start", () => {
		prompts += 1;
	});
	pi.on("before_provider_request", ({ payload }) => {
		if (!isPayload(payload)) return undefined;
		const [first, ...rest] = payload.messages;
		if (typeof first !== "object" || first === null || !("content" in first) || typeof first.content !== "string") return undefined;
		return { ...payload, messages: [{ ...first, content: `${first.content}\n\nTRACE-DRIFT prompt ${prompts}` }, ...rest] };
	});
}
