export interface Alert {
	readonly pid: number;
	readonly parentPid: number;
	readonly bytes: number;
	readonly command: string;
}

export interface ScanRequest {
	readonly kind: "scan";
	readonly id: number;
	readonly thresholdBytes: number | null;
}

export type WorkerReply =
	| { readonly kind: "ready" }
	| { readonly kind: "failed"; readonly reason: string }
	| { readonly kind: "scanned"; readonly id: number; readonly alerts: readonly Alert[] }
	| { readonly kind: "unavailable"; readonly id: number; readonly reason: string }
	| { readonly kind: "error"; readonly id: number; readonly reason: string };
