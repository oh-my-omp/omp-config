import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

export type ReportLevel = "info" | "warning" | "error";

export type ReportLog = { readonly line: string; readonly context?: Readonly<Record<string, unknown>> };

export type ReportShow =
	| { readonly kind: "none" }
	| { readonly kind: "ui"; readonly ctx: ExtensionContext; readonly text: string }
	| { readonly kind: "ui-or-stderr"; readonly ctx: ExtensionContext; readonly text: string };

function log(pi: ExtensionAPI, level: ReportLevel, entry: ReportLog): void {
	const context = entry.context === undefined ? undefined : { ...entry.context };
	switch (level) {
		case "info":
			pi.logger.info(entry.line, context);
			return;
		case "warning":
			pi.logger.warn(entry.line, context);
			return;
		case "error":
			pi.logger.error(entry.line, context);
			return;
		default: {
			const unreachable: never = level;
			throw new Error(`unknown report level ${String(unreachable)}`);
		}
	}
}

export function reportNotice(pi: ExtensionAPI, level: ReportLevel, entry: ReportLog | null, show: ReportShow): void {
	if (entry !== null) log(pi, level, entry);
	switch (show.kind) {
		case "none":
			return;
		case "ui":
			if (show.ctx.hasUI) show.ctx.ui.notify(show.text, level);
			return;
		case "ui-or-stderr":
			if (show.ctx.hasUI) show.ctx.ui.notify(show.text, level);
			else process.stderr.write(`${show.text}\n`);
			return;
		default: {
			const unreachable: never = show;
			throw new Error(`unknown report surface ${String(unreachable)}`);
		}
	}
}
