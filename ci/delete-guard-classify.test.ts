import { describe, expect, test } from "bun:test";
import { type ExtensionContext, z } from "@oh-my-pi/pi-coding-agent";
import { stubExtensionApi, stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import deleteGuard from "../agent/extensions/delete-guard/index.ts";
import { classifyPosix } from "../agent/extensions/delete-guard/posix.ts";
import { parsePosix } from "../agent/extensions/delete-guard/posix-parse.ts";
import { loggerOf } from "./host-fixtures.ts";

const ruleOf = (command: string): string => {
	const verdict = classifyPosix(command, 0);
	return verdict.kind === "allow" ? "allow" : verdict.rule;
};

describe("classifyPosix", () => {
	test.each([
		'X=; rm -rf "$X"/omp-dg-probe',
		"rm /tmp/omp-dg-probe/f",
		"RM /tmp/omp-dg-probe/f",
		"/bin/rm /tmp/omp-dg-probe/f",
		"\\rm /tmp/omp-dg-probe/f",
		'"rm" f',
		"sudo -n rm /tmp/omp-dg-probe/f",
		"sudo -u root rm f",
		"SUDO rm f",
		"echo /tmp/omp-dg-probe/f | xargs rm",
		"echo f | xargs -I {} rm {}",
		"find /tmp/omp-dg-probe -name f -delete",
		"find /tmp/omp-dg-probe -exec rm {} +",
		"find . -execdir sh -c 'unlink x' \\;",
		"cd /tmp && rm omp-dg-probe/f",
		"sh -c 'unlink /tmp/omp-dg-probe/f'",
		"bash -lc 'rmdir d'",
		'echo "$(rm /tmp/omp-dg-probe/f)"',
		"echo `shred f`",
		"diff <(rm f) x",
		"timeout 5 rm f",
		"timeout -s KILL 5 rm f",
		"timeout --mystery 5 rm f",
		"env FOO=1 nice -n 5 nohup rm f",
		"command rm f",
		"busybox rm f",
		"if true; then rm f; fi",
		"for f in a b; do rm $f; done",
		"while read f; do unlink $f; done < list",
		"{ rm f; }",
		"(cd /tmp; rm f)",
		"f() { rm x; }",
		"trap 'rm -rf \"$tmp\"' EXIT",
		"alias d=rm",
		"eval 'rm f'",
		"sh <<'EOF'\nrm /tmp/omp-dg-probe/f\nEOF",
		"sh < safe.sh <<'EOF'\nrm f\nEOF",
		"cat <<EOF\n$(rm f)\nEOF",
		"case x in a) rm f;; esac",
		"echo $(case x in a) rm f;; esac)",
		`unset x; echo "\${x:-'$(rm /tmp/omp-dg-probe/f)'}"`,
		"cat 3<<EOF\n'$(rm /tmp/omp-dg-probe/f)'\nEOF",
		"zsh --emulate sh -c 'rm /tmp/omp-dg-probe/f'",
		"zsh --no-rcs -c 'rm f'",
		"bash -n +n -c 'rm /tmp/omp-dg-probe/f'",
		"echo /tmp/omp-dg-probe/f | xargs --show-limits rm",
		"bash -c 'coproc WORKER { rm /tmp/omp-dg-probe/f; }; wait'",
		`echo \${ rm /tmp/omp-dg-probe/f; }`,
		`echo "\${ rm /tmp/omp-dg-probe/f; }"`,
		`echo \${| rm f; REPLY=x; }`,
		`v=\${\nrm f\n}`,
		`echo \${ { rm f; }; }`,
		`cat <<EOF\n\${ rm f; }\nEOF`,
		"omp bash -c 'rm /tmp/omp-dg-probe/f'",
		"omp sh -c 'rm f'",
		"omp zsh -c 'unlink f'",
		"/usr/local/bin/omp bash -lc 'rmdir d'",
		"hash -p /bin/rm keep; keep /tmp/omp-dg-probe/f",
		"hash -rp /bin/rm keep",
		"hash -p/opt/homebrew/bin/shred s",
	])("blocks deletion: %p", (command) => {
		expect(ruleOf(command)).toBe("delete");
	});

	test.each([
		"C=rm; $C /tmp/omp-dg-probe/f",
		"$(printf rm) /tmp/omp-dg-probe/f",
		"`printf rm` f",
		"s='ls'; sh -c \"$s\"",
		's=x; eval "$s"',
		"echo 'rm /tmp/omp-dg-probe/f' | sh",
		"cat x | bash -s",
		"sh <<< 'echo ok'",
		"sh <<EOF\necho ok\nEOF",
		"sh",
		"sh <<'EOF' <<< 'rm f'\nx\nEOF",
		"/bin/r? f",
		"{rm,x} f",
		"env -S 'rm f'",
		"sudo $FLAGS rm f",
		'trap "$cleanup" EXIT',
		"echo 'unterminated",
		"echo $(ls",
		"FLAGS=-s; echo 'rm f' | bash \"$FLAGS\"",
		"FLAGS=-c; bash \"$FLAGS\" 'rm f'",
		"source <(echo rm /tmp/omp-dg-probe/f)",
		". <(printf 'rm f')",
		"echo 'rm f' | source /dev/stdin",
		"omp bash",
		"echo 'rm f' | omp bash",
		'omp "$SUB" -c x',
		'hash -p "$P" k',
		"echo ${ echo ok",
	])("blocks non-literal: %p", (command) => {
		expect(ruleOf(command)).toBe("nonLiteral");
	});

	test.each([
		"echo rm -rf /",
		"git -C /tmp/omp-dg-git rm --cached --dry-run README.md",
		"npm rm left-pad",
		"ls $HOME",
		"sh -c 'echo ok'",
		"bash x.sh",
		"sh < install.sh",
		"sh <<'EOF' < safe.sh\nrm f\nEOF",
		"bash -n -c 'rm f'",
		"command -v rm",
		"sudo -l rm",
		"echo ok # don't rm anything",
		"[ -f x ] && echo y",
		"[[ $x =~ ^(rm|b)$ ]] && echo y",
		"(( i = 2 * 3 ))",
		"arr=(*.txt); echo $arr",
		"case $x in rm) echo hit;; *) echo miss;; esac",
		"cat <<'EOF'\n$(rm f)\nEOF",
		"for ((i=0; i<3; i++)); do echo $i; done",
		"~/bin/tool --flag",
		"xargs < list",
		"find . -name '*.log' -print",
		"trap - EXIT",
		"git clean -fdx",
		'echo "a" > out.txt 2>&1',
		"bash --version",
		"cat 3<<'EOF'\nrm f\nEOF",
		"echo \"$'x'\"",
		"constructor x",
		`echo \${ echo ok; }`,
		`echo "\${HOME}" \${x:-y} \${#arr[@]}`,
		`echo \${ { echo a; }; echo b; }`,
		"rsync -a --delete src/ dst/",
		"source .venv/bin/activate",
		'. "$HOME/.cargo/env"',
		"source -p /opt/lib helpers.sh",
		"hash -r",
		"hash -p /usr/bin/touch t",
		"omp -p 'explain rm -rf'",
		"omp update",
		"omp bash -c 'echo ok'",
		"omp bash script.sh",
	])("allows: %p", (command) => {
		expect(ruleOf(command)).toBe("allow");
	});
});

const SSOT_RUN_HELPER = `cd /tmp/ssot-i6 && { run() { printf '$ bun skills/ssot/scripts/ssot.ts'; printf ' %q' "$@"; printf '; echo EXIT=$?\\n'; bun skills/ssot/scripts/ssot.ts "$@"; echo EXIT=$?; }; d=skills/ssot/tests/base; run check $d --samples abc; run check $d --steps 0; run check $d --deadline 0; }`;

describe("compound commands after reserved words", () => {
	test.each([
		"{ run() { echo ok; }; run; }",
		"cd /tmp/ssot-i6 && { run() { echo ok; }; run; }",
		"if true; then run() { echo ok; }; fi",
		"for x in 1; do run() { echo ok; }; done",
		"{ function run() { echo ok; }; run; }",
		"while false; do function run { echo ok; }; done",
		SSOT_RUN_HELPER,
		"for cmd in check eval status; do case $cmd in check) echo c;; *) echo o;; esac; done",
		"if true; then case x in x) echo y;; esac; fi",
		"{ case x in x) echo y;; esac; }",
		"if [[ $x =~ ^(a|b)$ ]]; then echo y; fi",
		"{ for ((i=0; i<2; i++)); do echo $i; done; }",
		"while false; do for ((i=0; i<2; i++)); do echo $i; done; done",
	])("parses and allows %p", (command) => {
		expect(parsePosix(command).kind).toBe("parsed");
		expect(ruleOf(command)).toBe("allow");
	});

	test.each([
		"{ run() { rm -rf /tmp/x; }; run; }",
		"if true; then f() { unlink x; }; fi",
		"for x in 1; do function f() { rmdir d; }; done",
		"for c in a; do case $c in a) rm f;; esac; done",
		"{ case x in x) shred f;; esac; }",
		"{ for ((i=0; i<1; i++)) do rm -rf /tmp/x; done; }",
		"if true; then for ((i=0; i<1; i++)) do rm -rf /tmp/x; done; fi",
		"{ for ((i=0; i<1; i++)) { rm -rf /tmp/x; }; }",
		"for ((i=0; i<1; i++)) do rm -rf /tmp/x; done",
		'{ "[[" a; rm -rf /tmp/x; echo ]]; }',
		'if "[[" a; rm -rf /tmp/x; echo ]]; then :; fi',
	])("still blocks the deletion inside %p", (command) => {
		expect(parsePosix(command).kind).toBe("parsed");
		expect(ruleOf(command)).toBe("delete");
	});

	test.each(["{ run() { $CMD x; }; run; }", 'if true; then f() { sh -c "$s"; }; fi'])(
		"still blocks the non-literal command inside %p",
		(command) => {
			expect(parsePosix(command).kind).toBe("parsed");
			expect(ruleOf(command)).toBe("nonLiteral");
		},
	);

	test.each([
		"echo foo(bar)",
		"a b() { :; }",
		"{ a b() { :; }; }",
		"if true; then echo foo(bar); fi",
		"do x y() { :; }",
		"{ for x ((1)); }",
	])("still rejects the stray parenthesis in %p", (command) => {
		expect(parsePosix(command)).toEqual({ kind: "invalid", detail: "unexpected `(`" });
	});

	test.each(["run() { echo ok; }; run", "function run() { echo ok; }", "for ((i=0; i<3; i++)); do echo $i; done"])(
		"keeps parsing %p at top level",
		(command) => {
			expect(parsePosix(command).kind).toBe("parsed");
		},
	);
});

type HostHandler = (event: unknown, ctx: ExtensionContext) => unknown;

type Handler = (event: { toolName: string; input: unknown }) => Promise<{ block: true; reason: string } | undefined>;

const blockOutput = z.object({ block: z.literal(true), reason: z.string() });

function loadHook(activeTools: readonly string[]): { readonly handler: Handler; readonly warnings: unknown[] } {
	let hostHandler: HostHandler | undefined;
	const warnings: unknown[] = [];
	const pi = stubExtensionApi({
		on<F extends HostHandler>(event: string, handler: F) {
			if (event === "tool_call") hostHandler = handler;
		},
		registerTool: () => {},
		getActiveTools: () => [...activeTools],
		logger: loggerOf({
			warn: (...args: unknown[]) => {
				warnings.push(args);
			},
		}),
	});
	deleteGuard(pi);
	const registered = hostHandler;
	if (registered === undefined) throw new Error("no tool_call handler registered");
	const ctx = stubExtensionContext({});
	const handler: Handler = async (event) => {
		const result = await registered(event, ctx);
		return result === undefined ? undefined : blockOutput.parse(result);
	};
	return { handler, warnings };
}

const OMP_REVIEW =
	'omp -p --no-session --cwd "$PWD" "$(cat /tmp/devops-upg/t62/review-brief.md)\\n\\n最后一段输出用以下格式（纯文本）：\\nVERDICT: PASS 或 FAIL\\nREASON: <一句话>" > /tmp/devops-upg/t62/review-output.md 2>&1';

describe("omp options before the subcommand", () => {
	test.each([
		OMP_REVIEW,
		'omp --cwd "$PWD" -p "review $X and report"',
		'omp --cwd="$PWD" -p "review $X and report"',
		"omp --model foo -p 'say hi'",
		"omp --resume abc -p 'continue'",
		"omp --profile work -p 'say hi'",
		"omp --cwd /tmp update",
		"omp -- sh -c 'rm -rf /tmp/x'",
	])("allows %p", (command) => {
		expect(ruleOf(command)).toBe("allow");
	});

	test.each([
		'omp --cwd /tmp sh -c "rm -rf /tmp/x"',
		'omp --model foo bash -c "rm -rf /tmp/x"',
		'omp --cwd "$PWD" bash -c "rm -rf /tmp/x"',
		"omp --no-session --model=foo sh -c 'rm f'",
		"omp -p sh -c 'rm -rf /tmp/x'",
		"omp -p --cwd /tmp zsh -c 'unlink f'",
		"omp -c sh 'rm -rf /tmp/x'",
		"omp --profile work --cwd /tmp bash -c 'rmdir d'",
		"omp --alias=w sh -c 'rm f'",
		"omp --some-extension-flag value sh -c 'rm f'",
	])("blocks the deletion behind %p", (command) => {
		expect(ruleOf(command)).toBe("delete");
	});

	test.each([
		'omp "$SUBCMD"',
		'omp --cwd /tmp "$SUB" -c x',
		'omp -p "$FLAG" sh -c "echo ok"',
		'omp "s$X" -c x',
		"omp -p $ARGS",
		"omp --model $M sh -c 'echo ok'",
		'omp --cwd "$@"',
		`omp --cwd "\${a[@]}"`,
		`omp --cwd="\${a[@]}"`,
		'omp "-$@"',
		'omp --cwd $"$@"',
		`omp --cwd "\${x:-$@}"`,
	])("blocks %p as non-literal", (command) => {
		expect(ruleOf(command)).toBe("nonLiteral");
	});

	test("lets the observed print-mode review run through the tool_call hook", async () => {
		const { handler } = loadHook(["bash", "delete"]);
		expect(await handler({ toolName: "bash", input: { command: OMP_REVIEW } })).toBeUndefined();
		expect((await handler({ toolName: "bash", input: { command: "omp --cwd /tmp sh -c 'rm -rf /tmp/x'" } }))?.block).toBe(true);
	});
});

describe("tool_call hook", () => {
	test("points to delete when the session has it", async () => {
		const { handler } = loadHook(["bash", "delete"]);
		const result = await handler({ toolName: "bash", input: { command: "rm /tmp/omp-dg-probe/f" } });
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("`delete` tool");
		expect(result?.reason).toContain("rm /tmp/omp-dg-probe/f");
	});

	test("says the session cannot delete without naming the tool when delete is absent", async () => {
		const { handler } = loadHook(["bash"]);
		const result = await handler({ toolName: "bash", input: { command: "rm /tmp/omp-dg-probe/f" } });
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("cannot delete");
		expect(result?.reason).not.toContain("`delete` tool");
	});

	test("judges bash (including pty: true) and eval cells, and ignores writes and plugin tools", async () => {
		const { handler } = loadHook(["bash", "delete"]);
		expect(await handler({ toolName: "write", input: { path: "foo.txt", content: "rm f" } })).toBeUndefined();
		expect(await handler({ toolName: "terminal_steps", input: { job_id: "bg_1", steps: "line rm f" } })).toBeUndefined();
		expect(await handler({ toolName: "bash", input: { command: "ls -la" } })).toBeUndefined();
		expect((await handler({ toolName: "bash", input: { command: "rm /tmp/omp-dg-probe/f", pty: true } }))?.block).toBe(true);
		expect((await handler({ toolName: "eval", input: { language: "py", code: "import shutil; shutil.rmtree('d')" } }))?.block).toBe(true);
		expect((await handler({ toolName: "eval", input: { language: "js", code: "require('fs').rmSync('d')" } }))?.block).toBe(true);
		expect(await handler({ toolName: "eval", input: { language: "js", code: "console.log(1 + 1)" } })).toBeUndefined();
	});

	test("lets a helper function defined inside a brace group run", async () => {
		const { handler } = loadHook(["bash", "delete"]);
		expect(await handler({ toolName: "bash", input: { command: SSOT_RUN_HELPER } })).toBeUndefined();
	});

	test("blocks and warns once when reading the call throws", async () => {
		const { handler, warnings } = loadHook(["bash", "delete"]);
		const input = {
			get command(): string {
				throw new Error("boom");
			},
		};
		const result = await handler({ toolName: "bash", input });
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("internal error");
		expect(warnings).toHaveLength(1);
	});
});

const PEPGENT_INSTALL = 'time PEPGENT_OMP_BIN="$(command -v omp)" bun unpacked/install.ts --home home --artifact "$ART"';

describe("assignments after time and sudo", () => {
	test.each([
		PEPGENT_INSTALL,
		'sudo PEPGENT_OMP_BIN="$(command -v omp)" bun unpacked/install.ts --home home --artifact "$ART"',
		"time -p FOO=1 bun test",
		"time FOO=$X bun test",
		"sudo -u root FOO=1 BAR=2 bun test",
		"sudo -E 'FOO=a b' bun test",
		'sudo FOO="$X"/bin bun test',
		"sudo -- FOO=1 bun test",
	])("skips the assignment and allows %p", (command) => {
		expect(ruleOf(command)).toBe("allow");
	});

	test.each([
		"time FOO=1 rm -rf /tmp/x",
		"sudo FOO=1 rm -rf /tmp/x",
		"sudo A=1 B=2 rm -rf /tmp/x",
		"sudo -u root FOO=1 rm -rf /tmp/x",
		"sudo -nE FOO=1 rm -rf /tmp/x",
		"sudo FOO=1 -u root rm -rf /tmp/x",
		"sudo -- FOO=1 rm -rf /tmp/x",
		'sudo FOO="$X" rm -rf /tmp/x',
		"time -p FOO=1 rm -rf /tmp/x",
		"time -f %e FOO=1 rm -rf /tmp/x",
		"time FOO=$X rm -rf /tmp/x",
		"time FOO=1 sudo BAR=2 rm -rf /tmp/x",
		"sudo FOO=1 env BAR=2 unlink f",
		"sudo FOO=1 sh -c 'rm -rf /tmp/x'",
		"time FOO=1 bash -c 'rm -rf /tmp/x'",
		"env -- FOO=1 rm -rf /tmp/x",
	])("blocks the deletion after the assignment in %p", (command) => {
		expect(ruleOf(command)).toBe("delete");
	});

	test.each([
		"time FOO=1 $CMD",
		"sudo FOO=1 $CMD x",
		'sudo A=1 "$CMD" x',
		"sudo FOO=$X ls",
		"sudo FOO=$(printf 'a rm') x",
		"sudo $NAME=1 ls",
		'sudo FOO="$@"',
		`sudo FOO="\${arr[@]}"`,
		'sudo FOO=$"$@"',
		`sudo FOO="\${!P_@}"`,
		`sudo FOO="\${x:-$@}"`,
	])("blocks %p as non-literal", (command) => {
		expect(ruleOf(command)).toBe("nonLiteral");
	});

	test.each([
		["env FOO=1 rm -rf /tmp/x", "delete"],
		['env PEPGENT_OMP_BIN="$(command -v omp)" bun test', "allow"],
		["time rm -rf /tmp/x", "delete"],
		["sudo rm -rf /tmp/x", "delete"],
		["time bun test", "allow"],
		["sudo -V", "allow"],
		["nohup rm -rf /tmp/x", "delete"],
		["nice -n 5 rm -rf /tmp/x", "delete"],
		["timeout 5 rm -rf /tmp/x", "delete"],
		["nohup FOO=1 bun test", "allow"],
		["timeout 5 FOO=1 bun test", "allow"],
	])("keeps %p as %p", (command, rule) => {
		expect(ruleOf(command)).toBe(rule);
	});

	test("lets a time-prefixed literal-script install command run through the tool_call hook", async () => {
		const { handler } = loadHook(["bash", "delete"]);
		expect(await handler({ toolName: "bash", input: { command: PEPGENT_INSTALL } })).toBeUndefined();
		expect((await handler({ toolName: "bash", input: { command: "sudo FOO=1 rm -rf /tmp/x" } }))?.block).toBe(true);
	});
});
