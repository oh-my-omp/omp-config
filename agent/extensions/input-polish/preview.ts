import type { ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";
import { type Accessor, type JSX, type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { TspPickerAction, TspTone } from "@oh-my-pi/pi-wire";
import { tr } from "../_shared/i18n.ts";

export type Preview =
	| { readonly kind: "polishing"; readonly partial: string }
	| { readonly kind: "ready"; readonly text: string }
	| { readonly kind: "failed"; readonly message: string };

export type PreviewAction = "use" | "cancel";

export const PREVIEW_ROLE = "input-polish.preview";

const ITEM_ID = "draft";
const CHROME_ROWS = 8;
const MAX_TERMINAL_SHARE = 0.75;

function element<K extends keyof JSX.IntrinsicElements>(kind: K, props: JSX.IntrinsicElements[K]): JSXNode {
	return jsx(kind, { ...props });
}

function clean(text: string): string {
	return replaceTabs(sanitizeText(text));
}

function lineBudget(ui: ExtensionUiHost): number {
	return Math.max(1, Math.floor(ui.size().rows * MAX_TERMINAL_SHARE) - CHROME_ROWS);
}

function status(preview: Preview): { readonly label: string; readonly tone: TspTone } {
	switch (preview.kind) {
		case "polishing":
			return { label: tr("Polishing…", "润色中…"), tone: "accent" };
		case "ready":
			return { label: tr("Polished draft", "润色稿"), tone: "success" };
		case "failed":
			return { label: tr("Polish failed", "润色失败"), tone: "error" };
		default: {
			const unreachable: never = preview;
			return unreachable;
		}
	}
}

function sheetState(preview: Preview): "ready" | "error" {
	switch (preview.kind) {
		case "polishing":
		case "ready":
			return "ready";
		case "failed":
			return "error";
		default: {
			const unreachable: never = preview;
			return unreachable;
		}
	}
}

function actions(preview: Preview): readonly TspPickerAction[] {
	switch (preview.kind) {
		case "polishing":
			return [{ id: "cancel", label: tr("Cancel", "取消"), keys: ["esc"] }];
		case "ready":
			return [
				{ id: "use", label: tr("Use polished text", "使用润色稿"), keys: ["enter"], primary: true },
				{ id: "cancel", label: tr("Keep original", "保留原文"), keys: ["esc"] },
			];
		case "failed":
			return [{ id: "cancel", label: tr("Close and keep original", "关闭，保留原文"), keys: ["esc"] }];
		default: {
			const unreachable: never = preview;
			return unreachable;
		}
	}
}

function tailLines(text: string, budget: number): string {
	const lines = text.split("\n");
	return lines.slice(Math.max(0, lines.length - budget)).join("\n");
}

function body(preview: Preview, budget: number): JSXNode {
	switch (preview.kind) {
		case "polishing":
			return element("text", { text: clean(tailLines(preview.partial, budget)), wrap: "word" });
		case "ready": {
			const lines = clean(preview.text).split("\n");
			const hidden = lines.length - budget;
			if (hidden <= 0) return element("text", { text: lines.join("\n"), wrap: "word" });
			return element("col", {
				children: [
					element("text", { text: lines.slice(0, budget - 1).join("\n"), wrap: "word" }),
					element("text", {
						spans: [{ t: tr(`… ${hidden + 1} more lines not shown`, `… 另有 ${hidden + 1} 行未显示`), s: "muted" }],
						wrap: "word",
					}),
				],
			});
		}
		case "failed":
			return element("text", { text: clean(preview.message), wrap: "word", tone: "error" });
		default: {
			const unreachable: never = preview;
			return unreachable;
		}
	}
}

function detailText(preview: Preview): string {
	switch (preview.kind) {
		case "polishing":
			return clean(preview.partial);
		case "ready":
			return clean(preview.text);
		case "failed":
			return clean(preview.message);
		default: {
			const unreachable: never = preview;
			return unreachable;
		}
	}
}
function actionOf(act: string): PreviewAction | undefined {
	switch (act) {
		case "use":
		case "cancel":
			return act;
		default:
			return undefined;
	}
}

export function previewNode(preview: Accessor<Preview>, ui: ExtensionUiHost, onAction: (action: PreviewAction) => void): JSXNode {
	return element("picker", {
		role: PREVIEW_ROLE,
		title: () => tr("Polish preview", "润色预览"),
		modal: false,
		anchor: "composer",
		size: "md",
		layout: "cards",
		search: "none",
		query: null,
		preview: "aside",
		state: () => sheetState(preview()),
		items: () => {
			const current = preview();
			const { label, tone } = status(current);
			return [{ id: ITEM_ID, label, tone, detail: detailText(current) }];
		},
		selected: ITEM_ID,
		actions: () => actions(preview()),
		onAction: (act) => {
			const action = actionOf(act);
			if (action !== undefined) onAction(action);
		},
		onActivate: () => onAction("use"),
		children: () => body(preview(), lineBudget(ui)),
	});
}
