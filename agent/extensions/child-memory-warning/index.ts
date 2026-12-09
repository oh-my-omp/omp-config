import { type ExtensionAPI, type ExtensionContext, z, type zod } from "@oh-my-pi/pi-coding-agent";
import { errorText } from "../_shared/errors.ts";
import { tr } from "../_shared/i18n.ts";
import { defineSettings, readSettings, settingsSignature } from "../_shared/plugin-settings.ts";
import { reportNotice } from "../_shared/report.ts";
import type { Alert, ScanRequest, WorkerReply } from "./protocol.ts";

const POLL_MS = 2_000;
const GIB = 1024 ** 3;

const configSchema = z
	.object({
		thresholdGiB: z.number().refine((value) => Number.isFinite(value) && value > 0, "a positive number"),
	})
	.strict();
const settingsSection = defineSettings(import.meta.dir, configSchema);

const alertSchema: zod.ZodLikeSchema<Alert> = z.object({ pid: z.number(), parentPid: z.number(), bytes: z.number(), command: z.string() });
const replySchema: zod.ZodLikeSchema<WorkerReply> = z.union([
	z.object({ kind: z.literal("ready") }),
	z.object({ kind: z.literal("failed"), reason: z.string() }),
	z.object({ kind: z.literal("scanned"), id: z.number(), alerts: z.array(alertSchema) }),
	z.object({ kind: z.literal("unavailable"), id: z.number(), reason: z.string() }),
	z.object({ kind: z.literal("error"), id: z.number(), reason: z.string() }),
]);

interface Threshold {
	readonly gib: number;
	readonly bytes: number;
}

type ThresholdLoad = { readonly kind: "found"; readonly threshold: Threshold } | { readonly kind: "invalid"; readonly problem: string };

interface ThresholdRead {
	readonly cwd: string;
	readonly signature: string;
	readonly load: ThresholdLoad;
}

type ScanReply = Extract<WorkerReply, { readonly id: number }>;

interface PendingScan {
	readonly id: number;
	readonly resolve: (reply: ScanReply) => void;
}

interface Monitor {
	readonly pi: ExtensionAPI;
	ctx: ExtensionContext;
	readonly worker: Worker;
	threshold: ThresholdRead | undefined;
	pending: PendingScan | undefined;
	scans: number;
	problem: string | null;
	configProblem: string | null;
	inFlight: boolean;
}

type Lifetime =
	| { kind: "not-started" }
	| { kind: "starting"; pi: ExtensionAPI; ctx: ExtensionContext }
	| { kind: "active"; monitor: Monitor; timer: Timer }
	| { kind: "stopped" };

let lifetime: Lifetime = { kind: "not-started" };

function warn(pi: ExtensionAPI, message: string, error: unknown): void {
	reportNotice(pi, "warning", { line: `child-memory-warning: ${message}`, context: { error: errorText(error) } }, { kind: "none" });
}

function isCurrent(monitor: Monitor): boolean {
	return lifetime.kind === "active" && lifetime.monitor === monitor;
}

function parseReply(data: unknown): WorkerReply | null {
	const parsed = replySchema.safeParse(data);
	return parsed.success ? parsed.data : null;
}

async function loadThreshold(cwd: string): Promise<ThresholdLoad> {
	const loaded = await readSettings(settingsSection, { kind: "project", cwd });
	switch (loaded.kind) {
		case "ok": {
			const gib = loaded.value.thresholdGiB;
			return { kind: "found", threshold: { gib, bytes: Math.round(gib * GIB) } };
		}
		case "invalid":
			return {
				kind: "invalid",
				problem: tr(
					`Invalid ${settingsSection.id} settings (${loaded.reason}); alerts paused`,
					`${settingsSection.id} 设置无效（${loaded.reason}），告警暂停`,
				),
			};
		default: {
			const unreachable: never = loaded;
			return unreachable;
		}
	}
}

async function currentThreshold(monitor: Monitor): Promise<ThresholdLoad> {
	const cwd = monitor.ctx.cwd;
	const signature = await settingsSignature({ kind: "project", cwd });
	const known = monitor.threshold;
	if (known !== undefined && known.cwd === cwd && known.signature === signature) return known.load;
	const load = await loadThreshold(cwd);
	monitor.threshold = { cwd, signature, load };
	return load;
}

function reportConfigProblem(monitor: Monitor, problem: string | null): void {
	if (problem === monitor.configProblem) return;
	monitor.configProblem = problem;
	if (problem === null) return;
	const text = tr(`child-memory-warning: ${problem}`, `child-memory-warning：${problem}`);
	monitor.pi.logger.warn(text);
	try {
		monitor.ctx.ui.notify(text, "warning");
	} catch (error) {
		warn(monitor.pi, "UI config warning failed", error);
	}
}

function deliver(monitor: Monitor, alert: Alert, threshold: Threshold): void {
	const { pi, ctx } = monitor;
	const orphan = alert.parentPid === 1;
	const gib = (alert.bytes / GIB).toFixed(2);
	const agentText =
		`子进程内存超限：PID ${alert.pid}，PPID ${alert.parentPid}，孤儿：${orphan ? "是" : "否"}；` +
		`phys_footprint ${gib} GiB（${alert.bytes} bytes），阈值 > ${threshold.gib} GiB。\n命令：${alert.command}\n仅告警，未结束该进程。`;
	const uiText = tr(
		`Child process memory limit exceeded: PID ${alert.pid}, PPID ${alert.parentPid}, orphan: ${orphan ? "yes" : "no"}; ` +
			`phys_footprint ${gib} GiB (${alert.bytes} bytes), threshold > ${threshold.gib} GiB.\nCommand: ${alert.command}\nWarning only; process was not terminated.`,
		agentText,
	);
	try {
		ctx.ui.notify(uiText, "warning");
	} catch (error) {
		warn(pi, "UI warning failed", error);
	}
	try {
		pi.sendUserMessage(agentText, ctx.isIdle() ? { attribution: "agent" } : { deliverAs: "aside", attribution: "agent" });
	} catch (error) {
		warn(pi, "main-agent warning failed", error);
	}
}

function scan(monitor: Monitor, thresholdBytes: number | null): Promise<ScanReply> {
	monitor.scans += 1;
	const request: ScanRequest = { kind: "scan", id: monitor.scans, thresholdBytes };
	const { promise, resolve } = Promise.withResolvers<ScanReply>();
	monitor.pending = { id: request.id, resolve };
	monitor.worker.postMessage(request);
	return promise;
}

function receive(monitor: Monitor, data: unknown): void {
	const pending = monitor.pending;
	if (pending === undefined) return;
	const reply = parseReply(data);
	if (reply === null) {
		monitor.pending = undefined;
		pending.resolve({ kind: "error", id: pending.id, reason: "malformed worker reply" });
		return;
	}
	switch (reply.kind) {
		case "ready":
		case "failed":
			return;
		case "scanned":
		case "unavailable":
		case "error":
			if (reply.id !== pending.id) return;
			monitor.pending = undefined;
			pending.resolve(reply);
			return;
		default: {
			const unreachable: never = reply;
			void unreachable;
		}
	}
}

async function sample(monitor: Monitor): Promise<void> {
	try {
		const config = await currentThreshold(monitor);
		if (!isCurrent(monitor)) return;
		reportConfigProblem(monitor, config.kind === "invalid" ? config.problem : null);
		const reply = await scan(monitor, config.kind === "found" ? config.threshold.bytes : null);
		if (!isCurrent(monitor)) return;
		switch (reply.kind) {
			case "unavailable":
				if (monitor.problem !== reply.reason) monitor.pi.logger.warn(`child-memory-warning: ${reply.reason}`);
				monitor.problem = reply.reason;
				return;
			case "error":
				if (monitor.problem !== reply.reason) warn(monitor.pi, "sampling failed", reply.reason);
				monitor.problem = reply.reason;
				return;
			case "scanned":
				if (config.kind === "found") for (const alert of reply.alerts) deliver(monitor, alert, config.threshold);
				monitor.problem = null;
				return;
			default: {
				const unreachable: never = reply;
				void unreachable;
			}
		}
	} catch (error) {
		const problem = errorText(error);
		if (monitor.problem !== problem) warn(monitor.pi, "sampling failed", error);
		monitor.problem = problem;
	} finally {
		monitor.inFlight = false;
	}
}

function stop(monitor: Monitor, timer: Timer): void {
	lifetime = { kind: "stopped" };
	const pending = monitor.pending;
	monitor.pending = undefined;
	try {
		monitor.ctx.clearTimer(timer);
	} finally {
		monitor.worker.terminate();
		pending?.resolve({ kind: "error", id: pending.id, reason: "monitor stopped" });
	}
}

function fail(monitor: Monitor, reason: string): void {
	if (lifetime.kind !== "active" || lifetime.monitor !== monitor) return;
	warn(monitor.pi, "sampling worker failed", reason);
	stop(monitor, lifetime.timer);
}

function firstReply(worker: Worker): Promise<WorkerReply> {
	const { promise, resolve } = Promise.withResolvers<WorkerReply>();
	worker.addEventListener("message", (event) => resolve(parseReply(event.data) ?? { kind: "failed", reason: "malformed worker reply" }), {
		once: true,
	});
	worker.addEventListener("error", (event) => resolve({ kind: "failed", reason: event.message }), { once: true });
	return promise;
}

async function start(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	if (ctx.agent.kind !== "main" || lifetime.kind !== "not-started") return;
	if (process.platform !== "darwin") {
		lifetime = { kind: "stopped" };
		pi.logger.info("child-memory-warning: disabled (darwin only)");
		return;
	}
	const starting: Lifetime = { kind: "starting", pi, ctx };
	lifetime = starting;
	let worker: Worker | undefined;
	try {
		// Never start the worker before the platform check: it binds a Darwin-only library.
		worker = new Worker(new URL("./worker.ts", import.meta.url).href);
		worker.unref();
		const boot = await firstReply(worker);
		if (lifetime !== starting || boot.kind !== "ready") {
			if (lifetime === starting) {
				const reason = boot.kind === "failed" ? boot.reason : `unexpected worker reply ${boot.kind}`;
				pi.logger.warn(`child-memory-warning: ${reason}; monitoring not started`);
			}
			worker.terminate();
			return;
		}
		const monitor: Monitor = {
			pi,
			ctx: starting.ctx,
			worker,
			threshold: undefined,
			pending: undefined,
			scans: 0,
			problem: null,
			configProblem: null,
			inFlight: true,
		};
		worker.addEventListener("message", (event) => receive(monitor, event.data));
		worker.addEventListener("error", (event) => fail(monitor, event.message));
		const timer = ctx.setInterval(() => {
			// A running scan owns the worker's FFI buffers: never start a second one beside it.
			if (!isCurrent(monitor) || monitor.inFlight) return;
			monitor.inFlight = true;
			void sample(monitor);
		}, POLL_MS);
		lifetime = { kind: "active", monitor, timer };
		await sample(monitor);
	} catch (error) {
		if (lifetime === starting) worker?.terminate();
		warn(pi, "monitor initialization failed", error);
	} finally {
		if (lifetime === starting) lifetime = { kind: "stopped" };
	}
}

export default function childMemoryWarning(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		try {
			await start(pi, ctx);
		} catch (error) {
			warn(pi, "session_start failed", error);
		}
	});
	pi.on("session_switch", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		if (lifetime.kind === "active" && lifetime.monitor.pi === pi) lifetime.monitor.ctx = ctx;
		else if (lifetime.kind === "starting" && lifetime.pi === pi) lifetime.ctx = ctx;
	});
	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		try {
			if (lifetime.kind === "starting" && lifetime.pi === pi) lifetime = { kind: "stopped" };
			else if (lifetime.kind === "active" && lifetime.monitor.pi === pi) stop(lifetime.monitor, lifetime.timer);
		} catch (error) {
			warn(pi, "shutdown failed", error);
		}
	});
}
