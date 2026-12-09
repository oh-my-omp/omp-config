import { describe, expect, test } from "bun:test";
import { detectCommandViolations, detectEvalViolations, detectTraceViolations } from "../agent/extensions/tool-policy-nag/heuristic.ts";
import { inspectMaskedFailure, inspectRisk, maskedFailureReminder, riskReminder } from "../agent/extensions/tool-policy-nag/risk.ts";
import { scanShell } from "../agent/extensions/tool-policy-nag/shell-parser.ts";
import { type ExecutedTrace, type ShellOutcome, shellOutcome } from "../agent/extensions/tool-policy-nag/trace.ts";
import fixtures from "./fixtures/tool-policy-nag-traces.json";

const violations = (line: string) =>
	detectCommandViolations(scanShell(line).commands, () => true).map(({ categories, program, target }) => ({
		categories: [...categories],
		program,
		target,
	}));

const LIMITS = { minCommands: 4, minChars: 600, minPrograms: 3 };

const tracedOutcome = (name: keyof typeof fixtures): Extract<ShellOutcome, { kind: "traced" }> => {
	const { details, isError } = fixtures[name];
	const outcome = shellOutcome(details, isError);
	if (outcome.kind !== "traced") throw new Error(`${name} fixture is ${outcome.kind}`);
	return outcome;
};

const traced = (name: keyof typeof fixtures): ExecutedTrace => tracedOutcome(name).trace;

const maskedSteps = (name: keyof typeof fixtures) => {
	const { trace, status } = tracedOutcome(name);
	return inspectMaskedFailure(trace, status)?.map((step) => [step.program, step.status]) ?? null;
};

describe("form lane command analysis", () => {
	test("built-in tool operations are named with their category and target", () => {
		expect(violations("cat package.json")).toEqual([{ categories: ["read"], program: "cat", target: "package.json" }]);
		expect(violations("grep -rn TODO src")).toEqual([{ categories: ["search"], program: "grep", target: "src" }]);
		expect(violations("sed -i 's/a/b/' f.ts")).toEqual([{ categories: ["edit"], program: "sed", target: "f.ts" }]);
		expect(violations("echo hi > notes.md")).toEqual([{ categories: ["write"], program: "echo", target: "notes.md" }]);
		expect(violations("ls -la src")).toEqual([{ categories: ["list"], program: "ls", target: "src" }]);
	});

	test("wrappers and literal shell strings are looked through", () => {
		expect(violations("timeout 5 cat a.txt")).toEqual([{ categories: ["read"], program: "cat", target: "a.txt" }]);
		expect(violations("bash -c 'head -5 log.txt'")).toEqual([{ categories: ["read"], program: "head", target: "log.txt" }]);
		expect(violations("find . -name '*.ts' -exec cat {} ;")).toEqual([{ categories: ["read"], program: "cat", target: "{}" }]);
	});

	test("counted, captured, elevated, remote and device uses are exempt", () => {
		expect(violations("ls src | wc -l")).toEqual([]);
		expect(violations('x="$(cat VERSION)"; echo "$x"')).toEqual([]);
		expect(violations("sudo cat /etc/hosts")).toEqual([]);
		expect(violations("ssh host cat /etc/hosts")).toEqual([]);
		expect(violations("cat /dev/null")).toEqual([]);
		expect(violations("if grep -q x f; then echo y; fi")).toEqual([]);
	});

	test("jq over a glob of files is not a single-file read", () => {
		for (const line of [
			"jq -c '{id, kind}' /state/ghc/SSoT/3/*/record.json",
			"jq '.a' logs/2026-12-0?.json",
			"jq '.a' shard[12].json",
			"jq '.a' {old,new}.json",
			`jq '.a' "\${dir}/{a,b}.json"`,
		]) {
			expect([line, violations(line)]).toEqual([line, []]);
		}
	});

	test("jq on one literal JSON file still counts as a read", () => {
		expect(violations("jq '.a' foo.json")).toEqual([{ categories: ["read"], program: "jq", target: "foo.json" }]);
		expect(violations("jq '.a' < foo.json")).toEqual([{ categories: ["read"], program: "jq", target: "foo.json" }]);
		expect(violations(`jq '.a' "\${dir}/foo.json"`)).toEqual([{ categories: ["read"], program: "jq", target: `\${dir}/foo.json` }]);
	});

	test("real programs doing their own job pass", () => {
		expect(violations("git status --short && bun run check")).toEqual([]);
		expect(violations("npm test > test.log")).toEqual([]);
		expect(violations("docker ps | grep api")).toEqual([]);
	});

	test("eval cells reading or listing files are flagged once per category", () => {
		expect(detectEvalViolations("py", "print(open('a.txt').read())\nprint(open('b.txt').read())").map((v) => v.categories)).toEqual([
			["read"],
		]);
		expect(detectEvalViolations("js", "import fs from 'node:fs';\nfs.readdirSync('.')").map((v) => v.program)).toEqual(["readdirSync"]);
		expect(detectEvalViolations("py", "print(sum(range(10)))")).toEqual([]);
	});
});

describe("form lane on executed traces", () => {
	test("a listing whose output reached the result counts", () => {
		expect(detectTraceViolations(traced("listing")).map((v) => [v.program, v.categories[0]])).toEqual([["ls", "list"]]);
	});

	test("a file read the model ran through bash counts with its source target", () => {
		expect(detectTraceViolations(traced("readFile")).map((v) => [v.program, v.categories[0], v.target])).toEqual([
			["cat", "read", "notes1.txt"],
		]);
	});

	test("a read captured in $(…) stays exempt and the outer command is judged as itself, as the text lane judges it", () => {
		expect(detectTraceViolations(traced("echoCapture"))).toEqual([]);
		for (const name of ["echoCapture", "catOfSubstitution"] as const) {
			expect(detectTraceViolations(traced(name)).map((v) => [v.program, v.target])).toEqual(
				violations(fixtures[name].command).map((v) => [v.program, v.target]),
			);
		}
	});

	test("a redirect recorded in the step source still counts as a write", () => {
		expect(detectTraceViolations(traced("write")).map((v) => [v.program, v.categories[0]])).toEqual([["cat", "write"]]);
	});
});

describe("risk lane", () => {
	test("a long untraced chain that writes is flagged with its programs and writers", () => {
		const line = "cd repo && timeout 60 git push origin main && sudo rm -rf build && curl -s https://example.com";
		expect(inspectRisk(scanShell(line).commands, line, LIMITS)).toEqual({
			commands: 4,
			chars: line.length,
			programs: ["git", "sudo", "rm", "curl"],
			writes: ["git", "rm"],
		});
	});

	test("shell keywords do not count as external programs", () => {
		const line = "rm -f a.tmp; for r in a b; do git -C $r status; done";
		expect(inspectRisk(scanShell(line).commands, line, LIMITS)).toBeNull();
	});

	test("loop control builtins such as continue are not external programs", () => {
		const line = [
			"mkdir -p /tmp/upg && for ws in network openbao apps db trading infra nas cf-ingress openbao-config; do",
			"  make init-$ws > /tmp/upg/$ws.init.log 2>&1; ie=$?",
			'  if [ $ie -ne 0 ]; then echo "$ws init FAILED exit=$ie"; continue; fi',
			"  _shared/scripts/tofu-sops.py $ws plan -detailed-exitcode -out=/tmp/upg/$ws.tfplan > /tmp/upg/$ws.plan.log 2>&1; pe=$?",
			'  echo "$ws init=0 plan_exit=$pe"',
			"done",
		].join("\n");
		expect(inspectRisk(scanShell(line).commands, line, LIMITS)).toBeNull();
	});

	test("declaration, trap, wait, eval and exec builtins never count among the external programs", () => {
		const line =
			"local n=0; readonly r=1; declare -a xs; typeset t=2; let n+=1; trap 'echo bye' EXIT; shift; make build; wait; " +
			'eval "echo $n"; exec 3>&1; for i in 1 2; do git status; break; done; return 0; _shared/scripts/tofu-sops.py infra plan';
		expect(inspectRisk(scanShell(line).commands, line, LIMITS)?.programs).toEqual(["make", "git", "tofu-sops.py"]);
	});

	test("three real programs with a write are still flagged when a builtin sits among them", () => {
		const line =
			"for ws in a b; do make init-$ws; continue; done; _shared/scripts/tofu-sops.py infra plan; curl -fsS -o /tmp/x.json https://example.com; echo done";
		expect(inspectRisk(scanShell(line).commands, line, LIMITS)).toEqual({
			commands: 7,
			chars: line.length,
			programs: ["make", "tofu-sops.py", "curl"],
			writes: ["curl", "make"],
		});
	});

	test("a read-only status sweep whose curl discards its body to /dev/null is not a write", () => {
		const line = [
			"ssh -o BatchMode=yes root@db1 'patronictl list'",
			'for h in bao1 bao2; do echo "$h $(curl -sS -m 15 "http://$h.lan:8200/v1/sys/health" | jq -c \'{version,sealed}\')"; done',
			"echo \"api: $(curl -sk -m 10 -o /dev/null -w '%{http_code}' https://10.0.0.5:8443/1.0)\"",
			"git -C repo status -sb",
		].join("\n");
		expect(inspectRisk(scanShell(line).commands, line, LIMITS)).toBeNull();
	});

	test("curl and wget output sent to /dev/null or stdout is not a write", () => {
		for (const probe of [
			"curl -s -o /dev/null https://example.com",
			"curl -s -o - https://example.com",
			"curl -s -o/dev/null https://example.com",
			"curl -s --output /dev/null https://example.com",
			"wget -q -O /dev/null https://example.com",
			"wget -q -O - https://example.com",
			"wget -q -O- https://example.com",
			"wget -o /dev/null -O - https://example.com",
			"wget -q --output-document=- https://example.com",
		]) {
			const line = `ssh host uptime; git status -sb; ${probe} | jq .; echo done`;
			expect([probe, inspectRisk(scanShell(line).commands, line, LIMITS)]).toEqual([probe, null]);
		}
	});

	test("curl and wget that save a file or send data still write", () => {
		for (const [probe, writer] of [
			["curl -s -o page.html https://example.com", "curl"],
			["curl -s --output page.html https://example.com", "curl"],
			["curl -O https://example.com/a.tgz", "curl"],
			["curl -T a.txt https://example.com/up", "curl"],
			["curl --upload-file a.txt https://example.com/up", "curl"],
			["curl -d x=1 https://example.com", "curl"],
			["curl --data-binary @a.json https://example.com", "curl"],
			["curl -X DELETE https://example.com/a", "curl"],
			["curl -s -o /dev/null -X POST https://example.com/a", "curl"],
			["wget -O page.html https://example.com", "wget"],
			["wget -o wget.log https://example.com", "wget"],
			["wget --post-data x=1 https://example.com", "wget"],
			["wget --post-file a.json https://example.com", "wget"],
			["wget --method PUT https://example.com", "wget"],
		] as const) {
			const line = `ssh host uptime; git status -sb; ${probe} | jq .; echo done`;
			expect([probe, inspectRisk(scanShell(line).commands, line, LIMITS)?.writes]).toEqual([probe, [writer]]);
		}
	});

	test("a pipeline stage that failed without output and without a test is a masked failure", () => {
		expect(maskedSteps("maskedGrep")).toEqual([["grep", 1]]);
	});

	test("a failed step with no output followed by a step that ends the call with 0 is a masked failure", () => {
		expect(maskedSteps("maskedMiddleStep")).toEqual([["git", 128]]);
		expect(maskedSteps("maskedBeforeDefinedFunc")).toEqual([["git", 128]]);
	});

	test("a clean traced listing has no masked failure", () => {
		expect(maskedSteps("listing")).toBeNull();
	});

	test("a failed pipeline stage whose output reached the result through a later stage is not masked", () => {
		expect(maskedSteps("maskedPipeShown")).toBeNull();
	});

	test("a failed pipeline stage piped into a function whose body printed its output is not masked", () => {
		expect(maskedSteps("maskedPipeIntoFunction")).toBeNull();
	});

	test("a failure the call's own non-zero exit already shows is not masked", () => {
		expect(tracedOutcome("failedLastStep").status).toBe(128);
		expect(maskedSteps("failedLastStep")).toBeNull();
		expect(tracedOutcome("failedCallMiddleStep").status).toBe(1);
		expect(maskedSteps("failedCallMiddleStep")).toBeNull();
	});

	test("an upstream stage killed by SIGPIPE after the downstream stage closed is not masked", () => {
		expect(maskedSteps("sigpipeUpstream")).toBeNull();
		const silent = tracedOutcome("sigpipeUpstreamSilent");
		expect(silent.trace.steps.some((step) => step.pipeline !== null && step.output)).toBe(false);
		expect(maskedSteps("sigpipeUpstreamSilent")).toBeNull();
	});

	test("reminders quote the call with a fence longer than any backtick run inside it", () => {
		const line = "echo '```' > a && git push && rm b && curl -s x";
		const finding = inspectRisk(scanShell(line).commands, line, { minCommands: 1, minChars: 1, minPrograms: 1 });
		if (finding === null) throw new Error("expected a risk finding");
		expect(riskReminder("bash", line, finding)).toContain(`\`\`\`\`sh\n${line}\n\`\`\`\``);
		const { trace, status } = tracedOutcome("maskedGrep");
		const masked = inspectMaskedFailure(trace, status) ?? [];
		expect(maskedFailureReminder("bash", "grep x | head", masked)).toContain("```sh\ngrep x | head\n```");
	});
});
