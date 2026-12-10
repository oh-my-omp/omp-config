import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { type DelegationBias, resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type {
	BeforeAgentStartEvent,
	ExtensionAgentIdentity,
	ExtensionContext,
	ToolResultEvent,
	TurnStartEvent,
} from "@oh-my-pi/pi-coding-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { stubExtensionApi, stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import appendSystemModel from "../agent/extensions/append-system-model/index.ts";
import { loggerOf, MAIN_AGENT, uiContext } from "./host-fixtures.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Warning = { readonly message: string; readonly context: Record<string, unknown> | undefined };

interface SessionOptions {
	readonly cwd: string;
	readonly agent?: ExtensionAgentIdentity;
	readonly model?: Model<Api>;
	readonly tools?: readonly string[];
	readonly hasUI?: boolean;
	readonly failure?: Error;
}

const SOURCE = "omp-config/append-system-model";
const SUPERSEDE = `This reminder supersedes every earlier reminder from ${SOURCE}; only this one applies.`;
const RETRACT = `The earlier reminders from ${SOURCE} no longer apply.`;
const EXPLORE: ExtensionAgentIdentity = { kind: "sub", id: "0-Explore", name: "explore", depth: 1, parentId: "main" };
const GPT = getBundledModel("openai", "gpt-5.5");
const OPUS = getBundledModel("anthropic", "claude-opus-5-5");
const BIASES: readonly DelegationBias[] = ["eager", "balanced", "restrained", "gated"];

const roots: string[] = [];
const savedEnv = { lang: process.env.OMOMP_LANG, mode: process.env.OMOMP_MODE };

beforeAll(() => {
	process.env.OMOMP_LANG = "en";
	delete process.env.OMOMP_MODE;
});

afterAll(() => {
	for (const [key, value] of [
		["OMOMP_LANG", savedEnv.lang],
		["OMOMP_MODE", savedEnv.mode],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function workspace(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "omp-append-system-")));
	roots.push(root);
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	return repo;
}

function fragment(dir: string, name: string, frontmatter: string, body: string): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, name);
	writeFileSync(path, `---\n${frontmatter}\n---\n${body}\n`);
	return path;
}

function block(body: string): string {
	return `<system-reminder source="${SOURCE}">\n${body}\n</system-reminder>`;
}

function superseding(body: string): string {
	return block(`${SUPERSEDE}\n\n${body}`);
}

function delivered(content: string): { message: { customType: string; content: string; display: false; attribution: "agent" } } {
	return { message: { customType: SOURCE, content, display: false, attribution: "agent" } };
}

function startSession(options: SessionOptions) {
	const handlers = new Map<string, Handler[]>();
	const warnings: Warning[] = [];
	const notices: string[] = [];
	const pi = stubExtensionApi({
		on<F extends Handler>(event: string, handler: F) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		logger: loggerOf({ warn: (message, context) => warnings.push({ message, context }) }),
		getActiveTools: () => {
			if (options.failure !== undefined) throw options.failure;
			return [...(options.tools ?? ["read"])];
		},
	});
	appendSystemModel(pi);
	const sessionManager = SessionManager.inMemory(options.cwd);
	const ctx = stubExtensionContext({
		cwd: options.cwd,
		agent: options.agent ?? MAIN_AGENT,
		model: options.model,
		sessionManager,
		hasUI: options.hasUI ?? true,
		ui: uiContext({ notify: (message) => notices.push(message) }),
	});
	const emit = async <Event extends { readonly type: string }>(event: Event): Promise<unknown> => {
		const results: unknown[] = [];
		for (const handler of handlers.get(event.type) ?? []) results.push(await handler(event, ctx));
		return results[0];
	};
	const toolResult: ToolResultEvent = {
		type: "tool_result",
		toolName: "read",
		toolCallId: "call-1",
		input: {},
		content: [],
		details: undefined,
		isError: false,
	};
	return {
		warnings,
		notices,
		prompt: (reason: BeforeAgentStartEvent["reason"] = "prompt") =>
			emit({ type: "before_agent_start", reason, prompt: "go", systemPrompt: [] } satisfies BeforeAgentStartEvent),
		turnStart: () => emit({ type: "turn_start", turnIndex: 0, timestamp: 0 } satisfies TurnStartEvent),
		toolResult: () => emit(toolResult),
		record(content: string): void {
			sessionManager.appendMessage({
				role: "custom",
				customType: SOURCE,
				content,
				display: false,
				details: undefined,
				attribution: "agent",
				timestamp: Date.now(),
			});
		},
	};
}

describe("append-system-model fragment discovery", () => {
	test("fragments from the cwd up to the git root are joined nearest directory first, each directory before its .omp, names sorted", async () => {
		const repo = workspace();
		fragment(dirname(repo), "APPEND-SYSTEM-above.md", "target: all", "ABOVE-THE-ROOT");
		fragment(repo, "APPEND-SYSTEM-root.md", "target: main", "ROOT");
		fragment(join(repo, ".omp"), "APPEND-SYSTEM-root-omp.md", "target: main", "ROOT-OMP");
		const pkg = join(repo, "pkg");
		fragment(pkg, "APPEND-SYSTEM-b.md", "target: main", "PKG-B");
		fragment(pkg, "APPEND-SYSTEM-a.md", "target: main", "PKG-A");
		fragment(join(pkg, ".omp"), "APPEND-SYSTEM-pkg-omp.md", "target: main", "PKG-OMP");
		const session = startSession({ cwd: pkg });
		expect(await session.prompt()).toEqual(delivered(block("PKG-A\n\nPKG-B\n\nPKG-OMP\n\nROOT\n\nROOT-OMP")));
		expect(session.warnings).toEqual([]);
	});

	test("only APPEND-SYSTEM-<name>.md names match, case-insensitively", async () => {
		const repo = workspace();
		fragment(repo, "append-system-lower.md", "target: main", "LOWER");
		fragment(repo, "APPEND-SYSTEM-Upper.MD", "target: main", "UPPER");
		fragment(repo, "APPEND-SYSTEM-.md", "target: main", "NO-NAME");
		fragment(repo, "APPEND-SYSTEM-note.txt", "target: main", "TEXT-FILE");
		fragment(repo, "MY-APPEND-SYSTEM-x.md", "target: main", "PREFIXED");
		fragment(repo, "APPEND-SYSTEM-x.md.bak", "target: main", "BACKUP");
		expect(await startSession({ cwd: repo }).prompt()).toEqual(delivered(block("UPPER\n\nLOWER")));
	});

	test("the shipped fragment reaches a full-mode main session that has task, and no subagent, light-mode session, task-less session or excluded model", async () => {
		const repo = workspace();
		const withTask = ["read", "task"];
		const reached = await startSession({ cwd: repo, model: GPT, tools: withTask }).prompt();
		expect(reached).toMatchObject({ message: { customType: SOURCE, display: false, attribution: "agent" } });
		const misses = [
			await startSession({ cwd: repo, model: GPT, tools: ["read"] }).prompt(),
			await startSession({ cwd: repo, model: OPUS, tools: withTask }).prompt(),
			await startSession({ cwd: repo, model: GPT, tools: withTask, agent: EXPLORE }).prompt(),
		];
		process.env.OMOMP_MODE = "light";
		try {
			misses.push(await startSession({ cwd: repo, model: GPT, tools: withTask }).prompt());
		} finally {
			delete process.env.OMOMP_MODE;
		}
		expect(misses).toEqual([undefined, undefined, undefined, undefined]);
	});
});

describe("append-system-model frontmatter conditions", () => {
	test("target, cwd, model, provider, exclusion, delegation and mode decide which fragments a session gets", async () => {
		const repo = workspace();
		const bias = resolveDelegationBias(GPT);
		const otherBias = BIASES.find((candidate) => candidate !== bias) ?? "gated";
		const fragments: readonly (readonly [string, string, string])[] = [
			["01-main", "enabled: true", "MAIN"],
			["02-subs", "target: subagents", "SUBS"],
			["03-explore", "target: explore", "EXPLORE"],
			["04-cwd-hit", `cwd: ${repo}`, "CWD-HIT"],
			["05-cwd-miss", "cwd: /nonexistent-append-system/**", "CWD-MISS"],
			["06-gpt", "model: ^gpt-", "GPT"],
			["07-anthropic", "provider: ^anthropic$", "ANTHROPIC"],
			["08-not-opus", "exclude.model: ^claude-opus", "NOT-OPUS"],
			["09-bias", `delegation: ${bias}`, "BIAS"],
			["10-other-bias", `delegation: ${otherBias}`, "OTHER-BIAS"],
			["11-light", "mode: light", "LIGHT"],
		];
		for (const [name, frontmatter, body] of fragments) fragment(repo, `APPEND-SYSTEM-${name}.md`, frontmatter, body);
		const bodies = async (options: Omit<SessionOptions, "cwd">): Promise<unknown> =>
			(await startSession({ cwd: repo, ...options }).prompt()) ?? "none";
		const full = {
			gpt: await bodies({ model: GPT }),
			opus: await bodies({ model: OPUS }),
			noModel: await bodies({}),
			explore: await bodies({ model: GPT, agent: EXPLORE }),
		};
		process.env.OMOMP_MODE = "light";
		const light = await bodies({ model: GPT }).finally(() => {
			delete process.env.OMOMP_MODE;
		});
		const opusBias = resolveDelegationBias(OPUS) === bias ? "\n\nBIAS" : "";
		expect({ ...full, light }).toEqual({
			gpt: delivered(block("MAIN\n\nCWD-HIT\n\nGPT\n\nNOT-OPUS\n\nBIAS")),
			opus: delivered(block(`MAIN\n\nCWD-HIT\n\nANTHROPIC${opusBias}`)),
			noModel: delivered(block("MAIN\n\nCWD-HIT\n\nNOT-OPUS")),
			explore: delivered(block("SUBS\n\nEXPLORE")),
			light: delivered(block("MAIN\n\nCWD-HIT\n\nGPT\n\nNOT-OPUS\n\nBIAS\n\nLIGHT")),
		});
	});

	test("a disabled fragment and a body that renders empty are skipped without a warning", async () => {
		const repo = workspace();
		fragment(repo, "APPEND-SYSTEM-a-disabled.md", "enabled: false", "DISABLED");
		fragment(repo, "APPEND-SYSTEM-b-task-only.md", "target: main", '{% if "task" in tools %}TASK-ONLY{% endif %}');
		fragment(repo, "APPEND-SYSTEM-c-kept.md", "enabled: yes", "KEPT");
		const session = startSession({ cwd: repo });
		expect(await session.prompt()).toEqual(delivered(block("KEPT")));
		expect([session.warnings, session.notices]).toEqual([[], []]);
	});

	test("each invalid fragment is skipped with one warning naming the file and reason, once across prompts, while valid fragments still deliver", async () => {
		const repo = workspace();
		const noFrontmatter = join(repo, "APPEND-SYSTEM-a-no-frontmatter.md");
		writeFileSync(noFrontmatter, "plain text without frontmatter\n");
		const unreadable = join(repo, "APPEND-SYSTEM-h-unreadable.md");
		mkdirSync(unreadable);
		const invalid = [
			[noFrontmatter, /^missing frontmatter$/],
			[fragment(repo, "APPEND-SYSTEM-b-unknown-key.md", "inject: user", "UNKNOWN"), /^unknown key inject$/],
			[fragment(repo, "APPEND-SYSTEM-c-empty-body.md", "target: main", "   "), /^empty body$/],
			[
				fragment(repo, "APPEND-SYSTEM-d-relative-cwd.md", "cwd: src/**", "RELATIVE"),
				/^cwd pattern "src\/\*\*" must be absolute or start with ~\/$/,
			],
			[fragment(repo, "APPEND-SYSTEM-e-bad-regex.md", "model: (", "REGEX"), /^model is not a valid regex: .+/],
			[fragment(repo, "APPEND-SYSTEM-f-bad-mode.md", "mode: turbo", "MODE"), /^mode may list only full, light, not "turbo"$/],
			[fragment(repo, "APPEND-SYSTEM-g-template.md", "target: main", "{% if x %}open"), /^template error: .+/],
			[unreadable, /^unreadable: .+/],
		] as const;
		fragment(repo, "APPEND-SYSTEM-z-valid.md", "target: main", "VALID");
		const session = startSession({ cwd: repo });
		expect(await session.prompt()).toEqual(delivered(block("VALID")));
		session.record(block("VALID"));
		expect(await session.prompt()).toBeUndefined();
		expect(session.warnings.map((warning) => warning.message)).toEqual(session.notices);
		expect(session.notices).toHaveLength(invalid.length);
		invalid.forEach(([path, reason], index) => {
			const prefix = `append-system-model: skipped ${path}: `;
			const notice = session.notices[index] ?? "";
			expect(notice.startsWith(prefix)).toBe(true);
			expect(notice.slice(prefix.length)).toMatch(reason);
		});
	});

	test("without a UI the skipped-fragment notice goes to stderr", async () => {
		const repo = workspace();
		const path = join(repo, "APPEND-SYSTEM-no-frontmatter.md");
		writeFileSync(path, "plain\n");
		const write = spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			const session = startSession({ cwd: repo, hasUI: false });
			expect(await session.prompt()).toBeUndefined();
			expect(write.mock.calls).toEqual([[`append-system-model: skipped ${path}: missing frontmatter\n`]]);
			expect(session.notices).toEqual([]);
		} finally {
			write.mockRestore();
		}
	});
});

describe("append-system-model delta delivery", () => {
	test("the first prompt delivers one hidden agent-attributed block, and once it is in the session an unchanged prompt delivers nothing", async () => {
		const repo = workspace();
		fragment(repo, "APPEND-SYSTEM-x.md", "target: main", "FIRST");
		const session = startSession({ cwd: repo });
		expect(await session.prompt()).toEqual(delivered(block("FIRST")));
		expect(await session.prompt()).toEqual(delivered(block("FIRST")));
		session.record(block("FIRST"));
		expect(await session.prompt()).toBeUndefined();
		expect(await session.prompt()).toBeUndefined();
	});

	test("a changed fragment supersedes the delivered block, removing every fragment retracts it, and a returning fragment supersedes the retraction", async () => {
		const repo = workspace();
		const path = fragment(repo, "APPEND-SYSTEM-x.md", "target: main", "FIRST");
		const session = startSession({ cwd: repo });
		session.record(block("FIRST"));
		const steps: unknown[] = [];
		fragment(repo, "APPEND-SYSTEM-x.md", "target: main", "SECOND");
		steps.push(await session.prompt());
		session.record(superseding("SECOND"));
		steps.push(await session.prompt());
		rmSync(path);
		steps.push(await session.prompt());
		session.record(block(RETRACT));
		steps.push(await session.prompt());
		fragment(repo, "APPEND-SYSTEM-x.md", "target: main", "THIRD");
		steps.push(await session.prompt());
		expect(steps).toEqual([
			delivered(superseding("SECOND")),
			undefined,
			delivered(block(RETRACT)),
			undefined,
			delivered(superseding("THIRD")),
		]);
	});

	test("a revive prompt delivers nothing even when fragments apply", async () => {
		const repo = workspace();
		fragment(repo, "APPEND-SYSTEM-x.md", "target: main", "REVIVED");
		const session = startSession({ cwd: repo });
		expect(await session.prompt("revive")).toBeUndefined();
		expect(await session.prompt()).toEqual(delivered(block("REVIVED")));
	});

	test("tool results carry the delta as additionalContext once per turn, follow a change within the turn, and re-read the session at the next turn", async () => {
		const repo = workspace();
		fragment(repo, "APPEND-SYSTEM-x.md", "target: main", "TOOLS");
		const session = startSession({ cwd: repo });
		await session.turnStart();
		const steps: unknown[] = [await session.toolResult(), await session.toolResult()];
		fragment(repo, "APPEND-SYSTEM-x.md", "target: main", "TOOLS-2");
		steps.push(await session.toolResult(), await session.toolResult());
		await session.turnStart();
		steps.push(await session.toolResult());
		session.record(block("TOOLS-2"));
		await session.turnStart();
		steps.push(await session.toolResult());
		expect(steps).toEqual([
			{ additionalContext: block("TOOLS") },
			undefined,
			{ additionalContext: superseding("TOOLS-2") },
			undefined,
			{ additionalContext: block("TOOLS-2") },
			undefined,
		]);
	});

	test("a failure while collecting fragments is logged and never thrown into omp", async () => {
		const repo = workspace();
		fragment(repo, "APPEND-SYSTEM-x.md", "target: main", "UNREACHED");
		const session = startSession({ cwd: repo, failure: new Error("active tools unavailable") });
		expect([await session.prompt(), await session.toolResult()]).toEqual([undefined, undefined]);
		const failure = { message: "append-system-model: cannot deliver fragments", context: { error: "active tools unavailable" } };
		expect(session.warnings).toEqual([failure, failure]);
	});
});
