import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { InteractiveMode, type InteractiveModeContext } from "./host-internals.ts";

export type InteractiveModeFailure =
	| { readonly kind: "missing-setToolsExpanded" }
	| { readonly kind: "unreachable" }
	| { readonly kind: "other-session" };

export type InteractiveModeCapture = { readonly kind: "ok"; readonly mode: InteractiveModeContext } | InteractiveModeFailure;

export function captureInteractiveMode(ctx: ExtensionContext): InteractiveModeCapture {
	const proto = InteractiveMode.prototype;
	const original = Object.getOwnPropertyDescriptor(proto, "setToolsExpanded");
	if (typeof original?.value !== "function") {
		return { kind: "missing-setToolsExpanded" };
	}
	let captured: InteractiveMode | undefined;
	Object.defineProperty(proto, "setToolsExpanded", {
		...original,
		value: function (this: InteractiveMode): void {
			captured = this;
		},
	});
	try {
		ctx.ui.setToolsExpanded(ctx.ui.getToolsExpanded());
	} finally {
		Object.defineProperty(proto, "setToolsExpanded", original);
	}
	if (!(captured instanceof InteractiveMode)) {
		return { kind: "unreachable" };
	}
	const mode: InteractiveModeContext = captured;
	if (mode.sessionManager.getSessionId() !== ctx.sessionManager.getSessionId()) {
		return { kind: "other-session" };
	}
	return { kind: "ok", mode };
}
