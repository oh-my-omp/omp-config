import { type WireTools, wireModelKey } from "@oh-my-pi/pi-agent-core";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { headHashes, type PersistedHead, type PersistedHeadData, persistedHeadOf } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { structuredPatchHunks } from "@oh-my-pi/pi-natives";
import { callerSession } from "../../extensions/_shared/caller-session.ts";

const SENT_HEAD_ENTRY = "omp-config/system-prompt-replace.sent";

export interface Edit {
	readonly original: string;
	readonly replacement: string;
}

export function samePrompt(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((block, index) => block === right[index]);
}

export function sessionOf(ctx: ExtensionContext): AgentSession | undefined {
	return callerSession(ctx);
}

function newestSentHead(ctx: ExtensionContext): PersistedHead | undefined {
	if (ctx.model === undefined) return undefined;
	const modelKey = wireModelKey(ctx.model);
	const branch = ctx.sessionManager.getBranch();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.type !== "custom" || entry.customType !== SENT_HEAD_ENTRY) continue;
		const head = persistedHeadOf(entry.data);
		if (head?.modelKey === modelKey) return head;
	}
	return undefined;
}

function compactedSinceReply(ctx: ExtensionContext): boolean {
	const branch = ctx.sessionManager.getBranch();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.type === "compaction") return true;
		if (entry?.type === "message" && entry.message.role === "assistant") return false;
	}
	return false;
}

function prefixIsGone(ctx: ExtensionContext): boolean {
	if (compactedSinceReply(ctx)) return true;
	const status = sessionOf(ctx)?.getPromptCacheStatus();
	if (status?.state !== "cold") return false;
	return status.reason?.kind !== "system-prompt" && status.reason?.kind !== "tools";
}

export function headToRepeat(ctx: ExtensionContext): PersistedHead | undefined {
	return prefixIsGone(ctx) ? undefined : newestSentHead(ctx);
}

export interface SentRequest {
	readonly systemPrompt: string[];
	readonly wire: WireTools | undefined;
}

export function recordSentHead(pi: ExtensionAPI, ctx: ExtensionContext, { systemPrompt, wire }: SentRequest): void {
	if (ctx.model === undefined) return;
	const known = newestSentHead(ctx);
	if (known !== undefined) {
		const { promptHash, toolsHash } = headHashes(systemPrompt, wire);
		if (known.promptHash === promptHash && known.toolsHash === toolsHash) return;
	}
	const head: PersistedHeadData = { modelKey: wireModelKey(ctx.model), systemPrompt, wire };
	pi.appendEntry(SENT_HEAD_ENTRY, head);
}

export function renderEdit(edit: Edit): string {
	const passage = `The passage\n<original>\n${edit.original}\n</original>\n`;
	return edit.replacement === ""
		? `${passage}does not apply in this session.`
		: `${passage}reads instead\n<replacement>\n${edit.replacement}\n</replacement>`;
}

export function promptEdits(sent: readonly string[], wanted: readonly string[]): Edit[] {
	return structuredPatchHunks(sent.join("\n\n"), wanted.join("\n\n"), 1).map((hunk) => {
		const original: string[] = [];
		const replacement: string[] = [];
		for (const line of hunk.lines) {
			const text = line.slice(1);
			if (line.startsWith("-")) original.push(text);
			else if (line.startsWith("+")) replacement.push(text);
			else if (line.startsWith(" ")) {
				original.push(text);
				replacement.push(text);
			}
		}
		return { original: original.join("\n"), replacement: replacement.join("\n") };
	});
}
