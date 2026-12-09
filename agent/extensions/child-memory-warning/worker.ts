import { errorText } from "../_shared/errors.ts";
import { DarwinProcesses } from "./native.ts";
import type { Alert, ScanRequest, WorkerReply } from "./protocol.ts";
import { ProcessTracker } from "./tracker.ts";

declare const self: Worker;

function reply(message: WorkerReply): void {
	self.postMessage(message);
}

function scanRequest(data: unknown): ScanRequest | null {
	if (typeof data !== "object" || data === null || !("kind" in data) || !("id" in data) || !("thresholdBytes" in data)) return null;
	const { kind, id, thresholdBytes } = data;
	if (kind !== "scan" || typeof id !== "number") return null;
	if (thresholdBytes !== null && typeof thresholdBytes !== "number") return null;
	return { kind, id, thresholdBytes };
}

function scan(source: DarwinProcesses, tracker: ProcessTracker, request: ScanRequest): WorkerReply {
	const result = source.snapshot();
	if (result.kind === "unavailable") return { kind: "unavailable", id: request.id, reason: result.reason };
	// Observe even while alerts are paused: ownership tracking must not skip a scan.
	const owned = tracker.observe(result.snapshot);
	const alerts: Alert[] = [];
	if (request.thresholdBytes !== null) {
		for (const tracked of owned) {
			if (tracked.alerted) continue;
			const { pid, startedAt } = tracked.identity;
			const bytes = source.footprint(pid);
			if (bytes === null || bytes <= request.thresholdBytes) continue;
			const command = source.command(pid);
			// Never alert on a PID that exited or was reused while its memory and argv were read.
			const current = source.process(pid);
			if (current === null || current.startedAt !== startedAt) continue;
			tracked.alerted = true;
			alerts.push({ pid, parentPid: current.parentPid, bytes, command });
		}
	}
	return { kind: "scanned", id: request.id, alerts };
}

function boot(): void {
	let source: DarwinProcesses;
	let tracker: ProcessTracker;
	try {
		source = new DarwinProcesses();
		const root = source.process(process.pid);
		if (root === null) {
			source.close();
			reply({ kind: "failed", reason: "cannot read omp process identity" });
			return;
		}
		tracker = new ProcessTracker(root);
	} catch (error) {
		reply({ kind: "failed", reason: errorText(error) });
		return;
	}
	self.onmessage = (event: MessageEvent) => {
		const request = scanRequest(event.data);
		if (request === null) return;
		try {
			reply(scan(source, tracker, request));
		} catch (error) {
			reply({ kind: "error", id: request.id, reason: errorText(error) });
		}
	};
	reply({ kind: "ready" });
}

boot();
