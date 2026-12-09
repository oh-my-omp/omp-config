import { expect, test } from "bun:test";
import { dirname, join, resolve } from "node:path";

const EXTENSION = join(import.meta.dir, "..", "agent", "extensions", "child-memory-warning");
const NATIVE = join(EXTENSION, "native.ts");
const transpiler = new Bun.Transpiler({ loader: "ts" });

async function valueImportGraph(entry: string): Promise<{ readonly files: readonly string[]; readonly packages: readonly string[] }> {
	const files: string[] = [];
	const packages = new Set<string>();
	const queue = [entry];
	for (const file of queue) {
		if (files.includes(file)) continue;
		files.push(file);
		for (const { path } of transpiler.scanImports(await Bun.file(file).text())) {
			if (path.startsWith(".")) queue.push(resolve(dirname(file), path));
			else packages.add(path);
		}
	}
	return { files, packages: [...packages] };
}

test("the main-thread module graph of child-memory-warning never value-imports the native process source or bun:ffi", async () => {
	const main = await valueImportGraph(join(EXTENSION, "index.ts"));
	expect(main.files).toContain(join(EXTENSION, "..", "_shared", "plugin-settings.ts"));
	expect(main.files).not.toContain(NATIVE);
	expect(main.packages).not.toContain("bun:ffi");

	const worker = await valueImportGraph(join(EXTENSION, "worker.ts"));
	expect(worker.files).toContain(NATIVE);
	expect(worker.packages).toContain("bun:ffi");
});
