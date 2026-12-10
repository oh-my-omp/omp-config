import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionRuntime as RuntimeActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { getAgentDir, getPluginsDir } from "@oh-my-pi/pi-utils/dirs";
import omompChangelog from "../../agent/extensions/omomp-changelog/index.ts";
import { commandContext, loggerOf, uiContext } from "../host-fixtures.ts";

const sent: { message: unknown; options: unknown }[] = [];
const runtime: RuntimeActions = new ExtensionRuntime();
runtime.sendMessage = (message, options) => {
	sent.push({ message, options });
};
const extension = await loadExtensionFromFactory(
	(api) => {
		api.logger = loggerOf();
		omompChangelog(api);
	},
	process.cwd(),
	new EventBus(),
	runtime,
	"omomp-changelog",
);
const command = extension.commands.get("omomp-changelog");
if (command === undefined) throw new Error("omomp-changelog registered no command");
await command.handler(
	"last 1",
	commandContext(uiContext(), async () => {}),
);
console.log(JSON.stringify({ agentDir: getAgentDir(), pluginsDir: getPluginsDir(), sent }));
