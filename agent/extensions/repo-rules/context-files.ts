import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/capability";
import { type ContextFile, contextFileCapability } from "@oh-my-pi/pi-coding-agent/capability/context-file";
import { findRepoRoot } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { expandAtImports } from "@oh-my-pi/pi-coding-agent/discovery/at-imports";

const STANDALONE_NAMES = ["AGENTS.md", "CLAUDE.md"] as const;
type StandaloneName = (typeof STANDALONE_NAMES)[number];

export type Audience = "main" | "sub";

export interface ContextFileScope {
	readonly cwd: string;
	readonly home: string;
	readonly repoRoot: string | null;
	readonly claimed: ReadonlySet<number>;
}

export interface DeliveredContextFile {
	readonly displayPath: string;
	readonly content: string;
}

interface Candidate {
	readonly file: string;
	readonly depth: number;
	readonly slot: number;
}

type Stamp = { readonly kind: "file"; readonly signature: string } | { readonly kind: "none" };

interface ImportStamp {
	readonly file: string;
	readonly stamp: Stamp;
}

export interface ContextFileSnapshot {
	readonly scope: ContextFileScope;
	readonly audience: Audience;
	readonly candidates: readonly Candidate[];
	readonly stamps: readonly Stamp[];
	readonly imports: readonly ImportStamp[];
	readonly files: readonly DeliveredContextFile[];
}

export async function contextFileScope(cwd: string): Promise<ContextFileScope> {
	const [repoRoot, native] = await Promise.all([findRepoRoot(cwd), loadCapability<ContextFile>(contextFileCapability.id, { cwd })]);
	const claimed = new Set<number>();
	for (const file of native.items) {
		if (file.level === "project" && file.additive !== true) claimed.add(Math.max(0, file.depth ?? 0));
	}
	return { cwd: path.resolve(cwd), home: path.resolve(os.homedir()), repoRoot: repoRoot === null ? null : path.resolve(repoRoot), claimed };
}

async function stampOf(file: string): Promise<Stamp> {
	try {
		const stats = await fs.promises.stat(file);
		return stats.isFile()
			? { kind: "file", signature: `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}` }
			: { kind: "none" };
	} catch {
		return { kind: "none" };
	}
}

function sameStamp(left: Stamp, right: Stamp | undefined): boolean {
	return left.kind === "file" ? right?.kind === "file" && right.signature === left.signature : right?.kind === "none";
}

async function importsUnchanged(imports: readonly ImportStamp[]): Promise<boolean> {
	const stamps = await Promise.all(imports.map((entry) => stampOf(entry.file)));
	return stamps.every((stamp, i) => sameStamp(stamp, imports[i]?.stamp));
}

function importReader(imports: Map<string, Stamp>): (file: string) => Promise<string | null> {
	return async (file) => {
		const stamp = await stampOf(file);
		if (!imports.has(file)) imports.set(file, stamp);
		if (stamp.kind === "none") return null;
		try {
			return await fs.promises.readFile(file, "utf8");
		} catch {
			return null;
		}
	};
}

async function readNonEmpty(file: string): Promise<string | null> {
	try {
		// A FIFO or socket would block a read.
		if (!(await fs.promises.stat(file)).isFile()) return null;
		const content = await fs.promises.readFile(file, "utf8");
		return content === "" ? null : content;
	} catch {
		return null;
	}
}

// @upstream adapted @oh-my-pi/pi-coding-agent@19.4.0 src/discovery/helpers.ts#loadStandaloneContextFiles
// Visits one directory per level through a callback, so the caller claims depth slots across file names; the host reads every file and returns a list. samePath and isWithin skip path.resolve because every path here is already absolute.
function samePath(left: string, right: string): boolean {
	return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isWithin(parent: string, child: string): boolean {
	const relative = process.platform === "win32" ? path.relative(parent.toLowerCase(), child.toLowerCase()) : path.relative(parent, child);
	return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function walk(scope: ContextFileScope, name: StandaloneName, visit: (file: string, depth: number) => void): void {
	const { cwd, home, repoRoot } = scope;
	const cwdIsUnderHome = isWithin(home, cwd);
	const repoIsHome = repoRoot !== null && samePath(repoRoot, home);
	const repoIsUnderHome = repoRoot !== null && isWithin(home, repoRoot) && !repoIsHome;
	const scanToHome = repoRoot !== null && cwdIsUnderHome && repoIsUnderHome;
	const boundary = scanToHome ? home : (repoRoot ?? (cwdIsUnderHome ? home : path.parse(cwd).root));
	const includeBoundary = repoRoot === null ? cwdIsUnderHome : !samePath(boundary, home) || repoIsHome;
	const cwdDepth = cwd.split(path.sep).length;
	let current = cwd;
	for (;;) {
		const atBoundary = samePath(current, boundary);
		const atHome = scanToHome && samePath(current, home);
		if (!(atHome || (atBoundary && !includeBoundary)) && !path.basename(current).startsWith(".")) {
			visit(path.join(current, name), cwdDepth - current.split(path.sep).length);
		}
		if (atBoundary) break;
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
}
// @upstream-end

function displayPath(scope: ContextFileScope, file: string): string {
	const posix = (relative: string): string => relative.split(path.sep).join("/");
	if (scope.repoRoot !== null && isWithin(scope.repoRoot, file)) return posix(path.relative(scope.repoRoot, file));
	if (isWithin(scope.home, file)) return `~/${posix(path.relative(scope.home, file))}`;
	return file;
}

function candidatesFor(scope: ContextFileScope, audience: Audience): Candidate[] {
	const candidates: Candidate[] = [];
	for (const name of STANDALONE_NAMES.filter((name) => audience === "main" || name !== "AGENTS.md")) {
		walk(scope, name, (file, depth) => {
			const slot = Math.max(0, depth);
			if (!scope.claimed.has(slot)) candidates.push({ file, depth, slot });
		});
	}
	return candidates;
}

export async function loadContextFiles(
	scope: ContextFileScope,
	audience: Audience,
	previous: ContextFileSnapshot | undefined,
): Promise<ContextFileSnapshot> {
	const reuse = previous !== undefined && previous.scope === scope && previous.audience === audience;
	const candidates = reuse ? previous.candidates : candidatesFor(scope, audience);
	const [stamps, importsSame] = await Promise.all([
		Promise.all(candidates.map((candidate) => stampOf(candidate.file))),
		reuse ? importsUnchanged(previous.imports) : false,
	]);
	if (reuse && importsSame && stamps.every((stamp, i) => sameStamp(stamp, previous.stamps[i]))) return previous;
	const raws = await Promise.all(candidates.map((candidate, i) => (stamps[i]?.kind === "file" ? readNonEmpty(candidate.file) : null)));
	const bySlot = new Map<number, { readonly candidate: Candidate; readonly raw: string }>();
	for (const [i, candidate] of candidates.entries()) {
		const raw = raws[i];
		if (raw !== null && raw !== undefined && !bySlot.has(candidate.slot)) bySlot.set(candidate.slot, { candidate, raw });
	}
	const ordered = [...bySlot.values()].sort((a, b) => b.candidate.depth - a.candidate.depth);
	const imports = new Map<string, Stamp>();
	const readFile = importReader(imports);
	const files = await Promise.all(
		ordered.map(async ({ candidate, raw }) => ({
			displayPath: displayPath(scope, candidate.file),
			content: await expandAtImports(raw, candidate.file, { home: scope.home, readFile }),
		})),
	);
	return { scope, audience, candidates, stamps, imports: [...imports].map(([file, stamp]) => ({ file, stamp })), files };
}
