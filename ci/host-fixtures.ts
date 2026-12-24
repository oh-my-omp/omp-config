import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AgentSession, ExtensionAgentIdentity, ExtensionCommandContext, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import type { AgentSessionHandle, AgentSessionManagerHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { type ReadonlySessionManager, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ToolChoiceQueue } from "@oh-my-pi/pi-coding-agent/session/tool-choice-queue";
import { logger } from "@oh-my-pi/pi-utils";
import { stubExtensionContext, UnstubbedHostMember } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";

type LogMethods = Pick<typeof logger, "error" | "warn" | "info" | "debug">;
type SessionMembers = {
	readonly sessionManager?: Partial<AgentSessionManagerHandle>;
	readonly settings?: Settings;
	readonly dispose?: AgentSessionHandle["dispose"];
	readonly runToolRegistryMutation?: AgentSession["runToolRegistryMutation"];
	readonly getPromptCacheStatus?: AgentSession["getPromptCacheStatus"];
	readonly agent?: AgentSession["agent"];
	readonly baseSystemPrompt?: AgentSession["baseSystemPrompt"];
	readonly headChangeHeld?: AgentSession["headChangeHeld"];
	readonly toolChoiceQueue?: AgentSession["toolChoiceQueue"];
	readonly getToolByName?: AgentSession["getToolByName"];
};

export const MAIN_AGENT: ExtensionAgentIdentity = { kind: "main", id: "main", name: "main", depth: 0 };

export function uiContext(overrides: Partial<Omit<ExtensionUIContext, "theme">> = {}): ExtensionUIContext {
	return Object.assign(
		createNoOpUIContext(() => false),
		overrides,
	);
}

export function sessionManagerOf(cwd: string, overrides: Partial<ReadonlySessionManager> = {}): ReadonlySessionManager {
	return Object.assign(SessionManager.inMemory(cwd), overrides);
}

export function loggerOf(overrides: Partial<LogMethods> = {}): typeof logger {
	const quiet = (): void => {};
	return { ...logger, error: quiet, warn: quiet, info: quiet, debug: quiet, ...overrides };
}

export function inertTimer(): Timer {
	const timer = setTimeout(() => {}, 0);
	clearTimeout(timer);
	return timer;
}

export function commandContext(ui: ExtensionUIContext, waitForIdle: ExtensionCommandContext["waitForIdle"]): ExtensionCommandContext {
	const unstubbed = (member: string) => (): never => {
		throw new UnstubbedHostMember("ExtensionCommandContext", member);
	};
	return Object.assign(stubExtensionContext({ ui }), {
		waitForIdle,
		newSession: unstubbed("newSession"),
		branch: unstubbed("branch"),
		navigateTree: unstubbed("navigateTree"),
		switchSession: unstubbed("switchSession"),
		reload: unstubbed("reload"),
	});
}

export function sessionHandle(members: SessionMembers): AgentSessionHandle {
	// SAFETY: the code under test reads only these members of a registered session; the rest of the handle is never touched.
	return members as unknown as AgentSessionHandle;
}

export function promptSession(
	sessionManager: ReadonlySessionManager,
	prompt: readonly string[],
	runToolRegistryMutation: AgentSession["runToolRegistryMutation"] = (mutation) => Promise.resolve().then(mutation),
): AgentSessionHandle {
	return sessionHandle({
		sessionManager,
		agent: new Agent({ initialState: { systemPrompt: [...prompt] } }),
		baseSystemPrompt: [...prompt],
		headChangeHeld: false,
		toolChoiceQueue: new ToolChoiceQueue(),
		getToolByName: () => undefined,
		getPromptCacheStatus: () => undefined,
		runToolRegistryMutation,
	});
}
