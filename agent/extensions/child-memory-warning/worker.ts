import { errorText } from "../_shared/errors.ts";
import { DarwinProcesses } from "./native.ts";
import type { ScanRequest, WorkerReply } from "./protocol.ts";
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
			reply(tracker.scan(source, request));
		} catch (error) {
			reply({ kind: "error", id: request.id, reason: errorText(error) });
		}
	};
	reply({ kind: "ready" });
}

boot();
