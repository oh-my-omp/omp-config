import { existsSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { errorText } from "../_shared/errors.ts";
import type { ApplyOptions, ApplyReport } from "./report.ts";

const LAUNCHERS = ["omp-light", "omp-light.ts", "omp-light.exe", "omp-light.cmd"] as const;

export function removeLauncher(opts: ApplyOptions, report: ApplyReport): void {
	const found = Bun.which("omp");
	if (!found) return;
	const binDir = dirname(resolve(found));
	for (const name of LAUNCHERS) {
		const path = join(binDir, name);
		if (!existsSync(path)) continue;
		if (!opts.check) {
			try {
				unlinkSync(path);
			} catch (error) {
				report.errors.push(`${path}: ${errorText(error)}`);
				continue;
			}
		}
		report.deleted.push(path);
	}
}
