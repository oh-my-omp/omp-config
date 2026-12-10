import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionRuntime as RuntimeActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { stubExtensionContext } from "../../agent/extensions/_shared/omomp-shared/host-stub.ts";
import omompChangelog from "../../agent/extensions/omomp-changelog/index.ts";
import { loggerOf, MAIN_AGENT, uiContext } from "../host-fixtures.ts";

await Settings.init({ inMemory: true });

const sent: { message: unknown; options: unknown }[] = [];
const widgets: { key: string; content: unknown }[] = [];
const warnings: { message: string; context: unknown }[] = [];
const runtime: RuntimeActions = new ExtensionRuntime();
runtime.sendMessage = (message, options) => {
	sent.push({ message, options });
};
const extension = await loadExtensionFromFactory(
	(api) => {
		api.logger = loggerOf({
			warn: (message, context) => {
				warnings.push({ message, context });
			},
		});
		omompChangelog(api);
	},
	process.cwd(),
	new EventBus(),
	runtime,
	"omomp-changelog",
);
const ctx = stubExtensionContext({
	agent: MAIN_AGENT,
	hasUI: true,
	ui: uiContext({
		setWidget: (key, content) => {
			widgets.push({ key, content });
		},
	}),
});
for (const handler of extension.handlers.get("session_start") ?? []) await handler({ type: "session_start" }, ctx);
console.log(
	JSON.stringify({
		renderers: [...extension.messageRenderers.keys()],
		sent,
		widgets,
		warnings,
		handlers: [...extension.handlers.keys()],
	}),
);
