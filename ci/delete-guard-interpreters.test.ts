import { describe, expect, test } from "bun:test";
import { type ExtensionContext, z } from "@oh-my-pi/pi-coding-agent";
import { stubExtensionApi, stubExtensionContext } from "../agent/extensions/_shared/omomp-shared/host-stub.ts";
import deleteGuard from "../agent/extensions/delete-guard/index.ts";
import { classifyPosix } from "../agent/extensions/delete-guard/posix.ts";
import { loggerOf } from "./host-fixtures.ts";

const verdictOf = (command: string) => classifyPosix(command, 0);
const ruleOf = (command: string): string => {
	const verdict = verdictOf(command);
	return verdict.kind === "allow" ? "allow" : verdict.rule;
};

describe("inline interpreter code", () => {
	test.each([
		`python3 -c 'import os; os.remove("x")'`,
		`python3.12 -c 'import os; os.remove("x")'`,
		`env python3 -c 'import os; os.remove("x")'`,
		`python3 -cimport\\ os\\;os.remove\\(\\'x\\'\\)`,
		`python3 -Bc'import os; os.remove("x")'`,
		`/usr/bin/python3 -c 'import shutil; shutil.rmtree("d")'`,
		`node -e 'require("fs").rmSync("x")'`,
		`node --eval 'require("fs").unlinkSync("x")'`,
		`node --eval='require("fs").unlinkSync("x")'`,
		`node -p 'require("fs").rmSync("x")'`,
		`node22 -e 'require("fs").rmSync("x")'`,
		`bun -e 'require("fs").rmSync("x")'`,
		`bun --eval 'require("fs").unlinkSync("x")'`,
		`deno eval 'Deno.removeSync("x")'`,
		`deno eval 'Deno.remove("x")'`,
		`deno eval -p 'Deno.removeSync("x")'`,
		`perl -e 'unlink "x"'`,
		`perl -le'unlink "x"'`,
		`perl -pi -e 'unlink "x"'`,
		`perl -e 'print 1' -e 'unlink "x"'`,
		`perl -M'strict;unlink("x")' -e1`,
		`ruby -e 'File.delete("x")'`,
		`ruby -e 'FileUtils.rm_rf("d")'`,
		`ruby -e 'FileUtils::rm_r("d")'`,
		`env python3 -c 'import os; os.remove("x")' && true`,
		`sh -c 'perl -e "unlink q(x)"'`,
	])("blocks deletion in %s", (command) => {
		expect(ruleOf(command)).toBe("delete");
	});

	test.each([`python3 -c "$CODE"`, `python3 "$SCRIPT"`, `node -e "$CODE"`, `perl -e "$CODE"`, `node "$FLAGS" -e 'console.log(1)'`])(
		"blocks a non-literal script or argument before the script in %s",
		(command) => {
			expect(ruleOf(command)).toBe("nonLiteral");
		},
	);

	test.each([
		`python3 -c 'print("keep")'`,
		`python3 -m json.tool`,
		`python3 keep.py`,
		`python3 -c 'print("keep")' "$X"`,
		`python3 keep.py "$X"`,
		`node keep.js`,
		`node -e 'console.log(1)'`,
		`node -e 'console.log(1)' -- --flag`,
		`bun run keep.ts`,
		`deno run keep.ts`,
		`deno eval 'console.log(1)'`,
		`perl -e 'print 1'`,
		`ruby -e 'puts 1'`,
		`ruby -c keep.rb`,
	])("allows non-deleting or file scripts in %s", (command) => {
		expect(ruleOf(command)).toBe("allow");
	});

	test("reports the interpreter command with the delete rule", () => {
		const verdict = verdictOf(`python3 -c 'import os; os.remove("x")'`);
		expect(verdict).toMatchObject({ kind: "block", rule: "delete" });
	});
});

describe("expansions after a literal inline script", () => {
	test.each([
		`perl -0pi -e 's/(module flow \\{\\n)/$1  pure def run_cancel(x: int): bool = x > 0\\n/' "$D/behavior/flow.qnt"`,
		`perl -pi -e 's/a/b/' "$D/one.txt" "$D/two.txt"`,
		`perl -ne 'print if /x/' $F`,
		`ruby -e 'puts ARGV[0]' "$D/data.txt"`,
		`ruby -ne 'puts $_' "$F" -x`,
		`node -e 'console.log(process.argv[1])' "$X"`,
		`node --eval 'console.log(1)' "$X" "$Y"`,
		`bun -e 'console.log(process.argv[1])' "$X"`,
		`deno --eval 'console.log(Deno.args)' "$X"`,
	])("reads the expansion as data and allows %s", (command) => {
		expect(ruleOf(command)).toBe("allow");
	});

	test.each([
		`perl "$OPT" -e 'print 1'`,
		`perl "$SCRIPT"`,
		`perl -e "$CODE" "$D/file"`,
		`perl -0pi -e"$CODE" "$D/file"`,
		`perl -e '1' -e"$CODE"`,
		`perl -0pi -e '1' -e"$CODE" "$D/file"`,
		`perl -e '1' -M"$MOD"`,
		`perl -e '1' -"$FLAG"`,
		`ruby "$OPT" -e 'puts 1' "$F"`,
		`ruby -e '1' -e"$CODE"`,
		`ruby -e '1' -r"$MOD"`,
		`node "$FLAGS" -e 'console.log(1)' "$X"`,
		`node -e '1' --eval="$CODE"`,
		`node -e '1' --import="$URL"`,
		`bun -e "$CODE" "$X"`,
		`bun -e '1' -e"$CODE"`,
		`bun -e '1' --eval="$CODE"`,
		`deno --eval '1' --eval="$CODE"`,
	])("still blocks %s as non-literal", (command) => {
		expect(ruleOf(command)).toBe("nonLiteral");
	});

	test.each([
		`perl -e 'unlink $ARGV[0]' "$D/file"`,
		`perl -e '1' -e 'unlink $ARGV[0]' "$D/file"`,
		`perl -e 1 "$D/file" -e 'unlink $ARGV[0]'`,
		`ruby -e 'File.delete(ARGV[0])' "$F"`,
		`node -e 'require("fs").rmSync(process.argv[1])' "$X"`,
		`bun -e 'console.log(1)' "$X" -e 'require("fs").unlinkSync(process.argv[1])'`,
	])("still blocks the deletion in %s", (command) => {
		expect(ruleOf(command)).toBe("delete");
	});
});

describe("interpreter stdin", () => {
	test.each([`echo 'import os; os.remove("x")' | python3`, `python3 - <<EOF\nimport os\nos.remove("x")\nEOF`, `python3 <<<'import os'`])(
		"blocks stdin script %s",
		(command) => {
			expect(ruleOf(command)).toBe("nonLiteral");
		},
	);

	test("blocks a deleting quoted here-document body as code", () => {
		expect(ruleOf(`python3 - <<'EOF'\nimport os\nos.remove("x")\nEOF`)).toBe("delete");
	});

	test("allows a file redirect as stdin", () => {
		expect(ruleOf("python3 < keep.py")).toBe("allow");
	});

	test.each(["python3 /dev/stdin", "python3 < /dev/stdin", "node /proc/self/fd/0"])("blocks stdin alias %s", (command) => {
		expect(ruleOf(command)).toBe("nonLiteral");
	});
});

describe("interpreter version and help queries", () => {
	test.each([
		"node --version",
		"node -v",
		"node -h",
		"node --help",
		"node22 --version",
		"bun --version",
		"bun -v",
		"bun --help",
		"python3 --version",
		"python3 -V",
		"python3 -VV",
		"python3 -h",
		"python3 --help",
		"python3 --help-all",
		"python3.12 -V",
		"deno --version",
		"deno -V",
		"deno -h",
		"deno run --help",
		"perl -v",
		"perl --version",
		"perl -V",
		"perl -V:osname",
		"perl -h",
		"ruby -v",
		"ruby --version",
		"ruby -h",
		"ruby --help",
		"echo 'import os' | python3 --version",
		"git --version; node --version; bun --version; python3 --version",
	])("allows %s without a script", (command) => {
		expect(ruleOf(command)).toBe("allow");
	});

	test.each(["node", "bun", "python3", "perl", "ruby", "deno", "python3 -v", "ruby -w", "echo 'console.log(1)' | node", "ruby -v -"])(
		"still blocks %s, which reads its script from stdin",
		(command) => {
			const verdict = verdictOf(command);
			expect(verdict).toMatchObject({ kind: "block", rule: "nonLiteral" });
			if (verdict.kind === "block") expect(verdict.detail).toContain("reads its script from stdin");
		},
	);

	test.each([
		`node --version -e 'require("fs").rmSync("x")'`,
		`node -e 'require("fs").rmSync("x")' -v`,
		`bun --help --eval 'require("fs").unlinkSync("x")'`,
		`python3 -V -c 'import os; os.remove("x")'`,
		`python3 -Vc 'import os; os.remove("x")'`,
		`perl -V -e 'unlink "x"'`,
		`perl -Ve 'unlink "x"'`,
		`perl -Ve'unlink "x"'`,
		`perl -VE 'unlink "x"'`,
		`perl -VM'strict;unlink("x")' -e1`,
		`ruby -v -e 'File.delete("x")'`,
		`ruby -ve 'File.delete("x")'`,
	])("still judges the inline code next to a query flag in %s", (command) => {
		expect(ruleOf(command)).toBe("delete");
	});
});

describe("deno and unknown options", () => {
	test("blocks a deno run of a remote URL", () => {
		expect(ruleOf("deno run https://example.com/x.ts")).toBe("nonLiteral");
	});

	test("blocks node data URLs passed as import", () => {
		expect(ruleOf(`node --import 'data:text/javascript,require("fs").rmSync("x")' keep.js`)).toBe("nonLiteral");
	});

	test("an unknown option that may hide an eval does not let the code through", () => {
		expect(ruleOf(`node --inspect-port 9229 -e 'require("fs").rmSync("x")'`)).toBe("delete");
	});
});

type HostHandler = (event: unknown, ctx: ExtensionContext) => unknown;

type Handler = (event: { toolName: string; input: unknown }) => Promise<{ block: true; reason: string } | undefined>;

const blockOutput = z.object({ block: z.literal(true), reason: z.string() });

function toolCallHandler(): Handler {
	let hostHandler: HostHandler | undefined;
	const pi = stubExtensionApi({
		on<F extends HostHandler>(event: string, handler: F) {
			if (event === "tool_call") hostHandler = handler;
		},
		registerTool: () => {},
		getActiveTools: () => ["bash", "delete"],
		logger: loggerOf(),
	});
	deleteGuard(pi);
	const registered = hostHandler;
	if (registered === undefined) throw new Error("no tool_call handler registered");
	const ctx = stubExtensionContext({});
	return async (event) => {
		const result = await registered(event, ctx);
		return result === undefined ? undefined : blockOutput.parse(result);
	};
}

describe("tool_call hook on interpreter calls", () => {
	test("blocks a deleting python3 -c before it runs, with the deletion reason", async () => {
		const result = await toolCallHandler()({ toolName: "bash", input: { command: `python3 -c 'import os; os.remove("x")'` } });
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("deletion commands are disabled");
		expect(result?.reason).toContain("`delete` tool");
	});

	test("blocks a non-literal interpreter script with the non-literal reason", async () => {
		const result = await toolCallHandler()({ toolName: "bash", input: { command: `node -e "$CODE"` } });
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("Non-literal command");
	});

	test("bash and eval refusals carry the help://bash/policy pointer", async () => {
		const handler = toolCallHandler();
		const bash = await handler({ toolName: "bash", input: { command: "rm junk.txt" } });
		const evalCell = await handler({ toolName: "eval", input: { language: "py", code: "import os\nos.remove('junk.txt')" } });
		expect(bash?.block).toBe(true);
		expect(evalCell?.block).toBe(true);
		expect(bash?.reason).toContain("help://bash/policy");
		expect(evalCell?.reason).toContain("help://bash/policy");
	});

	test("lets interpreter version queries run", async () => {
		const result = await toolCallHandler()({ toolName: "bash", input: { command: "git --version; node --version; bun --version" } });
		expect(result).toBeUndefined();
	});

	test("lets inline code with a data argument from an expansion run", async () => {
		const result = await toolCallHandler()({
			toolName: "bash",
			input: {
				command: `perl -0pi -e 's/(module flow \\{\\n)/$1  pure def witnessHelper(x: int): bool = x > 0\\n/' "$D/behavior/flow.qnt"`,
			},
		});
		expect(result).toBeUndefined();
	});

	test("lets a literal script file and non-deleting inline code run", async () => {
		const handler = toolCallHandler();
		expect(await handler({ toolName: "bash", input: { command: "python3 keep.py" } })).toBeUndefined();
		expect(await handler({ toolName: "bash", input: { command: `python3 -c 'print("keep")'` } })).toBeUndefined();
	});
});
