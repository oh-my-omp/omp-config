import { describe, expect, test } from "bun:test";
import { isolateToolTopicsState, loadToolTopics } from "./tool-topics-host.ts";

isolateToolTopicsState();

const SSH_TOPIC = "help://read/ssh";

function session(): (toolName: string, input: Record<string, unknown>) => Promise<readonly string[]> {
	const host = loadToolTopics();
	return (toolName, input) => host.runTurn({ toolName, input, text: "ok" });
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
		] satisfies typeof REMOTE_WRITES) {
			const run = session();
			expect(await run(tool, input)).toContain(SSH_TOPIC);
			expect(await run(tool, input)).not.toContain(SSH_TOPIC);
		}
	});
});
