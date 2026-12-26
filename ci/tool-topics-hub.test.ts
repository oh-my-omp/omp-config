import { describe, expect, test } from "bun:test";
import { InternalUrlRouter, type ResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import {
	clearSessionToolTopics,
	getToolTopicInjections,
	registerToolTopics,
	setSessionToolTopicSource,
	upsertSessionToolTopic,
} from "../agent/extensions/_shared/omomp-shared/internal-url.ts";
import type { ToolDocs } from "../agent/extensions/tool-topics/catalog.ts";
import { installToolTopicInjection } from "../agent/extensions/tool-topics/injection.ts";
import { publishTopics } from "../agent/extensions/tool-topics/registry.ts";
import {
	createToolTopicsHost,
	isolateToolTopicsState,
	loadToolTopics,
	type NativeTools,
	type ToolTopicsHost,
	withRegisteredSession,
} from "./tool-topics-host.ts";

type ReadHelp = (url: string) => Promise<string>;

const SESSION = { id: "ToolTopicsServed", sessionId: "sess-served" };

async function inSession(
	tools: NativeTools,
	body: (host: ToolTopicsHost, help: ReadHelp) => Promise<void>,
	agent: typeof SESSION = SESSION,
): Promise<void> {
	await withRegisteredSession({ ...agent, tools }, async () => {
		const session = AgentRegistry.global().get(agent.id)?.session;
		if (!session || !isLocalAgentSession(session)) throw new Error("the test session is not registered");
		// SAFETY: omp's help:// handler reads only getToolByName from the tool session
		const context: ResolveContext = { session: session as unknown as NonNullable<ResolveContext["session"]> };
		const host = loadToolTopics({ sessionId: agent.sessionId, agentId: agent.id });
		await body(host, async (url) => String((await InternalUrlRouter.instance().resolve(url, context)).content));
	});
}

isolateToolTopicsState();

describe("tool-topics unified help:// integration and auto-injection", () => {
	test("omp's own help:// lists and serves native, plugin and tool-topics topics once the session starts", async () => {
		const native = InternalUrlRouter.instance().getHandler("help");
		await inSession(
			{
				read: { sources: "# Native read sources", urls: "# Native read URLs" },
				bash: { shell: "# Plugin shell" },
				native_only: { guide: "# Native guide" },
			},
			async (host, help) => {
				await host.sessionStart();
				expect(InternalUrlRouter.instance().getHandler("help")).toBe(native);

				const readTopics = (await help("help://read")).split("\n");
				expect(readTopics.slice(0, 2)).toEqual(["help://read/sources", "help://read/urls"]);
				expect(readTopics).toContain("help://read/json");
				expect(readTopics).toContain("help://read/failures");
				for (const url of readTopics) expect((await help(url)).trim()).not.toBe("");
				expect(await help("help://read/sources")).toBe("# Native read sources");
				expect(await help("help://read/json")).toContain("# Querying JSON with jq");

				const bashTopics = (await help("help://bash")).split("\n");
				expect(bashTopics[0]).toBe("help://bash/shell");
				expect(bashTopics).toContain("help://bash/output");
				expect(await help("help://native_only")).toBe("help://native_only/guide");

				await expect(help("help://read/no-such-topic")).rejects.toThrow(
					/^Unknown topic 'no-such-topic' for read\. Available: sources, urls, .*json/,
				);
				await expect(help("help://")).rejects.toThrow("help:// needs a tool and topic");
				expect(host.warnings).toEqual([]);
			},
		);
	});

	test("a tool that joins after the session started has its topics from the next prompt, listed once", async () => {
		const tools: Record<string, Record<string, string>> = { read: { sources: "# Native read sources" } };
		await inSession(tools, async (host, help) => {
			await host.sessionStart();
			tools.find = {};
			await host.beforeAgentStart([]);
			await host.beforeAgentStart([]);
			expect(await help("help://find")).toBe("help://find/coverage");
			const readTopics = (await help("help://read")).split("\n");
			expect(new Set(readTopics).size).toBe(readTopics.length);
		});
	});

	test("a subagent's session gets the topics on its own tools, beside its parent's", async () => {
		const tools = (): NativeTools => ({ read: { sources: "# Native read sources" } });
		await inSession(tools(), async (parent, parentHelp) => {
			await parent.sessionStart();
			const parentTopics = await parentHelp("help://read");
			await inSession(
				tools(),
				async (child, childHelp) => {
					expect(await childHelp("help://read")).toBe("help://read/sources");
					await child.sessionStart();
					expect(await childHelp("help://read")).toBe(parentTopics);
					expect(await childHelp("help://read/json")).toContain("# Querying JSON with jq");
				},
				{ id: "ToolTopicsChild", sessionId: "sess-child" },
			);
			expect(await parentHelp("help://read")).toBe(parentTopics);
		});
	});

	test("a topic name the tool already has keeps its body and is logged once", async () => {
		await inSession({ find: { coverage: "# Native coverage" } }, async (host, help) => {
			await host.sessionStart();
			await host.beforeAgentStart([]);
			expect(await help("help://find/coverage")).toBe("# Native coverage");
			expect(host.warnings.map((entry) => entry.message)).toEqual([
				"tool-topics: help://find/coverage already exists; TOPIC-find-coverage.md is not served",
			]);
		});
	});

	test("injects onError, resultPattern, and external hub plugin rules via help:// once per context", async () => {
		const ownTopics: ToolDocs[] = [
			{
				tool: "bash",
				surface: undefined,
				topics: [
					{
						name: "output",
						title: "Bash output",
						when: "when bash fails or truncates",
						body: "# Bash output guidance",
						hiddenFromIndex: true,
						inject: [
							{ id: "bash-err", tool: "bash", match: { onError: true } },
							{ id: "bash-trunc", tool: "bash", match: { resultPattern: "local://\\d+\\.log" } },
						],
					},
				],
			},
		];
		publishTopics(ownTopics);
		registerToolTopics("omp-sessions", [
			{
				tool: "session_query",
				topic: "sql",
				title: "Session SQL",
				when: "when SQL fails",
				body: "# Session SQL guidance",
				inject: [{ onError: true, resultPattern: "SQLITE" }],
			},
		]);

		expect(getToolTopicInjections().map((doc) => `${doc.tool}/${doc.topic}`)).toEqual(["session_query/sql"]);

		const host = createToolTopicsHost();
		installToolTopicInjection(host.pi, [
			{ id: "bash-err", tool: "bash", topic: "help://bash/output", match: { onError: true } },
			{ id: "bash-trunc", tool: "bash", topic: "help://bash/output", match: { resultPattern: "local://\\d+\\.log" } },
		]);

		expect(await host.toolResult({ toolName: "bash", isError: false, text: "ok" })).toBeUndefined();

		const bashRes = await host.toolResult({ toolName: "bash", isError: true, text: "failed; full log at local://123.log" });
		expect(bashRes?.additionalContext).toContain('topic="help://bash/output"');
		expect(bashRes?.additionalContext).toContain("# Bash output guidance");
		expect(bashRes?.additionalContext?.match(/<tool-topic-injection /g)?.length).toBe(1);

		expect(await host.toolResult({ toolName: "session_query", isError: false, text: "SQLITE ok" })).toBeUndefined();
		const sqlRes = await host.toolResult({ toolName: "session_query", isError: true, text: "SQLITE_ERROR: near syntax" });
		expect(sqlRes?.additionalContext).toContain('topic="help://session_query/sql"');
		expect(sqlRes?.additionalContext).toContain("# Session SQL guidance");
	});

	test("fires cross-tool inject[].tool rules and deduplicates via claimDeliveries", async () => {
		const ownTopics: ToolDocs[] = [
			{
				tool: "read",
				surface: undefined,
				topics: [
					{
						name: "ssh",
						title: "SSH reads",
						when: "before reading remote files",
						body: "# SSH guidance",
						hiddenFromIndex: false,
						inject: [
							{ id: "read-ssh", tool: "read", match: { param: "path", pattern: "^ssh://" } },
							{ id: "bash-ssh-cat", tool: "bash", match: { param: "command", pattern: "\\bssh\\b[^\\n;|&]*\\bcat\\b" } },
						],
					},
				],
			},
		];
		publishTopics(ownTopics);
		expect(getToolTopicInjections()).toEqual([]);

		const host = createToolTopicsHost();
		installToolTopicInjection(
			host.pi,
			ownTopics.flatMap((docs) =>
				docs.topics.flatMap((topic) =>
					topic.inject.map((rule) => ({ id: rule.id, tool: rule.tool, topic: `help://${docs.tool}/${topic.name}`, match: rule.match })),
				),
			),
		);

		const bashRes = await host.toolResult({
			toolName: "bash",
			input: { command: "ssh prod cat /etc/hosts" },
			text: "127.0.0.1 localhost",
		});
		expect(bashRes?.additionalContext).toContain('topic="help://read/ssh"');
		expect(bashRes?.additionalContext).toContain("# SSH guidance");

		expect(
			await host.toolResult({
				toolName: "bash",
				input: { command: "ssh prod cat /etc/resolv.conf" },
				text: "nameserver 1.1.1.1",
			}),
		).toBeUndefined();
		expect(
			await host.toolResult({
				toolName: "read",
				input: { path: "ssh://prod/etc/hosts" },
				text: "127.0.0.1 localhost",
			}),
		).toBeUndefined();
	});

	test("resolves native help:// topics with session context and guards missing session without throwing", async () => {
		publishTopics([]);

		const detached = createToolTopicsHost({ sessionId: "sess-missing", agentId: "Missing" });
		installToolTopicInjection(detached.pi, [{ id: "native-read", tool: "read", topic: "help://read/sources", match: { onError: true } }]);
		const missingRes = await detached.toolResult({ toolName: "read", isError: true, text: "failed" });
		expect(missingRes).toBeUndefined();
		expect(detached.warnings.some((entry) => entry.message === "tool-topic-injection: topic unavailable")).toBe(true);
		expect(JSON.stringify(detached.warnings)).toContain("requires a tool session");

		await withRegisteredSession(
			{ id: "ToolTopicsHubLive", sessionId: "sess-live", tools: { read: { sources: "# Native read sources content" } } },
			async () => {
				const attached = createToolTopicsHost({ sessionId: "sess-live", agentId: "ToolTopicsHubLive" });
				installToolTopicInjection(attached.pi, [
					{ id: "native-read", tool: "read", topic: "help://read/sources", match: { onError: true } },
				]);
				const liveRes = await attached.toolResult({ toolName: "read", isError: true, text: "failed" });
				expect(liveRes?.additionalContext).toContain('topic="help://read/sources"');
				expect(liveRes?.additionalContext).toContain("# Native read sources content");
				expect(attached.warnings).toEqual([]);
			},
		);
	});

	test("synced internal-url supports dynamic session tool topic upsert, source registration, and clearing", async () => {
		await inSession({ read: { sources: "# Native read sources" } }, async (_host, help) => {
			const session = AgentRegistry.global().get(SESSION.id)?.session;
			if (!session || !isLocalAgentSession(session)) throw new Error("the test session is not registered");

			expect(
				upsertSessionToolTopic(session, "dynamic-owner", {
					tool: "read",
					topic: "live",
					title: "Live",
					when: "when reading",
					body: "# Live body v1",
				}),
			).toEqual({ kind: "written" });
			expect(await help("help://read/live")).toBe("# Live body v1");

			let dynamicBody = "# Dynamic source v1";
			expect(
				setSessionToolTopicSource(session, "dynamic-owner", {
					tool: "read",
					topics: () => ({ stream: () => dynamicBody }),
				}),
			).toEqual({ kind: "registered" });
			expect(await help("help://read/stream")).toBe("# Dynamic source v1");

			dynamicBody = "# Dynamic source v2";
			expect(await help("help://read/stream")).toBe("# Dynamic source v2");

			clearSessionToolTopics(session, "dynamic-owner", "read");
			expect(await help("help://read")).toBe("help://read/sources");
		});
	});
});
