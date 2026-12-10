import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { createExtensionModelQuery } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/model-api";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { stubExtensionApi, stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import { runObserver } from "../agent/extensions/watchdog-agent/review.ts";
import { parseWatchdogFile } from "../agent/extensions/watchdog-agent/spec.ts";
import { loggerOf, sessionManagerOf } from "./host-fixtures.ts";

type Logged = { readonly level: "info" | "warn"; readonly message: string };

const root = mkdtempSync("/tmp/omp-watchdog-observer-");
let registry: ModelRegistry;

beforeAll(async () => {
	registerMockApi();
	const auth = await AuthStorage.create(join(root, "agent.db"));
	auth.keys.setRuntime("mock", "test-key");
	registry = new ModelRegistry(auth, join(root, "models.yml"));
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

function observerSpec() {
	const file = join(root, "WATCHDOG-Intent.md");
	writeFileSync(file, "---\ntarget: main\ninject: none\nmodel: mock/mock-model\ntools: [read]\n---\nRecord settled decisions.\n");
	const parsed = parseWatchdogFile(file);
	if (parsed.kind !== "ok" || parsed.spec.kind !== "observer") throw new Error("the observer file did not parse as an observer");
	return parsed.spec;
}

async function observe(reply: string) {
	const model = createMockModel({ handler: { content: [reply] } });
	const logged: Logged[] = [];
	const pi = stubExtensionApi({
		logger: loggerOf({
			info: (message) => logged.push({ level: "info", message }),
			warn: (message) => logged.push({ level: "warn", message }),
		}),
	});
	const ctx = stubExtensionContext({
		cwd: root,
		modelRegistry: registry,
		models: Object.assign(
			createExtensionModelQuery(registry, undefined, () => undefined),
			{
				resolve: (selector: string) => (selector === "mock/mock-model" ? model : undefined),
				current: () => undefined,
			},
		),
		sessionManager: sessionManagerOf(root, { getSessionId: () => "watched-session" }),
	});
	const verdict = await runObserver(pi, ctx, observerSpec(), "user: decide the storage layout", new AbortController().signal);
	return { verdict, logged, calls: model.calls.length };
}

describe("watchdog observer STATUS line", () => {
	test("STATUS: nothing on the first line followed by explanation passes and logs observer done", async () => {
		const { verdict, logged, calls } = await observe(
			"STATUS: nothing\nThe transcript contains only a provider refusal error.\nNo settled architectural decision is recorded.",
		);
		expect(calls).toBe(1);
		expect(verdict).toEqual({ kind: "pass" });
		expect(logged).toHaveLength(1);
		expect(logged[0]).toMatchObject({ level: "info" });
		expect(logged[0]?.message).toStartWith('watchdog "Intent": observer done — STATUS: nothing The transcript');
	});

	test("STATUS: done in a middle line followed by explanation passes", async () => {
		const { verdict, logged } = await observe("Recorded D12.\nSTATUS: done — wrote decision D12\nIt names the storage layout.");
		expect(verdict).toEqual({ kind: "pass" });
		expect(logged.map((entry) => entry.level)).toEqual(["info"]);
	});

	test("STATUS: failed on the first line keeps its reason and retries the window", async () => {
		const { verdict, logged } = await observe("STATUS: failed — intent ref exited 1\nThe CLI printed: unknown repo.\nNothing was written.");
		expect(verdict).toBeNull();
		expect(logged).toEqual([
			{ level: "warn", message: 'watchdog "Intent": observer failed — will retry this window: intent ref exited 1' },
		]);
	});

	test("a STATUS line on the last line is judged as before", async () => {
		expect((await observe("Checked the transcript.\nSTATUS: done — nothing new")).verdict).toEqual({ kind: "pass" });
		const failed = await observe("Checked the transcript.\nSTATUS: failed — intent tree timed out");
		expect(failed.verdict).toBeNull();
		expect(failed.logged).toEqual([
			{ level: "warn", message: 'watchdog "Intent": observer failed — will retry this window: intent tree timed out' },
		]);
	});

	test("the last of several STATUS lines decides", async () => {
		const { verdict, logged } = await observe("STATUS: failed — first try\nRetried with the right repo.\nSTATUS: done — recorded D3");
		expect(verdict).toEqual({ kind: "pass" });
		expect(logged.map((entry) => entry.level)).toEqual(["info"]);
	});

	test("STATUS: inside a line is not a STATUS line", async () => {
		const { verdict, logged } = await observe("The marker STATUS: done appears mid-sentence.\nNo line starts with it.");
		expect(verdict).toBeNull();
		expect(logged).toHaveLength(1);
		expect(logged[0]?.message).toStartWith('watchdog "Intent": observer reply has no STATUS line — will retry this window: The marker');
	});

	test("an empty reply has no STATUS line", async () => {
		const { verdict, logged } = await observe("");
		expect(verdict).toBeNull();
		expect(logged).toEqual([{ level: "warn", message: 'watchdog "Intent": observer reply has no STATUS line — will retry this window: ' }]);
	});
});
