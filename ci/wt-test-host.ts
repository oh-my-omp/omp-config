import type { ExecResult } from "@oh-my-pi/pi-coding-agent";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionSessionModes, SessionModeState } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { AgentSessionHandle, AgentSessionManagerHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { AsyncJobSnapshot } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";

type RunningJob = { readonly id: string; readonly label: string };
type SessionMembers = {
	readonly sessionManager?: Partial<AgentSessionManagerHandle>;
	readonly settings?: Settings;
	readonly dispose?: AgentSessionHandle["dispose"];
};

const hermeticGit = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

export function git(cwd: string, ...args: string[]): string {
	const run = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: hermeticGit });
	if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
	return run.stdout.toString();
}

export async function execIn(command: string, args: string[], cwd: string | undefined): Promise<ExecResult> {
	const run = Bun.spawn([command, ...args], { cwd, env: hermeticGit, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
	return { stdout, stderr, code, killed: false };
}

export function jobSnapshot(running: readonly RunningJob[]): AsyncJobSnapshot {
	return {
		running: running.map((job) => ({ id: job.id, label: job.label, type: "bash", status: "running", startTime: 0 })),
		recent: [],
		delivery: { queued: 0, delivering: false, pendingJobIds: [] },
	};
}

export function sessionModesOf(vibe: () => boolean): ExtensionSessionModes {
	const state = (): SessionModeState => ({
		plan: { status: "inactive" },
		vibe: { status: vibe() ? "active" : "inactive" },
		goal: { status: "inactive" },
		loop: { status: "inactive" },
	});
	return {
		getState: state,
		set: async () => ({ ok: false, code: "disabled", message: "session modes are read-only in this test", state: state() }),
	};
}

export function sessionHandle(members: SessionMembers): AgentSessionHandle {
	// SAFETY: the code under test reads only these members of a registered session; the rest of the handle is never touched.
	return members as unknown as AgentSessionHandle;
}
