import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
	ExtensionComposerHooks,
	ExtensionTheme,
	ExtensionUiHost,
	ExtensionWidgetContent,
	TerminalInputHandler,
} from "@oh-my-pi/pi-coding-agent";
import { z } from "@oh-my-pi/pi-coding-agent";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { Composer } from "@oh-my-pi/pi-coding-agent/ui/composer/index";
import { createRoot, type KeyEvent, type UiNode as Node, UiNode } from "@oh-my-pi/pi-tui";
import { bubbleEvent, bubbleKey, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import type { TspEditorProps, TspPickerProps } from "@oh-my-pi/pi-wire";
import { bindPolish, type Outcome, type Polisher, WIDGET_KEY } from "../agent/extensions/input-polish/composer.ts";
import { PREVIEW_ROLE } from "../agent/extensions/input-polish/preview.ts";

const RAW = {
	ctrlEnter: "\x1b[13;5u",
	altS: "\x1bs",
	kittyAltS: "\x1b[115;3u",
	enter: "\r",
	esc: "\x1b",
	ctrlC: "\x03",
	letter: "x",
} as const;

const manifestSchema = z.object({
	omp: z.object({ settings: z.object({ "input-polish.key": z.object({ default: z.enum(["alt+s", "ctrl+enter", "alt+enter"]) }) }) }),
});

const DEFAULT_KEY = manifestSchema.parse(
	JSON.parse(readFileSync(join(import.meta.dir, "../agent/extensions/_shared/package.json"), "utf8")),
).omp.settings["input-polish.key"].default;

type RunnerArgs = ConstructorParameters<typeof ExtensionRunner>;

function hostConflict(chord: typeof DEFAULT_KEY) {
	// SAFETY: getShortcutConflict reads only omp's reserved chords, the default in-memory keymap and the extension list passed here
	const runner = new ExtensionRunner([], {} as RunnerArgs[1], "/tmp", {} as RunnerArgs[3], {} as RunnerArgs[4]);
	return runner.getShortcutConflict(chord);
}

function key(raw: string): KeyEvent {
	const event = decodeKey(raw, { kitty: true, backspaceIsCtrl: false });
	if (!event) throw new Error(`undecodable key ${JSON.stringify(raw)}`);
	return event;
}

const HOST: ExtensionUiHost = {
	requestRender: () => {},
	size: () => ({ columns: 100, rows: 40 }),
	suspend: (run) => run(),
};

interface PendingPolish {
	readonly draft: string;
	readonly signal: AbortSignal;
	readonly progress: (partial: string) => void;
	readonly finish: (outcome: Outcome) => Promise<Outcome>;
}

function harness(bindKey: string = "ctrl+enter") {
	const sent: string[] = [];
	const userMessages: string[] = [];
	const composer = new Composer({ onSubmit: (text) => sent.push(text) });
	composer.addKeyHandler((event) => {
		if (event.kind === "release") return false;
		if (event.id === "escape") return true;
		if (event.id !== "ctrl+c") return false;
		composer.setText("");
		return true;
	});
	const interceptors: TerminalInputHandler[] = [];
	const hooks: ExtensionComposerHooks = {
		addKeyHandler: (handler) => composer.addKeyHandler((event) => handler(event)),
		addDecorator: (decorator) => composer.addDecorator(decorator),
		setSubmitTransform: (transform) => composer.setSubmitTransform(transform),
		setShape: () => {},
		vimState: () => ({ mode: null, pending: "", selectedLines: 0 }),
		onVimChange: () => () => {},
	};
	const widgets = new Map<string, ExtensionWidgetContent>();
	const polishes: PendingPolish[] = [];
	const warnings: string[] = [];
	let prepared = 0;
	const polisher: Polisher = (draft, signal, progress) => {
		const { promise, resolve } = Promise.withResolvers<Outcome>();
		polishes.push({
			draft,
			signal,
			progress,
			finish: (outcome) => {
				resolve(outcome);
				return promise;
			},
		});
		return promise;
	};
	const unbind = bindPolish({
		ui: {
			setWidget: (widgetKey, content) => {
				if (content === undefined) widgets.delete(widgetKey);
				else widgets.set(widgetKey, content);
			},
			setEditorText: (text) => composer.setText(text),
			getEditorText: () => composer.text(),
			onTerminalInput: (handler) => {
				interceptors.unshift(handler);
				return () => {
					const at = interceptors.indexOf(handler);
					if (at !== -1) interceptors.splice(at, 1);
				};
			},
		},
		composer: hooks,
		key: bindKey,
		prepare: () => {
			prepared++;
			return polisher;
		},
		sendUserMessage: (text) => userMessages.push(text),
		warn: (message) => warnings.push(message),
	});
	const root = composer.node;
	const press = (raw: string): boolean => {
		for (const handler of [...interceptors]) if (handler(raw)?.consume) return true;
		return bubbleKey(pathTo([root], composer.field), key(raw));
	};
	const send = (text: string): void => {
		bubbleEvent(pathTo([root], composer.field), { type: "send", key: "", text });
	};
	const picker = (): Node | undefined => {
		const content = widgets.get(WIDGET_KEY);
		if (typeof content !== "function") return undefined;
		const output = content(HOST, {} as ExtensionTheme);
		if (!(output instanceof UiNode)) throw new Error("the preview widget is not one node");
		return output;
	};
	return {
		composer,
		sent,
		userMessages,
		widgets,
		polishes,
		warnings,
		press,
		send,
		picker,
		unbind,
		prepared: () => prepared,
	};
}

function only<T>(items: readonly T[]): T {
	expect(items.length).toBe(1);
	const [item] = items;
	if (item === undefined) throw new Error("missing item");
	return item;
}

function pickerProps(node: Node): TspPickerProps {
	expect(node.kind).toBe("picker");
	return node.props() as TspPickerProps;
}

function decor(composer: Composer): TspEditorProps["decor"] {
	return (composer.field.props() as TspEditorProps).decor;
}

function texts(node: Node): Node[] {
	if (node.kind === "text") return [node];
	return node.children().flatMap(texts);
}

describe("input-polish default shortcut", () => {
	test("omp neither reserves nor binds the manifest default input-polish.key, unlike alt+enter", () => {
		expect(hostConflict(DEFAULT_KEY)).toBeUndefined();
		expect(hostConflict("alt+enter")).toEqual({ kind: "reserved" });
	});

	test("alt+s, the manifest default, starts a polish from the composer in legacy and kitty encodings", () =>
		createRoot(async (dispose) => {
			for (const raw of [RAW.altS, RAW.kittyAltS]) {
				const h = harness(DEFAULT_KEY);
				h.composer.setText("make it better");
				expect(h.press(raw)).toBe(true);
				expect(only(h.polishes).draft).toBe("make it better");
				expect(h.picker()?.kind).toBe("picker");
				h.unbind();
			}
			dispose();
		}));
});

describe("input-polish on the composer hooks", () => {
	test("the chord opens a non-modal picker docked by the composer that redraws from the polish signal", () =>
		createRoot(async (dispose) => {
			const h = harness();
			h.composer.setText("make it better");
			expect(h.press(RAW.ctrlEnter)).toBe(true);
			const run = only(h.polishes);
			expect(run.draft).toBe("make it better");

			const node = h.picker();
			if (!node) throw new Error("no preview widget");
			expect(node.kind).toBe("picker");
			expect(node.props()).toMatchObject({ role: PREVIEW_ROLE, modal: false, anchor: "composer", preview: "aside", state: "ready" });
			expect(decor(h.composer)).toEqual([expect.objectContaining({ from: 0, to: 14, s: "dim" })]);

			run.progress("Make it\tbe\x1b[31mtter");
			const streamed = only(texts(only(node.children())));
			expect(streamed.props()).toMatchObject({ text: "Make it   better", wrap: "word" });

			await run.finish({ kind: "ready", text: "Make it shine" });
			expect(node.props()).toMatchObject({ state: "ready", selected: "draft" });
			expect(pickerProps(node).items).toEqual([expect.objectContaining({ id: "draft", tone: "success", detail: "Make it shine" })]);
			expect(pickerProps(node).actions?.map((action) => action.id)).toEqual(["use", "cancel"]);
			expect(only(texts(only(node.children()))).props()).toMatchObject({ text: "Make it shine" });

			h.unbind();
			dispose();
		}));

	test("Enter on a ready polish sends it once as a user message, clears the composer and closes the picker", () =>
		createRoot(async (dispose) => {
			const h = harness();
			h.composer.setText("make it better");
			h.press(RAW.ctrlEnter);
			await only(h.polishes).finish({ kind: "ready", text: "Make it shine" });
			expect(h.press(RAW.enter)).toBe(true);
			expect(h.userMessages).toEqual(["Make it shine"]);
			expect(h.sent).toEqual([]);
			expect(h.composer.text()).toBe("");
			expect(h.widgets.has(WIDGET_KEY)).toBe(false);
			h.press(RAW.enter);
			expect(h.userMessages).toEqual(["Make it shine"]);
			expect(h.sent).toEqual([]);
			h.unbind();
			dispose();
		}));

	test("while polishing, Enter and typing are held and nothing is sent; Esc cancels and keeps the original", () =>
		createRoot(async (dispose) => {
			const h = harness();
			h.composer.setText("make it better");
			h.press(RAW.ctrlEnter);
			const run = only(h.polishes);
			expect(h.press(RAW.enter)).toBe(true);
			expect(h.press(RAW.letter)).toBe(true);
			expect(h.sent).toEqual([]);
			expect(h.composer.text()).toBe("make it better");
			expect(h.press(RAW.esc)).toBe(true);
			expect(run.signal.aborted).toBe(true);
			expect(h.widgets.has(WIDGET_KEY)).toBe(false);
			await run.finish({ kind: "ready", text: "too late" });
			expect(h.composer.text()).toBe("make it better");
			expect(h.widgets.has(WIDGET_KEY)).toBe(false);
			h.unbind();
			dispose();
		}));

	test("Ctrl+C on a ready polish closes it and keeps the original draft", () =>
		createRoot(async (dispose) => {
			const h = harness();
			h.composer.setText("make it better");
			h.press(RAW.ctrlEnter);
			await only(h.polishes).finish({ kind: "ready", text: "Make it shine" });
			expect(h.press(RAW.ctrlC)).toBe(true);
			expect(h.composer.text()).toBe("make it better");
			expect(h.widgets.has(WIDGET_KEY)).toBe(false);
			h.press(RAW.ctrlC);
			expect(h.composer.text()).toBe("");
			h.unbind();
			dispose();
		}));

	test("Esc on a ready polish keeps the original draft unsent", () =>
		createRoot(async (dispose) => {
			const h = harness();
			h.composer.setText("make it better");
			h.press(RAW.ctrlEnter);
			await only(h.polishes).finish({ kind: "ready", text: "Make it shine" });
			expect(h.press(RAW.esc)).toBe(true);
			expect(h.composer.text()).toBe("make it better");
			expect(h.sent).toEqual([]);
			expect(h.widgets.has(WIDGET_KEY)).toBe(false);
			h.unbind();
			dispose();
		}));

	test("a failed polish shows the error tone and Enter does not send", () =>
		createRoot(async (dispose) => {
			const h = harness();
			h.composer.setText("make it better");
			h.press(RAW.ctrlEnter);
			const node = h.picker();
			if (!node) throw new Error("no preview widget");
			await only(h.polishes).finish({ kind: "failed", message: "every model failed" });
			expect(node.props()).toMatchObject({ state: "error" });
			expect(pickerProps(node).items).toEqual([expect.objectContaining({ tone: "error" })]);
			expect(only(texts(only(node.children()))).props()).toMatchObject({ text: "every model failed", tone: "error" });
			expect(h.press(RAW.enter)).toBe(true);
			expect(h.sent).toEqual([]);
			expect(h.warnings).toEqual(["input-polish: polish failed"]);
			h.unbind();
			dispose();
		}));

	test("a native send is held while polishing, then cancels the host submission and sends the ready polish once", () =>
		createRoot(async (dispose) => {
			const h = harness();
			h.composer.setText("make it better");
			h.press(RAW.ctrlEnter);
			const run = only(h.polishes);
			h.send("make it better");
			expect(h.sent).toEqual([]);
			expect(h.userMessages).toEqual([]);
			await run.finish({ kind: "ready", text: "Make it shine" });
			h.send("make it better");
			expect(h.sent).toEqual([]);
			expect(h.userMessages).toEqual(["Make it shine"]);
			expect(h.composer.text()).toBe("");
			expect(h.widgets.has(WIDGET_KEY)).toBe(false);
			h.composer.setText("plain");
			h.send("plain");
			expect(h.sent).toEqual(["plain"]);
			expect(h.userMessages).toEqual(["Make it shine"]);
			h.unbind();
			dispose();
		}));

	test("the picker's use action applies the polish into the composer without sending", () =>
		createRoot(async (dispose) => {
			const h = harness();
			h.composer.setText("make it better");
			h.press(RAW.ctrlEnter);
			const node = h.picker();
			if (!node) throw new Error("no preview widget");
			await only(h.polishes).finish({ kind: "ready", text: "Make it shine" });
			bubbleEvent([node], { type: "action", key: "", act: "use", mods: [] });
			expect(h.composer.text()).toBe("Make it shine");
			expect(h.sent).toEqual([]);
			expect(h.widgets.has(WIDGET_KEY)).toBe(false);
			h.unbind();
			dispose();
		}));

	test("blank drafts, commands and other keys pass through without a polish", () =>
		createRoot((dispose) => {
			const h = harness();
			expect(h.press(RAW.ctrlEnter)).toBe(false);
			h.composer.setText("/model");
			expect(h.press(RAW.ctrlEnter)).toBe(false);
			h.composer.setText("hello");
			h.press(RAW.enter);
			expect(h.sent).toEqual(["hello"]);
			expect(h.prepared()).toBe(0);
			expect(h.polishes).toEqual([]);
			h.unbind();
			dispose();
		}));

	test("unbinding closes an open preview and removes the key handler", () =>
		createRoot((dispose) => {
			const h = harness();
			h.composer.setText("make it better");
			h.press(RAW.ctrlEnter);
			const run = only(h.polishes);
			h.unbind();
			expect(run.signal.aborted).toBe(true);
			expect(h.widgets.has(WIDGET_KEY)).toBe(false);
			expect(h.press(RAW.ctrlEnter)).toBe(false);
			dispose();
		}));
});
