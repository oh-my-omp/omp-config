import { dlopen, FFIType, type Library, ptr, read } from "bun:ffi";
import {
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { ptree } from "@oh-my-pi/pi-utils";
import { errorText } from "../_shared/errors.ts";
import type { Target } from "./targets.ts";
import { absurd } from "./verdict.ts";

const STICKY_BIT = 0o1000;

export type Platform = "darwin" | "linux" | "win32";

export const supportedPlatform = (platform: NodeJS.Platform): Platform | null =>
	platform === "darwin" || platform === "linux" || platform === "win32" ? platform : null;

type Mode = "trash" | "permanent";

export type Outcome =
	| { readonly kind: "done"; readonly given: string; readonly note: string }
	| { readonly kind: "failed"; readonly given: string; readonly error: string };

const RENAME_EXCL = 0x00000004;
const DARWIN_EEXIST = 17;
const DARWIN_ENOTSUP = 45;

const MAC_RENAME_ABI = {
	renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
	__error: { args: [], returns: FFIType.ptr },
	strerror: { args: [FFIType.i32], returns: FFIType.cstring },
} as const;

type MacRenameLib = Library<typeof MAC_RENAME_ABI>;

let macRenameLib: MacRenameLib | null = null;

function loadMacRename(): MacRenameLib {
	if (macRenameLib !== null) return macRenameLib;
	if (process.platform !== "darwin") throw new Error("macOS trash backend requires darwin");
	macRenameLib = dlopen("/usr/lib/libSystem.B.dylib", MAC_RENAME_ABI);
	return macRenameLib;
}

const TRASH_TIMEOUT_MS = 60_000;

const NOT_STARTED = "not attempted: the call was cancelled before this path";

type External =
	| { readonly kind: "exited"; readonly code: number | null; readonly stdout: string; readonly stderr: string }
	| { readonly kind: "timedOut" }
	| { readonly kind: "cancelled" };

async function runExternal(
	argv: string[],
	env: Record<string, string | undefined> | undefined,
	signal: AbortSignal | undefined,
): Promise<External> {
	const result = await ptree.exec(argv, { env, signal, timeout: TRASH_TIMEOUT_MS, allowNonZero: true, allowAbort: true });
	if (result.exitError instanceof ptree.TimeoutError) return { kind: "timedOut" };
	if (result.exitError?.aborted === true) return { kind: "cancelled" };
	return { kind: "exited", code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
}

function interrupted(kind: "timedOut" | "cancelled", program: string): string {
	switch (kind) {
		case "timedOut":
			return `${program} did not finish within ${TRASH_TIMEOUT_MS / 1000} s and was killed; check whether the path is still in place before retrying`;
		case "cancelled":
			return `the call was cancelled while ${program} was running, so it was killed; check whether the path is still in place before retrying`;
		default:
			return absurd(kind);
	}
}

// Never spawn `powershell.exe` by bare name: a file of that name in the cwd would run instead.
function windowsPowershell(): string | null {
	const root = process.env.SystemRoot ?? process.env.windir;
	if (root === undefined) return null;
	const exe = path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	return existsSync(exe) ? exe : null;
}

// Never drop the UNC / non-fixed drive refusal or the non-interactive session refusal: there `SendToRecycleBin` deletes permanently.
const RECYCLE_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"Add-Type -AssemblyName Microsoft.VisualBasic",
	"if (-not [Environment]::UserInteractive) { throw 'this session has no desktop (for example ssh or a service), where Windows deletes for good instead of using the Recycle Bin, so nothing was deleted; run omp in a desktop session to use the Recycle Bin; mode permanent deletes for good: use it only if the user explicitly asks for unrecoverable deletion' }",
	"$target = $env:OMP_DELETE_TARGET",
	"$root = [System.IO.Path]::GetPathRoot($target)",
	"if ($root.StartsWith('\\\\') -or ([System.IO.DriveInfo]::new($root).DriveType -ne [System.IO.DriveType]::Fixed)) { throw 'this drive has no Recycle Bin, so nothing was deleted; mode permanent deletes for good: use it only if the user explicitly asks for unrecoverable deletion' }",
	"$ui = [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs",
	"$recycle = [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin",
	"if ($env:OMP_DELETE_KIND -eq 'directory') { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($target, $ui, $recycle) } else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($target, $ui, $recycle) }",
].join("; ");

const PERMANENT_ONLY_ON_REQUEST = 'mode "permanent" deletes for good: use it only if the user explicitly asks for unrecoverable deletion';

export function trashUnavailable(platform: Platform): string | null {
	switch (platform) {
		case "darwin":
		case "linux":
			return null;
		case "win32":
			return windowsPowershell() === null
				? `powershell.exe was not found under %SystemRoot%\\System32, so nothing can be moved to the Recycle Bin; ${PERMANENT_ONLY_ON_REQUEST}`
				: null;
		default:
			return absurd(platform);
	}
}

async function windowsTrash(target: Target, signal: AbortSignal | undefined): Promise<Outcome> {
	if (target.kind === "link") {
		return {
			kind: "failed",
			given: target.given,
			error: `symbolic links and junctions are not sent to the Recycle Bin (it could follow them); ${PERMANENT_ONLY_ON_REQUEST} (it removes the link itself)`,
		};
	}
	const exe = windowsPowershell();
	if (exe === null) return { kind: "failed", given: target.given, error: "powershell.exe is missing" };
	const run = await runExternal(
		[exe, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", RECYCLE_SCRIPT],
		{ ...process.env, OMP_DELETE_TARGET: target.operand, OMP_DELETE_KIND: target.kind },
		signal,
	);
	switch (run.kind) {
		case "exited":
			if (run.code !== 0)
				return { kind: "failed", given: target.given, error: `powershell exited ${run.code}: ${`${run.stderr}\n${run.stdout}`.trim()}` };
			return { kind: "done", given: target.given, note: "moved to the Recycle Bin" };
		case "timedOut":
		case "cancelled":
			return { kind: "failed", given: target.given, error: interrupted(run.kind, "powershell.exe") };
		default:
			return absurd(run);
	}
}

type RenameExcl = { readonly kind: "moved" } | { readonly kind: "exists" } | { readonly kind: "unsupported" };

function renameExclusive(source: string, destination: string): RenameExcl {
	const { symbols } = loadMacRename();
	const from = Buffer.from(`${source}\0`, "utf8");
	const to = Buffer.from(`${destination}\0`, "utf8");
	if (symbols.renamex_np(ptr(from), ptr(to), RENAME_EXCL) === 0) return { kind: "moved" };
	const errorPointer = symbols.__error();
	const errno = errorPointer === null ? 0 : read.i32(errorPointer, 0);
	if (errno === DARWIN_EEXIST) return { kind: "exists" };
	if (errno === DARWIN_ENOTSUP) return { kind: "unsupported" };
	const message = errno === 0 ? "unknown error" : String(symbols.strerror(errno));
	throw new Error(`renamex_np failed: ${message} (errno ${errno})`);
}

function macHomeTrashDir(): string {
	const home = process.env.HOME;
	return path.join(home !== undefined && path.isAbsolute(home) ? home : homedir(), ".Trash");
}

function macTrashDir(located: string): string {
	const home = macHomeTrashDir();
	if (statSync(existingAncestor(home)).dev === lstatSync(located).dev) return home;
	const uid = process.getuid?.() ?? 0;
	return path.join(mountPoint(located), ".Trashes", String(uid));
}

function macCandidateName(base: string, kind: Target["kind"], attempt: number): string {
	if (attempt === 1) return base;
	const ext = kind === "directory" ? "" : path.extname(base);
	const stem = ext.length > 1 ? base.slice(0, -ext.length) : base;
	return ext.length > 1 ? `${stem} ${attempt}${ext}` : `${base} ${attempt}`;
}

function moveIntoMacTrash(trashDir: string, target: Target): string {
	mkdirSync(trashDir, { recursive: true, mode: 0o700 });
	const base = path.basename(target.operand);
	for (let attempt = 1; ; attempt++) {
		const destination = path.join(trashDir, macCandidateName(base, target.kind, attempt));
		const result = renameExclusive(target.operand, destination);
		switch (result.kind) {
			case "moved":
				return destination;
			case "exists":
				continue;
			case "unsupported":
				if (occupied(destination)) continue;
				renameSync(target.operand, destination);
				return destination;
			default:
				return absurd(result);
		}
	}
}

function macTrash(target: Target): Outcome {
	try {
		const located = path.join(realpathSync(path.dirname(target.operand)), path.basename(target.operand));
		return { kind: "done", given: target.given, note: `moved to ${moveIntoMacTrash(macTrashDir(located), target)}` };
	} catch (error) {
		return { kind: "failed", given: target.given, error: errorText(error) };
	}
}

function homeTrashDir(): string {
	const dataHome = process.env.XDG_DATA_HOME;
	return path.join(dataHome !== undefined && path.isAbsolute(dataHome) ? dataHome : path.join(homedir(), ".local", "share"), "Trash");
}

function existingAncestor(dir: string): string {
	let current = dir;
	while (!existsSync(current)) {
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return current;
}

function mountPoint(located: string): string {
	const device = lstatSync(located).dev;
	let current = path.dirname(located);
	for (;;) {
		const parent = path.dirname(current);
		if (parent === current || statSync(parent).dev !== device) return current;
		current = parent;
	}
}

type TrashDir = { readonly dir: string; readonly topdir: string | null };

function topdirTrashes(topdir: string): readonly TrashDir[] {
	const uid = process.getuid?.() ?? 0;
	const shared = path.join(topdir, ".Trash");
	const own: TrashDir = { dir: path.join(topdir, `.Trash-${uid}`), topdir };
	try {
		const info = lstatSync(shared);
		if (info.isDirectory() && (info.mode & STICKY_BIT) !== 0) return [{ dir: path.join(shared, String(uid)), topdir }, own];
	} catch {}
	return [own];
}

function trashesFor(located: string): readonly TrashDir[] {
	const home = homeTrashDir();
	if (statSync(existingAncestor(home)).dev === lstatSync(located).dev) return [{ dir: home, topdir: null }];
	return topdirTrashes(mountPoint(located));
}

const encodeTrashPath = (value: string): string => value.split("/").map(encodeURIComponent).join("/");

const pad = (value: number): string => String(value).padStart(2, "0");

const deletionDate = (now: Date): string =>
	`${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

function occupied(file: string): boolean {
	try {
		lstatSync(file);
		return true;
	} catch {
		return false;
	}
}

function claimInfo(trashDir: string, base: string, body: string): { readonly name: string; readonly infoPath: string } {
	for (let attempt = 1; ; attempt++) {
		const name = attempt === 1 ? base : `${base}.${attempt}`;
		if (occupied(path.join(trashDir, "files", name))) continue;
		const infoPath = path.join(trashDir, "info", `${name}.trashinfo`);
		let fd: number;
		try {
			fd = openSync(infoPath, "wx", 0o600);
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "EEXIST") continue;
			throw error;
		}
		try {
			writeSync(fd, body);
		} finally {
			closeSync(fd);
		}
		return { name, infoPath };
	}
}

function moveInto(trash: TrashDir, target: Target, located: string): string {
	mkdirSync(path.join(trash.dir, "files"), { recursive: true, mode: 0o700 });
	mkdirSync(path.join(trash.dir, "info"), { recursive: true, mode: 0o700 });
	const recorded = trash.topdir === null ? target.operand : path.relative(trash.topdir, located);
	const body = `[Trash Info]\nPath=${encodeTrashPath(recorded)}\nDeletionDate=${deletionDate(new Date())}\n`;
	const { name, infoPath } = claimInfo(trash.dir, path.basename(target.operand), body);
	const destination = path.join(trash.dir, "files", name);
	try {
		renameSync(target.operand, destination);
	} catch (error) {
		unlinkSync(infoPath);
		throw error;
	}
	return destination;
}

function linuxTrash(target: Target): Outcome {
	let failure: unknown = new Error("no trash directory");
	try {
		const located = path.join(realpathSync(path.dirname(target.operand)), path.basename(target.operand));
		for (const trash of trashesFor(located)) {
			try {
				return { kind: "done", given: target.given, note: `moved to ${moveInto(trash, target, located)}` };
			} catch (error) {
				failure = error;
			}
		}
	} catch (error) {
		failure = error;
	}
	return { kind: "failed", given: target.given, error: errorText(failure) };
}

function permanent(target: Target): Outcome {
	try {
		rmSync(target.operand, { recursive: true, force: false });
		return { kind: "done", given: target.given, note: "deleted permanently" };
	} catch (error) {
		return { kind: "failed", given: target.given, error: errorText(error) };
	}
}

function trashOne(platform: Platform, target: Target, signal: AbortSignal | undefined): Promise<Outcome> | Outcome {
	switch (platform) {
		case "darwin":
			return macTrash(target);
		case "linux":
			return linuxTrash(target);
		case "win32":
			return windowsTrash(target, signal);
		default:
			return absurd(platform);
	}
}

export async function runDeletion(
	platform: Platform,
	mode: Mode,
	targets: readonly Target[],
	signal: AbortSignal | undefined,
): Promise<Outcome[]> {
	const outcomes: Outcome[] = [];
	for (const target of targets) {
		if (signal?.aborted === true) {
			outcomes.push({ kind: "failed", given: target.given, error: NOT_STARTED });
			continue;
		}
		try {
			switch (mode) {
				case "permanent":
					outcomes.push(permanent(target));
					break;
				case "trash":
					outcomes.push(await trashOne(platform, target, signal));
					break;
				default:
					return absurd(mode);
			}
		} catch (error) {
			outcomes.push({ kind: "failed", given: target.given, error: errorText(error) });
		}
	}
	return outcomes;
}
