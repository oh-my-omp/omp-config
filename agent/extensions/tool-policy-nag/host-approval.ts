import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { resolveApproval, resolveApprovalFromContext } from "@oh-my-pi/pi-coding-agent/tools/approval";
import type { ToolBaseContext } from "@oh-my-pi/pi-coding-agent/tools/context";
import { callerSession } from "../_shared/caller-session.ts";

export function hostDenies(ctx: ExtensionContext, toolName: string, input: unknown): boolean {
	const session = callerSession(ctx);
	const tool = session?.getToolByName(toolName);
	if (session === undefined || tool === undefined) return false;
	const settings = session.settings;
	const { userPolicies } = resolveApprovalFromContext({ settings });
	const context: ToolBaseContext & Pick<AgentToolContext, "toolNames"> = {
		sessionManager: ctx.sessionManager,
		modelRegistry: ctx.modelRegistry,
		model: ctx.model,
		isIdle: () => ctx.isIdle(),
		hasQueuedMessages: () => ctx.hasPendingMessages(),
		abort: () => ctx.abort(),
		settings,
		toolNames: session.getActiveToolNames(),
	};
	return resolveApproval(tool, input, "yolo", userPolicies, undefined, undefined, context).policy === "deny";
}
