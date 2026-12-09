import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext, ToolResultEventResult } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { clearToolTopics } from "../agent/extensions/_shared/omomp-shared/internal-url.ts";
import toolTopics from "../agent/extensions/tool-topics/index.ts";

afterEach(() => {
	clearToolTopics();
	InternalUrlRouter.resetForTests();
});

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface DeliveredEntry {
	readonly type: "message";
	readonly id: string;
	readonly parentId: string | null;
	readonly message: { readonly role: "developer"; readonly content: readonly { readonly type: "text"; readonly text: string }[] };
}

const SSH_TOPIC = "help://read/ssh";

function session(): (toolName: string, input: Record<string, unknown>) => Promise<readonly string[]> {
	const handlers = new Map<string, Handler[]>();
	const entries: DeliveredEntry[] = [];
	// SAFETY: tool-topics calls only on, logger and getAllTools while loading and on tool_result
	const pi = {
		on(name: string, fn: Handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), fn]);
		},
		logger: { warn() {}, info() {}, debug() {}, error() {} },
		getAllTools: () => [],
	} as unknown as ExtensionAPI;
	toolTopics(pi);
	// SAFETY: tool_result injection reads ctx.agent and walks ctx.sessionManager from its leaf
	const ctx = {
		cwd: "/work",
		agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		sessionManager: {
			getLeafId: () => entries.at(-1)?.id ?? null,
			getEntry: (id: string) => entries.find((entry) => entry.id === id),
		},
	} as unknown as ExtensionContext;
	let call = 0;
	return async (toolName, input) => {
		call += 1;
		let delivered: string | undefined;
		for (const handler of handlers.get("tool_result") ?? []) {
			const result = (await handler(
				{ type: "tool_result", toolCallId: `call-${call}`, toolName, input, content: [{ type: "text", text: "ok" }], isError: false },
				ctx,
			)) as ToolResultEventResult | undefined;
			delivered ??= result?.additionalContext;
		}
		for (const handler of handlers.get("turn_start") ?? []) await handler({ type: "turn_start" }, ctx);
		if (delivered === undefined) return [];
		entries.push({
			type: "message",
			id: `entry-${entries.length}`,
			parentId: entries.at(-1)?.id ?? null,
			message: { role: "developer", content: [{ type: "text", text: delivered }] },
		});
		return [...delivered.matchAll(/<tool-topic-injection [^>]*topic="([^"]+)">/g)].flatMap((match) => match[1] ?? []);
	};
}

const REMOTE_WRITES: readonly (readonly [string, Record<string, unknown>])[] = [
	[
		"bash",
		{
			command:
				'printf "%s" "{\\"workflow_run\\":{}}" | ssh -o ConnectTimeout=15 soroic-ci "docker exec -i pepgent-runner-runner-1 sh -c \\"cat > /tmp/release-event-73.json\\" && docker exec pepgent-runner-runner-1 ls /tmp"',
		},
	],
	["bash", { command: "ssh target 'cat >> /tmp/events.log' < event.json" }],
	["bash", { command: "ssh target \"cat <<'EOF' > /tmp/notes.txt\nfirst line\nEOF\"" }],
	["eval", { language: "js", code: 'await sh`ssh target "cat > /tmp/out.json" < local.json`;' }],
	["eval", { language: "py", code: "sh(\"ssh target 'cat >> /tmp/log.txt' < entry.txt\")" }],
	["eval", { language: "js", code: "await sh`ssh target 'cat <<EOF > /tmp/x.txt\nbody\nEOF'`;" }],
];

describe("tool-topics help://read/ssh injection for ssh with cat", () => {
	test("writing a remote file through ssh with cat >, cat >> or cat << does not inject help://read/ssh", async () => {
		const run = session();
		for (const [tool, input] of REMOTE_WRITES) {
			expect(await run(tool, input)).not.toContain(SSH_TOPIC);
		}
	});

	test("the first remote cat read after remote writes still receives help://read/ssh", async () => {
		const bashRead = session();
		for (const [tool, input] of REMOTE_WRITES) await bashRead(tool, input);
		expect(await bashRead("bash", { command: "ssh target cat /etc/hosts" })).toContain(SSH_TOPIC);

		const evalRead = session();
		for (const [tool, input] of REMOTE_WRITES) await evalRead(tool, input);
		expect(await evalRead("eval", { language: "js", code: "await sh`ssh target cat /etc/hostname`;" })).toContain(SSH_TOPIC);

		const urlRead = session();
		for (const [tool, input] of REMOTE_WRITES) await urlRead(tool, input);
		expect(await urlRead("read", { path: "ssh://target/etc/hosts" })).toContain(SSH_TOPIC);
	});

	test("remote cat reads through bash or eval and ssh:// reads inject help://read/ssh once per session", async () => {
		for (const [tool, input] of [
			["bash", { command: "ssh target cat /etc/hosts" }],
			["bash", { command: 'ssh target "cat /var/log/app.log" > app.log' }],
			["bash", { command: "ssh target 'cat < /etc/hostname'" }],
			["eval", { language: "py", code: "sh(\"ssh target 'cat /etc/os-release'\")" }],
			["read", { path: "ssh://target/etc/hosts" }],
		] as const) {
			const run = session();
			expect(await run(tool, input)).toContain(SSH_TOPIC);
			expect(await run(tool, input)).not.toContain(SSH_TOPIC);
		}
	});
});
