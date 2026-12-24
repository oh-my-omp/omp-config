import { type ExtensionAPI, type ExtensionContext, z } from "@oh-my-pi/pi-coding-agent";
import { structuredPatchHunks } from "@oh-my-pi/pi-natives";
import { callerSession } from "../../extensions/_shared/caller-session.ts";

const SENT_PROMPT_ENTRY = "omp-config/system-prompt-replace.sent";

const sentPromptSchema = z.object({ model: z.string(), systemPrompt: z.array(z.string()) });

export interface Edit {
	readonly original: string;
	readonly replacement: string;
}

export function samePrompt(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((block, index) => block === right[index]);
}

function modelKey(ctx: ExtensionContext): string {
	return ctx.model === undefined ? "" : `${ctx.model.provider}/${ctx.model.id}`;
}

function newestSentPrompt(ctx: ExtensionContext): readonly string[] | undefined {
	const model = modelKey(ctx);
	const branch = ctx.sessionManager.getBranch();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.type !== "custom" || entry.customType !== SENT_PROMPT_ENTRY) continue;
		const parsed = sentPromptSchema.safeParse(entry.data);
		if (parsed.success && parsed.data.model === model) return parsed.data.systemPrompt;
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
	const status = callerSession(ctx)?.getPromptCacheStatus();
	return status?.state === "cold" && status.reason?.kind !== "system-prompt";
}

export function promptToRepeat(ctx: ExtensionContext): readonly string[] | undefined {
	return prefixIsGone(ctx) ? undefined : newestSentPrompt(ctx);
}

export function recordSentPrompt(pi: ExtensionAPI, ctx: ExtensionContext): void {
	const systemPrompt = ctx.getSystemPrompt();
	const known = newestSentPrompt(ctx);
	if (known !== undefined && samePrompt(known, systemPrompt)) return;
	pi.appendEntry(SENT_PROMPT_ENTRY, { model: modelKey(ctx), systemPrompt });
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
