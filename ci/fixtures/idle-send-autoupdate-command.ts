import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionRuntime as RuntimeActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import ompConfigAutoupdate from "../../agent/extensions/omp-config-autoupdate/index.ts";
import { commandContext, loggerOf, uiContext } from "../host-fixtures.ts";

const sent: { message: unknown; options: unknown }[] = [];
const runtime: RuntimeActions = new ExtensionRuntime();
runtime.sendMessage = (message, options) => {
	sent.push({ message, options });
};
const extension = await loadExtensionFromFactory(
	(api) => {
		api.logger = loggerOf();
		ompConfigAutoupdate(api);
	},
	process.cwd(),
	new EventBus(),
	runtime,
	"omp-config-autoupdate",
);
const command = extension.commands.get("omp-config-autoupdate");
if (command === undefined) throw new Error("omp-config-autoupdate registered no command");
await command.handler(
	"run",
	commandContext(uiContext(), async () => {}),
);
console.log(JSON.stringify({ agentDir: getAgentDir(), sent }));
