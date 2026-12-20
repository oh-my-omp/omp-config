import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import {
	defineUiE2eSuite,
	type TernMatchedElement,
	type TernScreen,
	type TuiScreen,
	type TuiTextMatch,
	ternStyleKey,
	ternStylesDiffer,
	tuiColorKey,
	tuiStyleKey,
	tuiStylesDiffer,
	type UiE2eFixtureContext,
	type UiE2eRequest,
	type UiE2eScenario,
} from "../agent/extensions/_shared/omomp-shared/ui-e2e.ts";

const EXTENSIONS = "agent/extensions";
const TERN_WAIT_MS = 15_000;

const WireMessageSchema = z.object({ role: z.string(), content: z.unknown() });
const TextPartsSchema = z.array(z.object({ text: z.string().optional() }));
const PluginLockSchema = z.object({ settings: z.record(z.string(), z.record(z.string(), z.unknown())) });

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	const parts = TextPartsSchema.safeParse(content);
	return parts.success ? parts.data.map((part) => part.text ?? "").join("\n") : "";
}

function wireMessages(request: UiE2eRequest): { readonly role: string; readonly text: string }[] {
	return request.messages.map((message) => {
		const parsed = WireMessageSchema.parse(message);
		return { role: parsed.role, text: contentText(parsed.content) };
	});
}

function newInput(request: UiE2eRequest): string {
	const messages = wireMessages(request);
	const start = messages.findLastIndex((message) => message.role === "assistant") + 1;
	return messages
		.slice(start)
		.map((message) => message.text)
		.join("\n");
}

function lastUserText(request: UiE2eRequest): string {
	return wireMessages(request).findLast((message) => message.role === "user")?.text ?? "";
}

function tuiShows(screen: TuiScreen, needle: string): TuiTextMatch {
	const match = screen.findText(needle)[0];
	assert.ok(match !== undefined, `the TUI screen lacks ${JSON.stringify(needle)}\n${screen.dumpAnnotated()}`);
	return match;
}

function tuiBelow(screen: TuiScreen, upper: TuiTextMatch, lower: TuiTextMatch): void {
	assert.ok(
		upper.row < lower.row,
		`${JSON.stringify(upper.lineText.trim())} is not above ${JSON.stringify(lower.lineText.trim())}\n${screen.dumpAnnotated()}`,
	);
}

async function ternShows(screen: TernScreen, selector: string, needle: string): Promise<TernMatchedElement> {
	const deadline = Date.now() + TERN_WAIT_MS;
	for (;;) {
		const match = await screen.findByText(selector, needle);
		if (match !== undefined) {
			assert.ok(
				match.computed.visible && match.tree.rect[2] > 0 && match.tree.rect[3] > 0,
				`Tern renders ${selector} ${JSON.stringify(needle)} without a visible box (${JSON.stringify(match.tree.rect)})`,
			);
			return match;
		}
		if (Date.now() > deadline) assert.fail(`Tern shows no ${selector} holding ${JSON.stringify(needle)} within ${TERN_WAIT_MS}ms`);
		await Bun.sleep(100);
	}
}

async function ternNotice(screen: TernScreen, needle: string): Promise<TernMatchedElement> {
	const notice = await ternShows(screen, ".sf-row > .sf-text", needle);
	const [x, y, , height] = notice.computed.rect;
	const icon = (await screen.dump(".sf-row > .sf-icon")).find(
		(node) => node.visible && Math.abs(node.rect[1] - y) < height && node.rect[0] < x,
	);
	assert.ok(icon !== undefined, `the Tern notice ${JSON.stringify(needle)} carries no tone icon`);
	return notice;
}

function ternBelow(upper: TernMatchedElement, lower: TernMatchedElement): void {
	assert.ok(
		upper.tree.rect[1] < lower.tree.rect[1],
		`Tern does not place ${JSON.stringify(upper.tree.text)} above ${JSON.stringify(lower.tree.text)}`,
	);
}

function ternDistinct(left: TernMatchedElement, right: TernMatchedElement): void {
	assert.ok(
		ternStylesDiffer(left.computed, right.computed),
		`Tern styles ${JSON.stringify(left.tree.text)} (${ternStyleKey(left.computed)}) like ${JSON.stringify(right.tree.text)} (${ternStyleKey(right.computed)})`,
	);
}

async function ternWithin(screen: TernScreen, selector: string, label: string, ...parts: readonly TernMatchedElement[]): Promise<void> {
	const regions = (await screen.dump(selector)).filter((node) => node.visible);
	assert.equal(regions.length, 1, `Tern shows ${regions.length} ${label} (${selector}), expected 1`);
	const [region] = regions;
	for (const part of parts) {
		assert.ok(
			region !== undefined && part.computed.nth.startsWith(`${region.nth}>`),
			`Tern renders ${JSON.stringify(part.tree.text)} outside the ${label} (${part.computed.nth})`,
		);
	}
}

async function git(context: UiE2eFixtureContext, cwd: string, args: readonly string[]): Promise<string> {
	const child = Bun.spawn(["git", "-c", "user.name=ui-e2e", "-c", "user.email=ui-e2e@example.invalid", ...args], {
		cwd,
		env: context.env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	if (code !== 0) throw new Error(`git ${args.join(" ")} exited ${code}: ${stdout}${stderr}`);
	return stdout;
}

async function initRepository(context: UiE2eFixtureContext, dir: string): Promise<void> {
	await writeFile(path.join(dir, "NOTES.md"), "# ui-e2e workspace\n");
	await git(context, dir, ["init", "--quiet", "-b", "main"]);
	await git(context, dir, ["add", "NOTES.md"]);
	await git(context, dir, ["commit", "--quiet", "-m", "fixture"]);
}

const WATCHDOG_FILE = path.join(".omp", "WATCHDOG-e2e-guard.md");
const WATCHDOG_SPEC = "---\nname: e2e-guard\ntarget: main\nevery: 1000\n---\nFlag edits outside the workspace.\n";
const WATCHDOG_ON = "e2e-guard: ON · global on · session —";
const WATCHDOG_SWITCHED = 'watchdog "e2e-guard" off for this session';
const WATCHDOG_OFF = "e2e-guard: OFF · global on · session off";

const AUTOUPDATE_OFF = "omp-config: auto-update is off, conflicts are only notified";
const AUTOUPDATE_SWITCHED = "omp-config: auto-update on; takes effect from the next OMP start";
const AUTOUPDATE_ON = "omp-config: auto-update is on, conflicts are only notified";

const FIRST_DRAFT = "ship the e2e draft";
const FIRST_POLISHED = "Ship the polished e2e draft today";
const SECOND_DRAFT = "check the second draft";
const SECOND_POLISHED = "Check the second polished draft now";
const POLISH_REPLY = "Main model got the polished draft";
const POLISH_READY = "Polished draft";
const POLISH_USE = "Use polished text";
const POLISH_KEEP = "Keep original";

const polishBase = {
	covers: [{ kind: "widget", file: `${EXTENSIONS}/input-polish/composer.ts`, name: "input-polish" }],
	extensions: [`${EXTENSIONS}/input-polish/index.ts`],
	models: [{ id: "main" }, { id: "polisher" }],
	model: "scripted/main",
	config: { modelRoles: { default: "scripted/main", "input-polish": "scripted/polisher" } },
	provider: {
		kind: "dynamic",
		reply(request) {
			if (request.model !== "polisher") return { text: POLISH_REPLY };
			return { text: lastUserText(request).includes(JSON.stringify(SECOND_DRAFT)) ? SECOND_POLISHED : FIRST_POLISHED };
		},
	},
} satisfies Partial<UiE2eScenario>;

function assertPolishRequests(requests: readonly UiE2eRequest[]): void {
	const polisher = requests.filter((request) => request.model === "polisher");
	const main = requests.filter((request) => request.model === "main");
	assert.equal(polisher.length, 2, "input-polish did not ask its role model once per chord");
	assert.ok(
		polisher[0] !== undefined && lastUserText(polisher[0]).includes(JSON.stringify(FIRST_DRAFT)),
		"the first polish prompt lacks the draft",
	);
	assert.equal(main.length, 1, "accepting the preview did not send exactly one prompt");
	const sent = main[0] === undefined ? "" : lastUserText(main[0]);
	assert.ok(sent.endsWith(FIRST_POLISHED) && !sent.includes(FIRST_DRAFT), `accepting the preview sent ${JSON.stringify(sent)}`);
}

const MEMBER = "omomp-e2e-member";
const CHANGELOG = [
	"# Changelog",
	"",
	"## [Unreleased]",
	"",
	"## [1.2.0] - 2026-12-10",
	"",
	"### Added",
	"",
	"- Added the e2e widget.",
	"",
	"### Fixed",
	"",
	"- Fixed the e2e card.",
	"",
	"## [1.1.0] - 2026-12-08",
	"",
	"### Changed",
	"",
	"- Changed the e2e layout.",
	"",
	"## [1.0.0] - 2026-12-01",
	"",
	"### Added",
	"",
	"- First release.",
	"",
].join("\n");
const CHANGELOG_HEADER = "omomp · 1 component · 2 release days · 3 changes";
const CHANGELOG_BREAKDOWN = "1 added · 1 changed · 1 fixed · Use /omomp-changelog for details";
const CHANGELOG_LATEST = "omomp-e2e-member v1.2.0";

async function installMember(context: UiE2eFixtureContext): Promise<string> {
	const plugins = path.join(context.homeDir, ".omp", "plugins");
	const member = path.join(plugins, "node_modules", MEMBER);
	await mkdir(member, { recursive: true });
	await writeFile(
		path.join(plugins, "package.json"),
		`${JSON.stringify({ name: "omp-plugins", private: true, dependencies: { [MEMBER]: "1.2.0" } })}\n`,
	);
	await writeFile(
		path.join(member, "package.json"),
		`${JSON.stringify({ name: MEMBER, version: "1.2.0", omomp: { changelog: "CHANGELOG.md" } })}\n`,
	);
	await writeFile(path.join(member, "CHANGELOG.md"), CHANGELOG);
	const marker = path.join(context.agentDir, "omomp-changelog", "seen.json");
	await mkdir(path.dirname(marker), { recursive: true });
	await writeFile(marker, `${JSON.stringify({ [MEMBER]: "1.0.0" })}\n`);
	return marker;
}

const JUDGE_SESSION = "turn-judge-session.jsonl";
const JUDGE_FIRST_HEAD = "turn-judge e2e-judge: when.nudge (stopped 0.92)";
const JUDGE_SECOND_HEAD = "turn-judge e2e-tests: when.untested (tested 0.10)";
const JUDGE_INJECT = "· injected as a system notice";
const JUDGE_FIRST_PROMPT = "Finish the work before reporting.";
const JUDGE_SECOND_PROMPT = "Run the tests before reporting.";
const JUDGE_REPLY = "Continuing after the judge prompt.";

function turnJudgeSession(cwd: string): string {
	const at = (second: number): string => new Date(Date.UTC(2026, 11, 12, 0, 0, second)).toISOString();
	const usage = {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const entries = [
		{ type: "session", version: 3, id: "01a26a27-0000-7000-8000-00000000e2e1", timestamp: at(0), cwd },
		{
			type: "message",
			id: "e2e00001",
			parentId: null,
			timestamp: at(1),
			message: { role: "user", content: [{ type: "text", text: "Summarize the plan." }], timestamp: Date.parse(at(1)) },
		},
		{
			type: "message",
			id: "e2e00002",
			parentId: "e2e00001",
			timestamp: at(2),
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Here is the plan summary." }],
				api: "openai-completions",
				provider: "scripted",
				model: "main",
				usage,
				stopReason: "stop",
				timestamp: Date.parse(at(2)),
			},
		},
		{
			type: "custom_message",
			id: "e2e00003",
			parentId: "e2e00002",
			timestamp: at(3),
			customType: "turn-judge",
			content: `${JUDGE_FIRST_PROMPT}\n\n${JUDGE_SECOND_PROMPT}`,
			display: true,
			details: {
				inject: "system",
				judgments: [
					{
						judge: "e2e-judge",
						rule: "nudge",
						scores: [{ question: "stopped", p: 0.92 }],
						prompt: "Finish the **work** before reporting.",
					},
					{ judge: "e2e-tests", rule: "untested", scores: [{ question: "tested", p: 0.1 }], prompt: JUDGE_SECOND_PROMPT },
				],
			},
		},
	];
	return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

const WAIT_SESSION = "wait-guard-session.jsonl";
const WAIT_HEAD = "wait-guard: continuous wait hit 5m (6m12s, 3 calls) — inspection required";
const WAIT_INSTRUCTION = "Check the e2e build log and process state before waiting again.";
const WAIT_REPLY = "Waiting for the e2e build to finish.";
const WAIT_RAW = "raw directive text";
const WAIT_DIRECTIVE = `<wait-guard>\n${WAIT_RAW} that only the model sees\n</wait-guard>`;

function waitGuardSession(cwd: string): string {
	const at = (second: number): string => new Date(Date.UTC(2026, 11, 14, 0, 0, second)).toISOString();
	const usage = {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const entries = [
		{ type: "session", version: 3, id: "01a26a27-0000-7000-8000-00000000e2e2", timestamp: at(0), cwd },
		{
			type: "message",
			id: "e2e10001",
			parentId: null,
			timestamp: at(1),
			message: { role: "user", content: [{ type: "text", text: "Wait for the e2e build." }], timestamp: Date.parse(at(1)) },
		},
		{
			type: "message",
			id: "e2e10002",
			parentId: "e2e10001",
			timestamp: at(2),
			message: {
				role: "assistant",
				content: [{ type: "text", text: WAIT_REPLY }],
				api: "openai-completions",
				provider: "scripted",
				model: "main",
				usage,
				stopReason: "stop",
				timestamp: Date.parse(at(2)),
			},
		},
		{
			type: "custom_message",
			id: "e2e10003",
			parentId: "e2e10002",
			timestamp: at(3),
			customType: "omp-config/wait-guard",
			content: WAIT_DIRECTIVE,
			display: true,
			details: {
				waitedMs: 372_000,
				maxMs: 300_000,
				streakCalls: 3,
				trip: 1,
				episodeWaitedMs: 372_000,
				episodeElapsedMs: 372_000,
				instruction: WAIT_INSTRUCTION,
				delivery: "interrupt",
			},
		},
	];
	return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

const WT_BRANCH = "e2e-wt";
const WT_QUEUED = "Queued: the new worktree is created when this turn ends";
const WT_CREATED = "Moved to a new worktree";
const WT_CREATE_REPLY = "Now working in the e2e worktree.";
const WT_CHECKED = "Check only; nothing changed";
const WT_SAFE = "SAFE: no file in the worktree would be lost";
const WT_REMOVE_QUEUED = "Queued: when this turn ends the session moves to the main checkout and the worktree is removed";
const WT_REMOVED = "Worktree removed";
const WT_BRANCH_KEPT = "kept; all commits are on the main checkout's HEAD";
const WT_REMOVE_REPLY = "Back in the main checkout.";

function checkedConfirm(requests: readonly UiE2eRequest[]): string {
	const confirm = requests[1] === undefined ? undefined : /confirm="([^"]+)"/.exec(newInput(requests[1]))?.[1];
	assert.ok(confirm !== undefined, "the wt_remove check returned no confirm value");
	return confirm;
}

export default defineUiE2eSuite({
	scenarios: [
		{
			id: "watchdog-command",
			covers: [{ kind: "command", file: `${EXTENSIONS}/watchdog-agent/commands.ts`, name: "watchdog" }],
			extensions: [`${EXTENSIONS}/watchdog-agent/index.ts`],
			async fixture(context) {
				const spec = path.join(context.cwd, WATCHDOG_FILE);
				await mkdir(path.dirname(spec), { recursive: true });
				await writeFile(spec, WATCHDOG_SPEC);
				return {
					async cleanup() {
						assert.equal(await readFile(spec, "utf8"), WATCHDOG_SPEC, "a session-scoped /watchdog off rewrote the watchdog file");
					},
				};
			},
			provider: { kind: "by-model", turns: {} },
			steps: [
				{ kind: "type", text: "/watchdog" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: WATCHDOG_ON },
				{ kind: "type", text: "/watchdog off e2e-guard session" },
				{ kind: "key", combo: "Enter" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: "off for this session" },
				{ kind: "type", text: "/watchdog" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: WATCHDOG_OFF },
			],
			activationMarkers: [WATCHDOG_OFF],
			assertCommon({ requests }) {
				assert.equal(requests.length, 0, "/watchdog reached the model");
			},
			assertTui({ screen }) {
				const on = tuiShows(screen, WATCHDOG_ON);
				const switched = tuiShows(screen, WATCHDOG_SWITCHED);
				const off = tuiShows(screen, WATCHDOG_OFF);
				tuiBelow(screen, on, switched);
				tuiBelow(screen, switched, off);
				assert.ok(
					off.nextLine?.includes(WATCHDOG_FILE),
					`the list does not name the watchdog file under its entry\n${screen.dumpAnnotated()}`,
				);
				for (const notice of [on, switched, off]) {
					assert.notEqual(notice.dominantStyle.fg.kind, "default", `${JSON.stringify(notice.lineText.trim())} lost the notice style`);
				}
			},
			async assertTern({ screen }) {
				const notice = await ternNotice(screen, WATCHDOG_OFF);
				assert.match(notice.tree.text, / \/\S+\/work\/\.omp\//, "the Tern notice does not name the watchdog file");
			},
		},
		{
			id: "omp-config-autoupdate-command",
			covers: [{ kind: "command", file: `${EXTENSIONS}/omp-config-autoupdate/index.ts`, name: "omp-config-autoupdate" }],
			extensions: [`${EXTENSIONS}/omp-config-autoupdate/index.ts`],
			fixture(context) {
				return {
					async cleanup() {
						const lock = PluginLockSchema.parse(
							JSON.parse(await readFile(path.join(context.homeDir, ".omp", "plugins", "omp-plugins.lock.json"), "utf8")),
						);
						assert.equal(
							lock.settings["omp-config"]?.["omp-config-autoupdate.enabled"],
							true,
							"/omp-config-autoupdate on did not reach the isolated plugin settings",
						);
					},
				};
			},
			provider: { kind: "by-model", turns: {} },
			steps: [
				{ kind: "type", text: "/omp-config-autoupdate" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: AUTOUPDATE_OFF },
				{ kind: "type", text: "/omp-config-autoupdate on" },
				{ kind: "key", combo: "Enter" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: AUTOUPDATE_SWITCHED },
				{ kind: "type", text: "/omp-config-autoupdate status" },
				{ kind: "key", combo: "Enter" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: AUTOUPDATE_ON },
			],
			activationMarkers: [AUTOUPDATE_ON],
			assertCommon({ requests }) {
				assert.equal(requests.length, 0, "/omp-config-autoupdate reached the model");
			},
			assertTui({ screen }) {
				const off = tuiShows(screen, AUTOUPDATE_OFF);
				const switched = tuiShows(screen, AUTOUPDATE_SWITCHED);
				const on = tuiShows(screen, AUTOUPDATE_ON);
				tuiBelow(screen, off, switched);
				tuiBelow(screen, switched, on);
				for (const notice of [off, switched, on]) {
					assert.notEqual(notice.dominantStyle.fg.kind, "default", `${JSON.stringify(notice.lineText.trim())} lost the notice style`);
				}
			},
			async assertTern({ screen }) {
				const notice = await ternNotice(screen, AUTOUPDATE_ON);
				assert.ok(
					notice.tree.text.includes("/omp-config-autoupdate run updates now"),
					`the Tern notice lost the run hint: ${notice.tree.text}`,
				);
			},
		},
		{
			...polishBase,
			id: "input-polish-preview-tui",
			backends: ["tui"],
			steps: [
				{ kind: "type", text: FIRST_DRAFT },
				{ kind: "type", text: "\u001bs" },
				{ kind: "expect-text", text: FIRST_POLISHED },
				{ kind: "expect-text", text: POLISH_READY },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: POLISH_REPLY },
				{ kind: "type", text: SECOND_DRAFT },
				{ kind: "type", text: "\u001bs" },
				{ kind: "expect-text", text: SECOND_POLISHED },
				{ kind: "expect-text", text: POLISH_READY },
			],
			activationMarkers: [FIRST_POLISHED, POLISH_REPLY, SECOND_POLISHED, POLISH_READY],
			assertCommon({ requests }) {
				assertPolishRequests(requests);
			},
			assertTui({ screen }) {
				const sent = tuiShows(screen, FIRST_POLISHED);
				const reply = tuiShows(screen, POLISH_REPLY);
				const title = tuiShows(screen, "Polish preview");
				const ready = tuiShows(screen, POLISH_READY);
				const body = screen.findText(SECOND_POLISHED).find((match) => match.row > ready.row);
				const actions = tuiShows(screen, "use polished text");
				const draft = tuiShows(screen, SECOND_DRAFT);
				assert.ok(body !== undefined, `the preview has no body under its item\n${screen.dumpAnnotated()}`);
				for (const [upper, lower] of [
					[sent, reply],
					[reply, title],
					[title, ready],
					[ready, body],
					[body, actions],
					[actions, draft],
				] as const) {
					tuiBelow(screen, upper, lower);
				}
				assert.ok(ready.lineText.includes(SECOND_POLISHED), `the preview item does not show the polished text\n${screen.dumpAnnotated()}`);
				assert.ok(
					tuiStylesDiffer(ready.dominantStyle, actions.dominantStyle),
					`the preview item (${tuiStyleKey(ready.dominantStyle)}) is styled like its action hints (${tuiStyleKey(actions.dominantStyle)})`,
				);
				assert.notEqual(
					tuiColorKey(draft.dominantStyle.fg),
					tuiColorKey(sent.dominantStyle.fg),
					`the draft under the open preview is not dimmed\n${screen.dumpAnnotated()}`,
				);
			},
		},
		{
			...polishBase,
			id: "input-polish-preview-tern",
			backends: ["tern"],
			pluginSettings: { "omp-config": { "input-polish.key": "alt+enter" } },
			steps: [
				{ kind: "type", text: FIRST_DRAFT },
				{ kind: "key", combo: "Alt+Enter" },
				{ kind: "tern-shot", name: "preview" },
			],
			activationMarkers: ["input-polish: omp reserves alt+enter; input-polish still takes it"],
			async assertTern({ screen, requests }) {
				try {
					await ternShows(screen, ".pk-label", POLISH_READY);
					await ternShows(screen, ".pk-detail", FIRST_POLISHED);
					await screen.key("Enter");
					await screen.expectSurface(POLISH_REPLY);
					await screen.type(SECOND_DRAFT);
					await screen.key("Alt+Enter");
					const detail = await ternShows(screen, ".pk-detail", SECOND_POLISHED);
					const ready = await ternShows(screen, ".pk-label", POLISH_READY);
					await ternShows(screen, ".lbl", POLISH_USE);
					await ternShows(screen, ".lbl", POLISH_KEEP);
					await ternShows(screen, ".sf-t-dim", SECOND_DRAFT);
					ternBelow(ready, detail);
					ternDistinct(ready, detail);
					assertPolishRequests(requests);
				} finally {
					// The runner exits omp by typing /exit into the composer: a draft left there becomes a prompt, omp keeps running and every later Tern scenario fails to boot.
					await screen.key("Escape");
					await screen.key("Ctrl+c");
				}
			},
		},
		{
			id: "omomp-changelog-start-and-command",
			covers: [
				{ kind: "message-renderer", file: `${EXTENSIONS}/omomp-changelog/index.ts`, name: "omomp-changelog-start" },
				{ kind: "command", file: `${EXTENSIONS}/omomp-changelog/index.ts`, name: "omomp-changelog" },
			],
			extensions: [`${EXTENSIONS}/omomp-changelog/index.ts`],
			async fixture(context) {
				const marker = await installMember(context);
				return {
					async cleanup() {
						assert.deepEqual(
							JSON.parse(await readFile(marker, "utf8")),
							{ [MEMBER]: "1.2.0" },
							"showing the upgrade did not advance the marker",
						);
					},
				};
			},
			provider: { kind: "by-model", turns: {} },
			steps: [
				{ kind: "expect-text", text: CHANGELOG_HEADER },
				{ kind: "type", text: "/omomp-changelog last" },
				{ kind: "key", combo: "Enter" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: CHANGELOG_LATEST },
			],
			activationMarkers: [CHANGELOG_HEADER, CHANGELOG_BREAKDOWN, CHANGELOG_LATEST],
			assertCommon({ requests }) {
				assert.equal(requests.length, 0, "the changelog reached the model");
			},
			assertTui({ screen }) {
				const header = tuiShows(screen, CHANGELOG_HEADER);
				const breakdown = tuiShows(screen, CHANGELOG_BREAKDOWN);
				const component = tuiShows(screen, `${MEMBER}  1.0.0 → 1.2.0`);
				const day = tuiShows(screen, "2026-12-10");
				const release = tuiShows(screen, CHANGELOG_LATEST);
				tuiBelow(screen, header, breakdown);
				tuiBelow(screen, breakdown, component);
				tuiBelow(screen, component, day);
				tuiBelow(screen, day, release);
				assert.ok(component.lineText.includes("3 changes"), `the component row lacks its change count\n${screen.dumpAnnotated()}`);
				assert.ok(header.dominantStyle.bold, `the start header is not bold\n${screen.dumpAnnotated()}`);
				assert.ok(
					tuiStylesDiffer(header.dominantStyle, breakdown.dominantStyle),
					`the start header (${tuiStyleKey(header.dominantStyle)}) is styled like its breakdown (${tuiStyleKey(breakdown.dominantStyle)})`,
				);
				assert.equal(
					screen.findText("2026-12-08").length,
					0,
					`/omomp-changelog last showed more than the latest release day\n${screen.dumpAnnotated()}`,
				);
			},
			async assertTern({ screen }) {
				const header = await ternShows(screen, ".sf-t-strong", CHANGELOG_HEADER);
				const breakdown = await ternShows(screen, ".sf-text", CHANGELOG_BREAKDOWN);
				const component = await ternShows(screen, ".sf-item-label", MEMBER);
				const versions = await ternShows(screen, ".sf-item-detail", "1.0.0 → 1.2.0");
				await ternShows(screen, ".sf-item-value", "3 changes");
				const day = await ternShows(screen, "h2", "2026-12-10");
				const release = await ternShows(screen, "h3", CHANGELOG_LATEST);
				ternBelow(header, breakdown);
				ternBelow(breakdown, component);
				ternBelow(component, day);
				ternBelow(day, release);
				ternDistinct(header, breakdown);
				ternDistinct(component, versions);
				ternDistinct(header, day);
				assert.equal(
					(await screen.tree("h2")).filter((node) => node.text.includes("2026-12-08")).length,
					0,
					"/omomp-changelog last showed more than the latest release day",
				);
			},
		},
		{
			id: "omomp-changelog-start-expanded",
			covers: [{ kind: "message-renderer", file: `${EXTENSIONS}/omomp-changelog/index.ts`, name: "omomp-changelog-start" }],
			extensions: [`${EXTENSIONS}/omomp-changelog/index.ts`],
			config: { startup: { showSplash: false, setupWizard: false, changelogMode: "expanded" } },
			async fixture(context) {
				await installMember(context);
				return undefined;
			},
			provider: { kind: "by-model", turns: {} },
			steps: [{ kind: "expect-text", text: CHANGELOG_HEADER }],
			activationMarkers: [CHANGELOG_HEADER, "Changed the e2e layout."],
			assertTui({ screen }) {
				const header = tuiShows(screen, CHANGELOG_HEADER);
				const latest = tuiShows(screen, "2026-12-10");
				const added = tuiShows(screen, "Added the e2e widget.");
				const earlier = tuiShows(screen, "2026-12-08");
				const changed = tuiShows(screen, "Changed the e2e layout.");
				tuiBelow(screen, header, latest);
				tuiBelow(screen, latest, added);
				tuiBelow(screen, added, earlier);
				tuiBelow(screen, earlier, changed);
				assert.equal(
					screen.findText("Use /omomp-changelog for details").length,
					0,
					`the expanded layout printed the summary breakdown\n${screen.dumpAnnotated()}`,
				);
				assert.ok(
					tuiStylesDiffer(latest.dominantStyle, added.dominantStyle),
					`the release-day heading (${tuiStyleKey(latest.dominantStyle)}) is styled like its entries (${tuiStyleKey(added.dominantStyle)})`,
				);
			},
			async assertTern({ screen }) {
				const header = await ternShows(screen, ".sf-t-strong", CHANGELOG_HEADER);
				const latest = await ternShows(screen, "h2", "2026-12-10");
				const category = await ternShows(screen, "h4", "Added");
				const earlier = await ternShows(screen, "h2", "2026-12-08");
				ternBelow(header, latest);
				ternBelow(latest, category);
				ternBelow(category, earlier);
				ternDistinct(header, latest);
				ternDistinct(latest, category);
			},
		},
		{
			id: "turn-judge-replayed-prompt",
			covers: [{ kind: "message-renderer", file: `${EXTENSIONS}/turn-judge/index.ts`, name: "turn-judge" }],
			extensions: [`${EXTENSIONS}/turn-judge/index.ts`],
			session: { kind: "resume", file: JUDGE_SESSION },
			async fixture(context) {
				await writeFile(path.join(context.cwd, JUDGE_SESSION), turnJudgeSession(context.cwd));
				return undefined;
			},
			provider: { kind: "dynamic", reply: () => ({ text: JUDGE_REPLY }) },
			steps: [
				{ kind: "expect-text", text: JUDGE_SECOND_HEAD },
				{ kind: "type", text: "continue" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: JUDGE_REPLY },
			],
			activationMarkers: [JUDGE_FIRST_HEAD, JUDGE_SECOND_HEAD, JUDGE_REPLY],
			assertCommon({ requests }) {
				const live = requests.at(-1);
				assert.ok(live !== undefined, "omp sent no request after the replayed prompt");
				const input = newInput(live);
				for (const text of [JUDGE_FIRST_PROMPT, JUDGE_SECOND_PROMPT, "continue"]) {
					assert.ok(input.includes(text), `the live request lacks ${JSON.stringify(text)} after the replayed turn`);
				}
			},
			assertTui({ screen }) {
				const first = tuiShows(screen, JUDGE_FIRST_HEAD);
				const firstPrompt = tuiShows(screen, JUDGE_FIRST_PROMPT);
				const second = tuiShows(screen, JUDGE_SECOND_HEAD);
				const secondPrompt = tuiShows(screen, JUDGE_SECOND_PROMPT);
				tuiBelow(screen, first, firstPrompt);
				tuiBelow(screen, firstPrompt, second);
				tuiBelow(screen, second, secondPrompt);
				assert.ok(first.lineText.includes(JUDGE_INJECT), `the judgment head lacks its delivery\n${screen.dumpAnnotated()}`);
				assert.ok(first.dominantStyle.bold, `the judgment head is not bold\n${screen.dumpAnnotated()}`);
				assert.ok(
					tuiStylesDiffer(first.dominantStyle, firstPrompt.dominantStyle),
					`the judgment head (${tuiStyleKey(first.dominantStyle)}) is styled like its prompt (${tuiStyleKey(firstPrompt.dominantStyle)})`,
				);
				assert.equal(screen.findText("**work**").length, 0, `the judgment prompt markdown was printed raw\n${screen.dumpAnnotated()}`);
				const emphasis = firstPrompt.cells.slice(JUDGE_FIRST_PROMPT.indexOf("work"), JUDGE_FIRST_PROMPT.indexOf("work") + "work".length);
				assert.ok(
					emphasis.length === 4 && emphasis.every((cell) => cell.style.bold),
					`the emphasized word of the prompt is not bold\n${screen.dumpAnnotated()}`,
				);
			},
			async assertTern({ screen }) {
				const first = await ternShows(screen, ".sf-t-strong", JUDGE_FIRST_HEAD);
				const inject = await ternShows(screen, ".sf-t-muted", JUDGE_INJECT);
				const emphasis = await ternShows(screen, "strong", "work");
				const second = await ternShows(screen, ".sf-t-strong", JUDGE_SECOND_HEAD);
				const secondPrompt = await ternShows(screen, "p", JUDGE_SECOND_PROMPT);
				ternBelow(first, emphasis);
				ternBelow(emphasis, second);
				ternBelow(second, secondPrompt);
				ternDistinct(first, inject);
			},
		},
		{
			id: "wait-guard-timeout-notice",
			covers: [{ kind: "message-renderer", file: `${EXTENSIONS}/wait-guard/index.ts`, name: "omp-config/wait-guard" }],
			extensions: [`${EXTENSIONS}/wait-guard/index.ts`],
			session: { kind: "resume", file: WAIT_SESSION },
			async fixture(context) {
				await writeFile(path.join(context.cwd, WAIT_SESSION), waitGuardSession(context.cwd));
				return undefined;
			},
			provider: { kind: "by-model", turns: {} },
			steps: [{ kind: "expect-text", text: WAIT_HEAD }],
			activationMarkers: [WAIT_HEAD, WAIT_INSTRUCTION],
			assertCommon({ requests }) {
				assert.equal(requests.length, 0, "replaying the wait-guard notice reached the model");
			},
			assertTui({ screen }) {
				const reply = tuiShows(screen, WAIT_REPLY);
				const head = tuiShows(screen, WAIT_HEAD);
				const body = tuiShows(screen, WAIT_INSTRUCTION);
				tuiBelow(screen, reply, head);
				tuiBelow(screen, head, body);
				assert.ok(head.dominantStyle.bold, `the wait-guard head is not bold\n${screen.dumpAnnotated()}`);
				assert.notEqual(head.dominantStyle.fg.kind, "default", `the wait-guard head lost its warning tone\n${screen.dumpAnnotated()}`);
				assert.notEqual(
					tuiColorKey(head.dominantStyle.fg),
					tuiColorKey(body.dominantStyle.fg),
					`the wait-guard head is colored like its instruction\n${screen.dumpAnnotated()}`,
				);
				assert.ok(
					tuiStylesDiffer(head.dominantStyle, body.dominantStyle),
					`the wait-guard head (${tuiStyleKey(head.dominantStyle)}) is styled like its instruction (${tuiStyleKey(body.dominantStyle)})`,
				);
				assert.equal(screen.findText(WAIT_RAW).length, 0, `the wait-guard directive was printed raw\n${screen.dumpAnnotated()}`);
			},
			async assertTern({ screen }) {
				const reply = await ternShows(screen, "p", WAIT_REPLY);
				const head = await ternShows(screen, ".sf-t-strong", WAIT_HEAD);
				const body = await ternShows(screen, "p", WAIT_INSTRUCTION);
				await ternWithin(screen, ".sf-main", "transcript", reply, head, body);
				await ternWithin(screen, '.sf-section[data-tone="warning"]', "warning-toned section", head, body);
				ternBelow(reply, head);
				ternBelow(head, body);
				ternDistinct(head, body);
				assert.notEqual(
					head.computed.fontWeight,
					body.computed.fontWeight,
					`the wait-guard head (${ternStyleKey(head.computed)}) is weighted like its instruction (${ternStyleKey(body.computed)})`,
				);
				assert.equal(
					(await screen.tree()).filter((node) => node.text.includes(WAIT_RAW)).length,
					0,
					"Tern printed the wait-guard directive raw",
				);
			},
		},
		{
			id: "wt-create",
			covers: [
				{ kind: "tool-render", file: `${EXTENSIONS}/wt-tool/index.ts`, name: "wt" },
				{ kind: "message-renderer", file: `${EXTENSIONS}/wt-tool/index.ts`, name: "wt-tool" },
			],
			extensions: [`${EXTENSIONS}/wt-tool/index.ts`],
			async fixture(context) {
				await initRepository(context, context.cwd);
				return {
					async cleanup() {
						const listed = await git(context, context.cwd, ["worktree", "list", "--porcelain"]);
						const created = listed.split("\n\n").find((entry) => entry.includes(`branch refs/heads/${WT_BRANCH}`));
						assert.ok(
							created?.includes(path.join(context.homeDir, ".omp", "wt")),
							`wt did not create the worktree under the isolated home:\n${listed}`,
						);
					},
				};
			},
			provider: {
				kind: "dynamic",
				reply(request) {
					const input = newInput(request);
					if (input.includes("Make a worktree for e2e")) return { calls: [{ name: "wt", arguments: { branch: WT_BRANCH } }] };
					if (input.includes("Queued: a new worktree")) return { text: "Ending the turn so /wt runs." };
					if (input.includes("New worktree created")) return { text: WT_CREATE_REPLY };
					return { text: `unexpected input: ${input.slice(0, 200)}` };
				},
			},
			steps: [
				{ kind: "type", text: "Make a worktree for e2e" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: WT_CREATE_REPLY },
				{ kind: "tern-click", selector: ".sf-work-line" },
			],
			activationMarkers: [WT_QUEUED, WT_CREATED, WT_CREATE_REPLY],
			assertCommon({ requests }) {
				assert.equal(requests.length, 3, "the wt flow did not take three model turns");
				assert.ok(
					requests[0]?.toolNames.includes("wt") && requests[0].toolNames.includes("wt_remove"),
					"the main TUI session did not get wt and wt_remove",
				);
				assert.ok(
					requests[2] !== undefined && newInput(requests[2]).includes("New worktree created; this session moved from"),
					"the created report did not reach the model",
				);
			},
			assertTui({ screen }) {
				const head = tuiShows(screen, `Worktree ${WT_BRANCH}`);
				const queued = tuiShows(screen, WT_QUEUED);
				const branch = tuiShows(screen, `Branch  ${WT_BRANCH}`);
				const created = tuiShows(screen, WT_CREATED);
				const target = tuiShows(screen, "New worktree");
				tuiBelow(screen, head, queued);
				tuiBelow(screen, queued, branch);
				tuiBelow(screen, branch, created);
				tuiBelow(screen, created, target);
				assert.ok(
					target.lineText.includes(path.join(".omp", "wt", `${WT_BRANCH}-`)),
					`the report does not show the new worktree path\n${screen.dumpAnnotated()}`,
				);
				assert.ok(
					queued.dominantStyle.bold && created.dominantStyle.bold,
					`the card status or report head is not bold\n${screen.dumpAnnotated()}`,
				);
				assert.ok(
					tuiStylesDiffer(queued.dominantStyle, branch.dominantStyle),
					`the card status (${tuiStyleKey(queued.dominantStyle)}) is styled like its facts (${tuiStyleKey(branch.dominantStyle)})`,
				);
				assert.ok(
					tuiStylesDiffer(created.dominantStyle, target.dominantStyle),
					`the report head (${tuiStyleKey(created.dominantStyle)}) is styled like its facts (${tuiStyleKey(target.dominantStyle)})`,
				);
			},
			async assertTern({ screen }) {
				const call = await ternShows(screen, ".sf-work-cmd", `branch="${WT_BRANCH}"`);
				const queued = await ternShows(screen, ".sf-t-strong", WT_QUEUED);
				const created = await ternShows(screen, ".sf-t-strong", WT_CREATED);
				const key = await ternShows(screen, ".sf-kv-k", "New worktree");
				const value = await ternShows(screen, ".sf-t-path", `${WT_BRANCH}-`);
				ternBelow(call, queued);
				ternBelow(queued, created);
				ternBelow(created, key);
				ternDistinct(created, key);
				ternDistinct(key, value);
			},
		},
		{
			id: "wt-remove",
			covers: [
				{ kind: "tool-render", file: `${EXTENSIONS}/wt-tool/index.ts`, name: "wt_remove" },
				{ kind: "message-renderer", file: `${EXTENSIONS}/wt-tool/index.ts`, name: "wt-tool" },
			],
			extensions: [`${EXTENSIONS}/wt-tool/index.ts`],
			rows: 70,
			async fixture(context) {
				const main = path.join(path.dirname(context.cwd), "main");
				await mkdir(main);
				await initRepository(context, main);
				await git(context, main, ["worktree", "add", "--quiet", "-b", WT_BRANCH, context.cwd]);
				return {
					async cleanup() {
						assert.ok(!existsSync(context.cwd), `wt_remove left the worktree ${context.cwd}`);
						assert.ok((await git(context, main, ["branch", "--list", WT_BRANCH])).includes(WT_BRANCH), "wt_remove deleted the branch");
					},
				};
			},
			provider: {
				kind: "dynamic",
				reply(request) {
					const input = newInput(request);
					if (input.includes("Remove this worktree")) return { calls: [{ name: "wt_remove", arguments: {} }] };
					const confirm = /confirm="([^"]+)"/.exec(input)?.[1];
					if (input.includes(`${WT_CHECKED}.`) && confirm !== undefined) return { calls: [{ name: "wt_remove", arguments: { confirm } }] };
					if (input.includes("Queued removal")) return { text: "Ending the turn so the removal runs." };
					if (input.includes("Removed the worktree")) return { text: WT_REMOVE_REPLY };
					return { text: `unexpected input: ${input.slice(0, 200)}` };
				},
			},
			steps: [
				{ kind: "type", text: "Remove this worktree" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: WT_REMOVE_REPLY },
				{ kind: "tern-click", selector: ".sf-work-line" },
			],
			activationMarkers: [WT_SAFE, WT_REMOVE_QUEUED, WT_REMOVED, WT_REMOVE_REPLY],
			assertCommon({ requests }) {
				assert.equal(requests.length, 4, "the wt_remove flow did not take four model turns");
				assert.ok(
					requests[2] !== undefined && newInput(requests[2]).includes("Queued removal"),
					"the confirmed wt_remove did not queue the removal",
				);
				assert.ok(
					requests[3] !== undefined && newInput(requests[3]).includes("Removed the worktree"),
					"the removal report did not reach the model",
				);
			},
			assertTui({ screen, requests }) {
				const checked = tuiShows(screen, WT_CHECKED);
				const safe = tuiShows(screen, WT_SAFE);
				const confirm = tuiShows(screen, "Confirm value");
				assert.ok(
					confirm.lineText.includes(checkedConfirm(requests)),
					`the check card shows another confirm value\n${screen.dumpAnnotated()}`,
				);
				const queued = tuiShows(screen, WT_REMOVE_QUEUED);
				const removed = tuiShows(screen, WT_REMOVED);
				const kept = tuiShows(screen, WT_BRANCH_KEPT);
				tuiBelow(screen, checked, safe);
				tuiBelow(screen, safe, confirm);
				tuiBelow(screen, confirm, queued);
				tuiBelow(screen, queued, removed);
				tuiBelow(screen, removed, kept);
				assert.ok(safe.dominantStyle.bold && queued.dominantStyle.bold, `a card status is not bold\n${screen.dumpAnnotated()}`);
				assert.ok(
					tuiStylesDiffer(removed.dominantStyle, kept.dominantStyle),
					`the report head (${tuiStyleKey(removed.dominantStyle)}) is styled like its facts (${tuiStyleKey(kept.dominantStyle)})`,
				);
			},
			async assertTern({ screen, requests }) {
				const confirm = checkedConfirm(requests);
				const safe = await ternShows(screen, ".sf-t-strong", WT_SAFE);
				const key = await ternShows(screen, ".sf-kv-k", "Confirm value");
				const blockers = await ternShows(screen, ".sf-t-num", "0");
				await ternShows(screen, ".sf-kv-v", confirm);
				const call = await ternShows(screen, ".sf-work-cmd", `confirm="${confirm}"`);
				const removed = await ternShows(screen, ".sf-t-strong", WT_REMOVED);
				await ternShows(screen, ".sf-kv-v", WT_BRANCH_KEPT);
				ternBelow(safe, key);
				ternBelow(call, removed);
				ternDistinct(safe, key);
				ternDistinct(key, blockers);
			},
		},
	],
});
