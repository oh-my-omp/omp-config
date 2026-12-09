import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { canBindAfterStartup } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/startup-deferral";

const EXTENSIONS = join(import.meta.dir, "..", "agent", "extensions");

describe("omomp-lang startup binding", () => {
	test("OMP's startup deferral keeps omomp-lang eager, so OMOMP_LANG exists before plugins draw", async () => {
		const result = await loadExtensions([join(EXTENSIONS, "omomp-lang", "index.ts")], EXTENSIONS);
		expect(result.errors).toEqual([]);
		const [extension] = result.extensions;
		if (extension === undefined) throw new Error("omomp-lang did not bind");
		expect(canBindAfterStartup(extension)).toBe(false);
	}, 30_000);
});
