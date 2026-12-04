import { describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { BUILTIN_SLASH_COMMAND_RESERVED_NAMES } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { Composer } from "@oh-my-pi/pi-coding-agent/ui/composer/index";
import {
	agentTranscriptSource,
	EventController,
	executeBuiltinSlashCommand,
	InteractiveMode,
	isTaskToolDetails,
	isUserInterruptAbort,
	presentedText,
	SelectorController,
	SessionManager,
	UiHelpers,
} from "../agent/extensions/_shared/host-internals.ts";

function methodsOf(target: object, names: readonly string[]): Record<string, string> {
	return Object.fromEntries(names.map((name) => [name, typeof Reflect.get(target, name)]));
}

function allFunctions(names: readonly string[]): Record<string, string> {
	return Object.fromEntries(names.map((name) => [name, "function"]));
}

describe("host internals omp-config reaches into", () => {
	test("InteractiveMode keeps the methods wt-tool and harness-restart capture and call", () => {
		const names = ["setToolsExpanded", "showError", "showWarning", "showStatus", "present", "restart"];
		expect(methodsOf(InteractiveMode.prototype, names)).toEqual(allFunctions(names));
		expect(typeof Object.getOwnPropertyDescriptor(InteractiveMode.prototype, "collabGuest")?.get).toBe("function");
	});

	test("the composer keeps addToHistory, which wt-tool silences while it runs /wt and /move", () => {
		expect(typeof Composer.prototype.addToHistory).toBe("function");
	});

	test("the built-in slash dispatcher still runs /wt and /move", () => {
		expect(typeof executeBuiltinSlashCommand).toBe("function");
		expect(["wt", "move"].filter((name) => BUILTIN_SLASH_COMMAND_RESERVED_NAMES.has(name))).toEqual(["wt", "move"]);
	});

	test("task-result-guard's wrapped prototype methods and transcript source still exist", () => {
		expect(methodsOf(UiHelpers.prototype, ["renderSessionContext", "renderSessionContextIncrementally", "replaySteps"])).toEqual(
			allFunctions(["renderSessionContext", "renderSessionContextIncrementally", "replaySteps"]),
		);
		expect(methodsOf(SelectorController.prototype, ["showUserMessageSelector", "showCopySelector"])).toEqual(
			allFunctions(["showUserMessageSelector", "showCopySelector"]),
		);
		expect(methodsOf(EventController.prototype, ["handleEvent"])).toEqual(allFunctions(["handleEvent"]));
		expect(methodsOf(SessionManager.prototype, ["getTree"])).toEqual(allFunctions(["getTree"]));
		expect(methodsOf(agentTranscriptSource, ["parseEntries"])).toEqual(allFunctions(["parseEntries"]));
	});

	test("the predicates task-result-guard and harness-restart call still classify host values", () => {
		expect([isTaskToolDetails({ results: [] }), isTaskToolDetails({ text: "raw" })]).toEqual([true, false]);
		expect([
			isUserInterruptAbort({ errorId: undefined, errorMessage: USER_INTERRUPT_LABEL }),
			isUserInterruptAbort({ errorId: undefined, errorMessage: "provider timeout" }),
		]).toEqual([true, false]);
	});

	test("the success line the host presents for /wt and /move reads back as its message", async () => {
		const root = dirname(Bun.resolveSync("@oh-my-pi/pi-coding-agent/package.json", import.meta.dir));
		const views: unknown = await import(join(root, "src/modes/controllers/command-views.tsx"));
		const successLineView: unknown = typeof views === "object" && views !== null ? Reflect.get(views, "successLineView") : undefined;
		if (typeof successLineView !== "function") throw new Error("command-views no longer exports successLineView");
		const shown = presentedText(() => successLineView("Moved to /tmp/wt-target"));
		expect(shown).toHaveLength(1);
		expect(shown[0]?.endsWith("Moved to /tmp/wt-target")).toBe(true);
	});
});
