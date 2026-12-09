import { describe, expect, test } from "bun:test";
import { InternalUrlRouter, type ResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { getToolTopicInjections, registerToolTopics } from "../agent/extensions/_shared/omomp-shared/internal-url.ts";
import type { ToolDocs } from "../agent/extensions/tool-topics/catalog.ts";
import { installToolTopicInjection } from "../agent/extensions/tool-topics/injection.ts";
import { publishTopics } from "../agent/extensions/tool-topics/registry.ts";
import { createToolTopicsHost, isolateToolTopicsState, toolSession, withRegisteredSession } from "./tool-topics-host.ts";

const noWarn = (): void => {};

isolateToolTopicsState();

describe("tool-topics unified help:// integration and auto-injection", () => {
	test("wraps native help:// without registering tool://, merging hub topics and native docTopics", async () => {
		const ownTopics: ToolDocs[] = [
			{
				tool: "read",
				surface: undefined,
				topics: [
					{
						name: "failures",
						title: "Read failures",
						when: "after a read fails",
						body: "# Read failures body",
						hiddenFromIndex: true,
						inject: [{ id: "read-err", tool: "read", match: { onError: true } }],
					},
				],
			},
		];
		const nativeReference = InternalUrlRouter.instance().getHandler("help")?.promptReference?.();
		expect(nativeReference).toBeString();
		publishTopics(ownTopics, () => ["read", "ask", "native_only"], noWarn);
		registerToolTopics("omp-ask-ng", [
			{
				tool: "ask",
				topic: "routing",
				title: "Ask routing",
				when: "when asking questions",
				body: "# Ask routing body",
				inject: [{ onError: true }],
			},
		]);

		const router = InternalUrlRouter.instance();
		expect(router.getHandler("tool")).toBeUndefined();
		expect(router.getHandler("help")?.promptReference?.()).toBe(nativeReference);

		const resolveCtx: ResolveContext = {
			session: toolSession({
				read: { urls: "# Native read URLs", sources: "# Native read sources" },
				native_only: { guide: "# Native guide" },
			}),
		};

		const index = await router.resolve("help://", resolveCtx);
		expect(index.content).toContain("## read");
		expect(index.content).toContain("help://read/urls");
		expect(index.content).toContain("## ask");
		expect(index.content).toContain("help://ask/routing");
		expect(index.content).toContain("## native_only");
		expect(index.content).toContain("help://native_only/guide");

		const readList = await router.resolve("help://read", resolveCtx);
		expect(readList.content).toContain("help://read/failures");
		expect(readList.content).toContain("help://read/urls");

		const nativeOnlyList = await router.resolve("help://native_only", resolveCtx);
		expect(nativeOnlyList.content).toContain("help://native_only/guide");

		expect((await router.resolve("help://read/failures", resolveCtx)).content).toBe("# Read failures body");
		expect((await router.resolve("help://read/urls", resolveCtx)).content).toBe("# Native read URLs");
		expect((await router.resolve("help://ask/routing", resolveCtx)).content).toBe("# Ask routing body");
		expect((await router.resolve("help://native_only/guide", resolveCtx)).content).toBe("# Native guide");

		await expect(router.resolve("help://read/no-such-topic", resolveCtx)).rejects.toThrow(
			"Unknown topic 'no-such-topic' for read. Available: failures, sources, urls. Read help://read for the topic index.",
		);
		await expect(router.resolve("help://ask/no-such-topic", resolveCtx)).rejects.toThrow(
			"Unknown topic 'no-such-topic' for ask. Available: routing. Read help://ask for the topic index.",
		);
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
		publishTopics(ownTopics, () => [], noWarn);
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
		publishTopics(ownTopics, () => ["read", "bash"], noWarn);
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
		publishTopics([], () => ["read"], noWarn);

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
});
