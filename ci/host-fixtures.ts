import type { ExtensionAgentIdentity, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { type ReadonlySessionManager, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";

type LogMethods = Pick<typeof logger, "error" | "warn" | "info" | "debug">;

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
