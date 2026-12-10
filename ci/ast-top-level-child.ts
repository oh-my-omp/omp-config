import { z } from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI, ExtensionContext, ToolInfo } from "@oh-my-pi/pi-coding-agent";
import { stubExtensionApi, stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import { loggerOf, MAIN_AGENT, uiContext } from "./host-fixtures.ts";

const snapshotSchema = z
	.object({
		entries: z.array(z.object({ name: z.string(), value: z.boolean() }).strict()),
		mountable: z
			.object({
				astGrep: z.boolean(),
				astEdit: z.boolean(),
				astGrepEssential: z.boolean(),
				todo: z.boolean(),
				control: z.boolean(),
			})
			.strict(),
	})
	.strict();

const logSchema = z.object({ message: z.string(), meta: z.unknown() }).strict();

const sessionSchema = z
	.object({
		name: z.string(),
		events: z.array(z.string()),
		factoryLogged: z.array(logSchema),
		sessionLogged: z.array(logSchema),
		applied: z.array(z.array(z.string())),
		notices: z.array(z.object({ message: z.string(), level: z.string() }).strict()),
		outcome: z.union([
			z.object({ kind: z.literal("resolved") }).strict(),
			z.object({ kind: z.literal("rejected"), error: z.string() }).strict(),
		]),
		after: snapshotSchema,
	})
	.strict();

export const reportSchema = z
	.object({
		baseline: snapshotSchema,
		imported: snapshotSchema,
		hostWriteError: z.string().nullable(),
		sessions: z.array(sessionSchema),
	})
	.strict();

type Snapshot = z.infer<typeof snapshotSchema>;
type SessionReport = z.infer<typeof sessionSchema>;
type Report = z.infer<typeof reportSchema>;

type Handler = (event: unknown, ctx: ExtensionContext) => Promise<void> | void;
type Session = {
	readonly name: string;
	readonly language: "en" | "zh";
	readonly agent: "main" | "sub";
	readonly hasUI: boolean;
	readonly active: readonly string[];
	readonly failure?: { readonly at: "getActiveTools" | "setActiveTools" | "notify"; readonly thrown: unknown };
};

type Scenario = { kind: "pristine" } | { kind: "frozen" } | { kind: "ignoring"; tools: readonly ("ast_grep" | "ast_edit")[] };

function parseScenario(args: string[]): Scenario {
	if (args.length !== 1) throw new Error("Expected one host scenario");
	switch (args[0]) {
		case "pristine":
			return { kind: "pristine" };
		case "frozen":
			return { kind: "frozen" };
		case "ignore-both":
			return { kind: "ignoring", tools: ["ast_grep", "ast_edit"] };
		case "ignore-edit":
			return { kind: "ignoring", tools: ["ast_edit"] };
		default:
			throw new Error(`Unknown host scenario: ${args[0]}`);
	}
}

function toolInfo(name: string, source: "builtin" | "extension"): ToolInfo {
	return {
		name,
		description: name,
		parameters: {},
		sourceInfo: { path: `<${source}:${name}>`, source, scope: "user", origin: "top-level" },
	};
}

const REGISTRY: ToolInfo[] = [
	toolInfo("read", "builtin"),
	toolInfo("bash", "builtin"),
	toolInfo("ast_grep", "builtin"),
	toolInfo("ast_edit", "builtin"),
	toolInfo("zz_ext", "extension"),
	toolInfo("B_ext", "extension"),
	toolInfo("a_ext", "extension"),
];

function pristineSessions(): Session[] {
	return [
		{
			name: "all-active-shuffled",
			language: "en",
			agent: "main",
			hasUI: true,
			active: ["zz_ext", "ast_edit", "B_ext", "bash", "read", "a_ext", "ast_grep"],
		},
		{ name: "subagent-headless", language: "en", agent: "sub", hasUI: false, active: ["a_ext", "ast_grep", "read"] },
		{ name: "only-ast-grep", language: "en", agent: "main", hasUI: true, active: ["ast_grep", "read"] },
		{ name: "only-ast-edit", language: "en", agent: "main", hasUI: true, active: ["ast_edit", "read"] },
		{ name: "neither", language: "en", agent: "main", hasUI: true, active: ["bash", "read", "a_ext"] },
		{
			name: "active-tools-throw",
			language: "en",
			agent: "main",
			hasUI: true,
			active: ["ast_grep"],
			failure: { at: "getActiveTools", thrown: new Error("active tools unavailable") },
		},
		{
			name: "apply-rejects-with-text",
			language: "en",
			agent: "main",
			hasUI: true,
			active: ["ast_grep"],
			failure: { at: "setActiveTools", thrown: "apply refused" },
		},
	];
}

function degradedSessions(): Session[] {
	const ACTIVE = ["read", "ast_grep", "ast_edit"];
	return [
		{ name: "main-ui-en", language: "en", agent: "main", hasUI: true, active: ACTIVE },
		{ name: "main-ui-zh", language: "zh", agent: "main", hasUI: true, active: ACTIVE },
		{ name: "main-headless", language: "en", agent: "main", hasUI: false, active: ACTIVE },
		{ name: "sub-ui", language: "en", agent: "sub", hasUI: true, active: ACTIVE },
		{
			name: "notify-throws",
			language: "en",
			agent: "main",
			hasUI: true,
			active: ACTIVE,
			failure: { at: "notify", thrown: new Error("notify broke") },
		},
	];
}

async function runSession(astTopLevel: (pi: ExtensionAPI) => void, spec: Session, snapshot: () => Snapshot): Promise<SessionReport> {
	const events: string[] = [];
	const handlers: Handler[] = [];
	const logged: SessionReport["sessionLogged"] = [];
	const applied: SessionReport["applied"] = [];
	const notices: SessionReport["notices"] = [];
	const failAt = (at: NonNullable<Session["failure"]>["at"]) => {
		if (spec.failure?.at === at) throw spec.failure.thrown;
	};
	const pi = stubExtensionApi({
		on<F extends Handler>(event: string, handler: F) {
			events.push(event);
			handlers.push(handler);
		},
		logger: loggerOf({
			warn: (message, meta) => {
				logged.push({ message, meta });
			},
		}),
		getActiveTools: () => {
			failAt("getActiveTools");
			return [...spec.active];
		},
		getAllTools: () => REGISTRY,
		setActiveTools: async (names: string[]) => {
			applied.push(names);
			failAt("setActiveTools");
		},
	});
	const ctx = stubExtensionContext({
		agent: { ...MAIN_AGENT, kind: spec.agent },
		hasUI: spec.hasUI,
		ui: uiContext({
			notify: (message, level) => {
				notices.push({ message, level: level ?? "info" });
				failAt("notify");
			},
		}),
	});
	astTopLevel(pi);
	const factoryLogged = logged.splice(0);
	const after = snapshot();
	process.env.OMOMP_LANG = spec.language;
	let outcome: SessionReport["outcome"] = { kind: "resolved" };
	try {
		for (const handler of handlers) await handler({ type: "session_start" }, ctx);
	} catch (error) {
		outcome = { kind: "rejected", error: error instanceof Error ? error.message : String(error) };
	}
	return { name: spec.name, events, factoryLogged, sessionLogged: logged, applied, notices, outcome, after };
}

async function runScenario(scenario: Scenario): Promise<Report> {
	const { isMountableAsToolCommand, TOOL_COMMAND_KEEP_TOP_LEVEL } = await import("@oh-my-pi/pi-coding-agent/tools/tool-commands");
	type LoadMode = NonNullable<Parameters<typeof isMountableAsToolCommand>[0]["loadMode"]>;
	function mountable(name: string, loadMode: LoadMode): boolean {
		return isMountableAsToolCommand({ name, loadMode });
	}

	function snapshot(): Snapshot {
		return {
			entries: Object.entries(TOOL_COMMAND_KEEP_TOP_LEVEL).map(([name, value]) => ({ name, value })),
			mountable: {
				astGrep: mountable("ast_grep", "discoverable"),
				astEdit: mountable("ast_edit", "discoverable"),
				astGrepEssential: mountable("ast_grep", "essential"),
				todo: mountable("todo", "discoverable"),
				control: mountable("zz_unrelated_tool", "discoverable"),
			},
		};
	}

	const baseline = snapshot();
	let hostWriteError: string | null = null;
	let specs: Session[];
	switch (scenario.kind) {
		case "pristine":
			specs = pristineSessions();
			break;
		case "frozen":
			Object.freeze(TOOL_COMMAND_KEEP_TOP_LEVEL);
			try {
				TOOL_COMMAND_KEEP_TOP_LEVEL.ast_grep = true;
			} catch (error) {
				hostWriteError = error instanceof Error ? error.message : String(error);
			}
			specs = degradedSessions();
			break;
		case "ignoring":
			for (const name of scenario.tools) Object.defineProperty(Object.prototype, name, { set() {}, configurable: true });
			specs = degradedSessions();
			break;
		default: {
			const unreachable: never = scenario;
			return unreachable;
		}
	}
	const { default: astTopLevel } = await import("../agent/extensions/ast-top-level/index.ts");
	const imported = snapshot();
	const sessions: SessionReport[] = [];
	for (const spec of specs) sessions.push(await runSession(astTopLevel, spec, snapshot));
	return { baseline, imported, hostWriteError, sessions };
}

if (import.meta.main) {
	const report = await runScenario(parseScenario(process.argv.slice(2)));
	process.stdout.write(JSON.stringify(report));
}
