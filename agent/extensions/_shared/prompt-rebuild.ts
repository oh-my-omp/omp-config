import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { callerSession } from "./caller-session.ts";

export async function promptRebuildSettled(ctx: ExtensionContext): Promise<void> {
	await callerSession(ctx)?.runToolRegistryMutation(async () => undefined);
}
