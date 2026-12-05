import type { ComposerDecoration, ExtensionComposerHooks, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import { type KeyEvent, type Signal, signal } from "@oh-my-pi/pi-tui";
import { decodeInput } from "@oh-my-pi/pi-tui/driver/input/decoder";
import { errorText } from "../_shared/errors.ts";
import { type Preview, type PreviewAction, previewNode } from "./preview.ts";

export type Outcome = Exclude<Preview, { readonly kind: "polishing" }> | { readonly kind: "canceled" };

export type Polisher = (draft: string, signal: AbortSignal, onProgress: (partial: string) => void) => Promise<Outcome>;

export type PolishUi = Pick<ExtensionUIContext, "setWidget" | "setEditorText" | "getEditorText" | "onTerminalInput">;

export interface PolishBinding {
	readonly ui: PolishUi;
	readonly composer: ExtensionComposerHooks;
	readonly key: string;
	readonly prepare: () => Polisher | null;
	readonly sendUserMessage: (text: string) => void;
	readonly warn: (message: string, error: string) => void;
}

interface Run {
	readonly draft: string;
	readonly abort: AbortController;
	readonly stopInput: () => void;
}

type Phase = { readonly kind: "closed" } | { readonly kind: "open"; readonly run: Run; readonly preview: Preview };

const CLOSED: Phase = { kind: "closed" };

export const WIDGET_KEY = "input-polish";

const PLACEHOLDER_PATTERN = /\[(?:Paste|Image|Video) #\d+[^\]\n]*\]/g;
const COMMAND_PREFIX = /^\s*[/!$]/;

export function sortedPlaceholders(text: string): string[] {
	return (text.match(PLACEHOLDER_PATTERN) ?? []).sort();
}

function isCancelKey(data: string): boolean {
	const events = decodeInput(data);
	if (events.length !== 1) return false;
	const [event] = events;
	return event?.type === "key" && event.key.kind === "press" && (event.key.id === "escape" || event.key.id === "ctrl+c");
}

export function bindPolish(binding: PolishBinding): () => void {
	const { ui, composer } = binding;
	const phase: Signal<Phase> = signal<Phase>(CLOSED);

	const previewOf = (): Preview => {
		const current = phase();
		return current.kind === "open" ? current.preview : { kind: "polishing", partial: "" };
	};

	const close = (): void => {
		const current = phase.peek();
		if (current.kind !== "open") return;
		current.run.abort.abort();
		current.run.stopInput();
		phase.set(CLOSED);
		composer.setSubmitTransform(undefined);
		ui.setWidget(WIDGET_KEY, undefined);
	};

	const apply = (text: string): void => {
		close();
		ui.setEditorText(text);
	};

	const accept = (text: string): void => {
		close();
		ui.setEditorText("");
		binding.sendUserMessage(text);
	};

	const settle = (run: Run, preview: Preview): void => {
		const current = phase.peek();
		if (current.kind !== "open" || current.run !== run || run.abort.signal.aborted) return;
		phase.set({ kind: "open", run, preview });
	};

	const unchanged = (run: Run): boolean => ui.getEditorText() === run.draft;

	const onAction = (action: PreviewAction): void => {
		try {
			const current = phase.peek();
			if (current.kind !== "open") return;
			switch (action) {
				case "cancel":
					close();
					return;
				case "use":
					if (current.preview.kind !== "ready") return;
					if (unchanged(current.run)) apply(current.preview.text);
					else close();
					return;
				default: {
					const unreachable: never = action;
					void unreachable;
				}
			}
		} catch (error) {
			binding.warn("input-polish: preview action failed", errorText(error));
		}
	};

	const transform = (text: string): string | undefined => {
		const current = phase.peek();
		if (current.kind !== "open") return text;
		const { run, preview } = current;
		switch (preview.kind) {
			case "polishing":
			case "failed":
				return undefined;
			case "ready":
				if (!unchanged(run)) {
					close();
					return text;
				}
				accept(preview.text);
				return undefined;
			default: {
				const unreachable: never = preview;
				return unreachable;
			}
		}
	};

	const submitTransform = (text: string): string | undefined => {
		try {
			return transform(text);
		} catch (error) {
			binding.warn("input-polish: submit transform failed", errorText(error));
			return text;
		}
	};

	const onInput = (data: string): { consume: true } | undefined => {
		try {
			if (phase.peek().kind !== "open" || !isCancelKey(data)) return undefined;
			close();
			return { consume: true };
		} catch (error) {
			binding.warn("input-polish: input handling failed", errorText(error));
			return undefined;
		}
	};

	const start = (draft: string, polisher: Polisher): void => {
		const run: Run = { draft, abort: new AbortController(), stopInput: ui.onTerminalInput(onInput) };
		phase.set({ kind: "open", run, preview: { kind: "polishing", partial: "" } });
		composer.setSubmitTransform(submitTransform);
		ui.setWidget(WIDGET_KEY, (host) => previewNode(previewOf, host, onAction));
		void polisher(draft, run.abort.signal, (partial) => settle(run, { kind: "polishing", partial })).then(
			(outcome) => {
				switch (outcome.kind) {
					case "canceled":
						return;
					case "failed":
						binding.warn("input-polish: polish failed", outcome.message);
						settle(run, outcome);
						return;
					case "ready":
						settle(run, outcome);
						return;
					default: {
						const unreachable: never = outcome;
						return unreachable;
					}
				}
			},
			(error: unknown) => {
				binding.warn("input-polish: polish failed", errorText(error));
				settle(run, { kind: "failed", message: errorText(error) });
			},
		);
	};

	const onOpenKey = (current: Extract<Phase, { readonly kind: "open" }>, key: KeyEvent): boolean => {
		if (key.id !== "enter" || current.preview.kind !== "ready") return true;
		if (!unchanged(current.run)) {
			close();
			return false;
		}
		accept(current.preview.text);
		return true;
	};

	const onKey = (key: KeyEvent): boolean => {
		try {
			const current = phase.peek();
			if (key.kind !== "press") return current.kind === "open";
			if (current.kind === "open") return onOpenKey(current, key);
			if (key.id !== binding.key) return false;
			const draft = ui.getEditorText();
			if (draft.trim() === "" || COMMAND_PREFIX.test(draft)) return false;
			const polisher = binding.prepare();
			if (polisher === null) return true;
			start(draft, polisher);
			return true;
		} catch (error) {
			binding.warn("input-polish: key handling failed", errorText(error));
			return phase.peek().kind === "open";
		}
	};

	const decorate = (text: string): readonly ComposerDecoration[] => {
		const current = phase();
		if (current.kind !== "open" || current.preview.kind === "failed" || text !== current.run.draft) return [];
		return [{ from: 0, to: text.length, s: "dim" }];
	};

	const removeKey = composer.addKeyHandler(onKey);
	const removeDecorator = composer.addDecorator(decorate);
	return () => {
		close();
		removeKey();
		removeDecorator();
	};
}
