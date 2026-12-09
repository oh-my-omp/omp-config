import { describe, expect, test } from "bun:test";
import { isolateToolTopicsState, loadToolTopics } from "./tool-topics-host.ts";

isolateToolTopicsState();

describe("write-refusals-error and control-URI writes", () => {
	test("failed proc:// and agent:// writes inject nothing and keep help://write/refusals for a real refusal", async () => {
		const { fire } = loadToolTopics();
		const write = (path: string, text: string) => fire({ toolName: "write", isError: true, input: { path, content: "" }, text });
		expect(
			await write(
				"proc://ReviewPr674Body.PatchAndEvidenceValidity/kill",
				"Background job or service not found: ReviewPr674Body.PatchAndEvidenceValidity",
			),
		).toEqual([]);
		expect(await write("agent://ReviewPr674Body.BodyLine11VsEvidence", "agent:// messages require non-empty content.")).toEqual([]);
		expect(
			await write(
				"src/app.ts:10-20",
				"write target 'src/app.ts:10-20' ends with a read-tool selector ':10-20' and no such file exists — refusing to create a literal file by that name.",
			),
		).toEqual(["help://write/refusals"]);
	});

	test("an unknown or misspelled scheme is still a refused file write", async () => {
		const text = "Unknown URI-like write target 'porc://Job/kill'. Prefix the path with './' to write it as a filesystem path.";
		expect(
			await loadToolTopics().fire({ toolName: "write", isError: true, input: { path: "porc://Job/kill", content: "" }, text }),
		).toEqual(["help://write/refusals"]);
	});
});
