import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { callerSession } from "./caller-session.ts";

type BasePromptRewrite = (base: readonly string[]) => readonly string[];

const REWRITES_SYMBOL = Symbol.for("omomp/base-prompt-rewrites");

function sharedRewrites(): WeakMap<WeakKey, BasePromptRewrite> {
	const existing: unknown = Reflect.get(globalThis, REWRITES_SYMBOL);
	if (existing instanceof WeakMap) return existing;
	const created = new WeakMap<WeakKey, BasePromptRewrite>();
	Reflect.set(globalThis, REWRITES_SYMBOL, created);
	return created;
}

export function registerBasePromptRewrite(ctx: ExtensionContext, rewrite: BasePromptRewrite): void {
	sharedRewrites().set(ctx.sessionManager, rewrite);
}

export function rewriteBasePrompt(ctx: ExtensionContext, base: readonly string[]): readonly string[] {
	return sharedRewrites().get(ctx.sessionManager)?.(base) ?? base;
}

export async function promptRebuildSettled(ctx: ExtensionContext): Promise<void> {
	await callerSession(ctx)?.runToolRegistryMutation(async () => undefined);
}
