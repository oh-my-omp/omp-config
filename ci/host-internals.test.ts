import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	EXTENSION_SHADOWABLE_STRING_FLAGS,
	flagConsumesValue,
	OPTIONAL_VALUE_FLAGS,
	STRING_VALUE_FLAGS,
	VALUELESS_FLAGS,
} from "@oh-my-pi/pi-coding-agent/cli/flag-tables";
import { loadBabelParser } from "@oh-my-pi/pi-coding-agent/eval/js/shared/rewrite-imports";
import { InternalUrlRouter, type ResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BUILTIN_SLASH_COMMAND_RESERVED_NAMES } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { Composer } from "@oh-my-pi/pi-coding-agent/ui/composer/index";
import {
	executeBuiltinSlashCommand,
	InteractiveMode,
	isUserInterruptAbort,
	presentedText,
} from "../agent/extensions/_shared/host-internals.ts";
import { captureInteractiveMode } from "../agent/extensions/_shared/interactive-mode.ts";
import { describeProbeGaps, type MemberKind, probeMembers } from "../agent/extensions/_shared/omomp-shared/host-probe.ts";
import { stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import { sessionManagerOf, uiContext } from "./host-fixtures.ts";

function functions(names: readonly string[]): Readonly<Record<string, MemberKind>> {
	return Object.fromEntries(names.map((name) => [name, "function"]));
}

function probeGaps(owner: string, target: object, expected: Readonly<Record<string, MemberKind>>): string {
	return describeProbeGaps(owner, probeMembers(target, expected));
}

function interactiveContext(sessionId: string, setToolsExpanded: (expanded: boolean) => void): ExtensionContext {
	return stubExtensionContext({
		sessionManager: sessionManagerOf(tmpdir(), { getSessionId: () => sessionId }),
		ui: uiContext({ getToolsExpanded: () => false, setToolsExpanded }),
	});
}

describe("host internals omp-config reaches into", () => {
	test("InteractiveMode keeps the methods wt-tool and harness-restart capture and call", () => {
		const names = ["setToolsExpanded", "showError", "showWarning", "showStatus", "present", "restart"];
		expect(probeGaps("InteractiveMode.prototype", InteractiveMode.prototype, functions(names))).toBe("");
		expect(typeof Object.getOwnPropertyDescriptor(InteractiveMode.prototype, "collabGuest")?.get).toBe("function");
	});

	test("the composer keeps addToHistory, which wt-tool silences while it runs /wt and /move", () => {
		expect(probeGaps("Composer.prototype", Composer.prototype, functions(["addToHistory"]))).toBe("");
	});

	test("the built-in slash dispatcher still runs /wt and /move", () => {
		expect(typeof executeBuiltinSlashCommand).toBe("function");
		expect(["wt", "move"].filter((name) => BUILTIN_SLASH_COMMAND_RESERVED_NAMES.has(name))).toEqual(["wt", "move"]);
	});

	test("the predicate wt-tool and harness-restart call still classifies host values", () => {
		expect([
			isUserInterruptAbort({ errorId: undefined, errorMessage: USER_INTERRUPT_LABEL }),
			isUserInterruptAbort({ errorId: undefined, errorMessage: "provider timeout" }),
		]).toEqual([true, false]);
	});

	test("captureInteractiveMode finds the live InteractiveMode through its prototype and puts the prototype back", () => {
		const descriptor = Object.getOwnPropertyDescriptor(InteractiveMode.prototype, "setToolsExpanded");
		const live: InteractiveMode = Object.create(InteractiveMode.prototype, {
			sessionManager: { value: { getSessionId: () => "session-1" } },
		});
		const reaches = (expanded: boolean) => live.setToolsExpanded(expanded);
		const ok = captureInteractiveMode(interactiveContext("session-1", reaches));
		const other = captureInteractiveMode(interactiveContext("session-2", reaches));
		const unreachable = captureInteractiveMode(interactiveContext("session-1", () => {}));
		expect([ok.kind, other.kind, unreachable.kind]).toEqual(["ok", "other-session", "unreachable"]);
		expect(ok.kind === "ok" ? ok.mode : undefined).toBe(live);
		expect(Object.getOwnPropertyDescriptor(InteractiveMode.prototype, "setToolsExpanded")).toEqual(descriptor);
	});

	test("tool-topics finds a tool session by getToolByName, the member the host help:// handler reads", async () => {
		expect(probeGaps("AgentSession.prototype", AgentSession.prototype, functions(["getToolByName"]))).toBe("");
		expect(probeGaps("SessionManager.prototype", SessionManager.prototype, functions(["getSessionId", "getSessionFile"]))).toBe("");
		const tool = { docTopics: () => ({ usage: "probe topic body" }) };
		// SAFETY: the help:// handler reads only getToolByName and getEvalPreludes from its session.
		const session = { getToolByName: (name: string) => (name === "probe" ? tool : undefined) } as unknown as NonNullable<
			ResolveContext["session"]
		>;
		const resource = await InternalUrlRouter.instance().resolve("help://probe/usage", { cwd: tmpdir(), session });
		expect(resource.content).toBe("probe topic body");
	});

	test("the Babel parser eval-js-launches loads still returns programs of typed nodes with source offsets", async () => {
		const { parse } = await loadBabelParser();
		const file = parse('import { spawnSync } from "node:child_process";\nspawnSync("rm", ["f"]);\nawait Bun.$`rm f`;', {
			sourceType: "module",
			allowAwaitOutsideFunction: true,
			errorRecovery: true,
			plugins: ["typescript"],
		});
		expect(file.program.body.map((node) => node.type)).toEqual(["ImportDeclaration", "ExpressionStatement", "ExpressionStatement"]);
		expect(file.program.body[1]?.start).toBe(48);
	});

	test("delete-guard's omp argv walk still matches the host flag tables", () => {
		const tables = [STRING_VALUE_FLAGS, OPTIONAL_VALUE_FLAGS, VALUELESS_FLAGS, EXTENSION_SHADOWABLE_STRING_FLAGS];
		expect(tables.map((table) => table instanceof Set)).toEqual([true, true, true, true]);
		expect([
			STRING_VALUE_FLAGS.has("--model"),
			OPTIONAL_VALUE_FLAGS.has("--resume"),
			VALUELESS_FLAGS.has("--print"),
			EXTENSION_SHADOWABLE_STRING_FLAGS.has("--plan"),
		]).toEqual([true, true, true, true]);
		const cases: readonly (readonly [string, string, boolean])[] = [
			["--model", "x", true],
			["--model", "--print", true],
			["--model=x", "y", false],
			["--resume", "abc", true],
			["--resume", "-p", false],
			["--plan", "opus", true],
			["--plan", "--profile", false],
			["--print", "x", false],
			["--extension-flag", "x", true],
		];
		expect(cases.map(([flag, next]) => flagConsumesValue(flag, next))).toEqual(cases.map(([, , consumes]) => consumes));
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
