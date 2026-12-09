import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent";
import { resolveChildren, type UiKind, type UiNode } from "@oh-my-pi/pi-tui";
import { countChanges, nestCategories, parseReleases } from "../agent/extensions/omomp-changelog/changelog.ts";
import { digestOf, entriesOf, groupDays, parseView } from "../agent/extensions/omomp-changelog/days.ts";
import {
	digestDetails,
	renderStartMessage,
	START_MESSAGE_TYPE,
	type StartDetails,
	startContent,
} from "../agent/extensions/omomp-changelog/entry.ts";
import type { Member } from "../agent/extensions/omomp-changelog/members.ts";
import { daysMarkdown, headerLine, summaryLines } from "../agent/extensions/omomp-changelog/render.ts";
import { type ChangelogLoad, classify, policyOf, settle, type Upgrade } from "../agent/extensions/omomp-changelog/settle.ts";

const LANGUAGE_BEFORE = process.env.OMOMP_LANG;

beforeAll(() => {
	process.env.OMOMP_LANG = "en";
});

afterAll(() => {
	if (LANGUAGE_BEFORE === undefined) delete process.env.OMOMP_LANG;
	else process.env.OMOMP_LANG = LANGUAGE_BEFORE;
});

const member = (name: string, version: string): Member => ({ name, version, changelogPath: `/x/${name}/CHANGELOG.md` });

const log = (...sections: string[]): string => ["# Changelog", "", "## [Unreleased]", "", ...sections].join("\n");

const loaded = (content: string): ChangelogLoad => ({ kind: "ok", releases: parseReleases(content) });

const FX_A = log(
	"## [0.3.0] - 2026-11-12",
	"",
	"### Changed",
	"",
	"- c1",
	"",
	"## [0.2.0] - 2026-11-11",
	"",
	"### Added",
	"",
	"- a1",
	"",
	"### Fixed",
	"",
	"- f1",
	"",
	"## [0.1.0] - 2026-11-09",
	"",
	"### Added",
	"",
	"- first",
);

describe("parseReleases", () => {
	test("reads versions and dates, skips Unreleased, keeps a missing date as null", () => {
		const releases = parseReleases(log("## [0.2.0] - 2026-11-11", "", "- x", "", "## 0.1.0", "", "- y"));
		expect(releases.map((release) => [release.text, release.date])).toEqual([
			["0.2.0", "2026-11-11"],
			["0.1.0", null],
		]);
		expect(releases[0]?.body).toBe("- x");
	});
});

describe("countChanges", () => {
	test("counts top-level items per category, not nested ones or fenced lines", () => {
		const counted = countChanges(
			["### Added", "", "- one", "  - nested", "- two", "", "### Fixed", "", "- three", "", "```", "- not a change", "```"].join("\n"),
		);
		expect(counted.count).toBe(3);
		expect([...counted.categories]).toEqual([
			["Added", 2],
			["Fixed", 1],
		]);
	});

	test("items above any heading count as Other", () => {
		expect([...countChanges("- loose").categories]).toEqual([["Other", 1]]);
	});
});

describe("classify", () => {
	const neverRead = (): ChangelogLoad => {
		throw new Error("changelog must not be read");
	};

	test("no marker, an unparseable marker and an unparseable version", () => {
		expect(classify(member("a", "0.1.0"), undefined, neverRead).kind).toBe("first-seen");
		expect(classify(member("a", "0.1.0"), "garbage", neverRead).kind).toBe("first-seen");
		expect(classify(member("a", "1.0.0-beta.1"), "0.1.0", neverRead).kind).toBe("unreadable");
	});

	test("equal versions do not read the changelog; a lower one is older", () => {
		expect(classify(member("a", "0.3.0"), "0.3.0", neverRead).kind).toBe("unchanged");
		expect(classify(member("a", "0.1.0"), "0.3.0", neverRead).kind).toBe("older");
	});

	test("a newer version takes exactly the sections in (marker, current]", () => {
		const verdict = classify(member("a", "0.2.0"), "0.1.0", () => loaded(FX_A));
		expect(verdict.kind === "newer" && verdict.releases.map((release) => release.text)).toEqual(["0.2.0"]);
		const both = classify(member("a", "0.3.0"), "0.1.0", () => loaded(FX_A));
		expect(both.kind === "newer" && both.releases.map((release) => release.text)).toEqual(["0.3.0", "0.2.0"]);
	});

	test("a missing section for the current version, an undated section and an unreadable file are unreadable", () => {
		expect(classify(member("a", "0.4.0"), "0.3.0", () => loaded(FX_A)).kind).toBe("unreadable");
		expect(classify(member("a", "0.2.0"), "0.1.0", () => loaded(log("## [0.2.0]", "", "- x"))).kind).toBe("unreadable");
		expect(classify(member("a", "0.2.0"), "0.1.0", () => ({ kind: "failed", reason: "ENOENT" })).kind).toBe("unreadable");
	});
});

describe("settle", () => {
	const a = member("a", "0.3.0");
	const b = member("b", "0.1.1");
	const newer = (m: Member, from: string) => classify(m, from, () => loaded(m === a ? FX_A : log("## [0.1.1] - 2026-11-11", "", "- f")));
	const marker = new Map([
		["a", "0.1.0"],
		["b", "0.1.0"],
		["gone", "9.9.9"],
	]);
	const verdicts = [
		["a", newer(a, "0.1.0")],
		["b", newer(b, "0.1.0")],
	] as const;

	test("show advances every shown member and drops entries of packages that are no longer members", () => {
		const settled = settle(verdicts, marker, policyOf(false, "summary"));
		expect([...settled.seen]).toEqual([
			["a", "0.3.0"],
			["b", "0.1.1"],
		]);
		expect(settled.upgrades.map((upgrade) => upgrade.name)).toEqual(["a", "b"]);
	});

	test("quiet keeps the marker and shows nothing; hidden advances without showing, also with quiet", () => {
		const quiet = settle(verdicts, marker, policyOf(true, "summary"));
		expect(quiet.seen.get("a")).toBe("0.1.0");
		expect(quiet.upgrades).toEqual([]);
		for (const hiddenQuiet of [true, false]) {
			const hidden = settle(verdicts, marker, policyOf(hiddenQuiet, "hidden"));
			expect(hidden.seen.get("a")).toBe("0.3.0");
			expect(hidden.upgrades).toEqual([]);
		}
	});

	test("first-seen is written under quiet; older and unreadable members keep their marker", () => {
		const fresh = member("c", "0.1.0");
		const old = member("d", "0.1.0");
		const broken = member("e", "0.5.0");
		const settled = settle(
			[
				["c", classify(fresh, undefined, () => loaded(""))],
				["d", classify(old, "0.2.0", () => loaded(""))],
				["e", classify(broken, "0.4.0", () => loaded(FX_A))],
			],
			new Map([
				["d", "0.2.0"],
				["e", "0.4.0"],
			]),
			policyOf(true, "summary"),
		);
		expect([...settled.seen]).toEqual([
			["c", "0.1.0"],
			["d", "0.2.0"],
			["e", "0.4.0"],
		]);
	});
});

describe("merged days", () => {
	const fxB = log("## [0.1.1] - 2026-11-11", "", "### Fixed", "", "- b1");

	function upgrade(name: string, to: string, from: string, content: string): Upgrade {
		const verdict = classify(member(name, to), from, () => loaded(content));
		if (verdict.kind !== "newer") throw new Error(`unexpected ${verdict.kind}`);
		return { name, from, to, releases: verdict.releases };
	}
	const upgrades = [upgrade("fx-b", "0.1.1", "0.1.0", fxB), upgrade("fx-a", "0.2.0", "0.1.0", FX_A)];

	test("the summary lists figures, ordered categories and one row per component", () => {
		const digest = digestOf(upgrades);
		expect(headerLine(digest)).toBe("omomp · 2 components · 1 release day · 3 changes");
		expect(summaryLines(digest)).toEqual([
			"1 added · 2 fixed · Use /omomp-changelog for details",
			"fx-a 0.1.0 → 0.2.0  2 changes",
			"fx-b 0.1.0 → 0.1.1  1 change",
		]);
	});

	test("days run newest first, packages by name within a day, and category headings nest under the component", () => {
		const days = groupDays(entriesOf([...upgrades, upgrade("fx-a", "0.3.0", "0.2.0", FX_A)]));
		expect(days.map((day) => [day.date, day.entries.map((entry) => `${entry.name}@${entry.release.text}`)])).toEqual([
			["2026-11-12", ["fx-a@0.3.0"]],
			["2026-11-11", ["fx-a@0.2.0", "fx-b@0.1.1"]],
		]);
		const markdown = daysMarkdown(days);
		expect(markdown.indexOf("## 2026-11-12")).toBeLessThan(markdown.indexOf("## 2026-11-11"));
		expect(markdown).toContain("### fx-a v0.3.0\n\n#### Changed\n\n- c1");
	});

	const startMessage = (details: unknown): CustomMessage<unknown> => ({
		role: "custom",
		customType: START_MESSAGE_TYPE,
		content: "x",
		display: true,
		details,
		attribution: "agent",
		excludeFromContext: true,
		timestamp: 1_700_000_000_000,
	});

	const nodesIn = (value: unknown): UiNode[] => resolveChildren(value)().flatMap((node) => [node, ...nodesIn(node.children())]);
	const ofKind = <K extends UiKind>(value: unknown, kind: K): UiNode<K>[] =>
		nodesIn(value).filter((node): node is UiNode<K> => node.kind === kind);

	const summary: StartDetails = { layout: "summary", digest: digestDetails(digestOf(upgrades)) };

	test("the startup entry is a section headed by the figures, with the breakdown and one list item per component", () => {
		const [section] = ofKind(renderStartMessage(startMessage(summary), { expanded: false }), "section");
		expect(section?.props().head).toEqual([{ t: "omomp · 2 components · 1 release day · 3 changes", s: "accent strong" }]);
		expect(ofKind(section, "text")[0]?.props().spans).toEqual([{ t: "1 added · 2 fixed · Use /omomp-changelog for details" }]);
		expect(ofKind(section, "item").map((item) => [item.props().label, item.props().detail, item.props().value])).toEqual([
			["fx-a", "0.1.0 → 0.2.0", "2 changes"],
			["fx-b", "0.1.0 → 0.1.1", "1 change"],
		]);
	});

	test("the expanded entry carries the release days as Markdown under the same head", () => {
		const markdown = daysMarkdown(groupDays(entriesOf(upgrades)));
		const expanded: StartDetails = { layout: "expanded", digest: summary.digest, markdown };
		const [section] = ofKind(renderStartMessage(startMessage(expanded), { expanded: false }), "section");
		expect(ofKind(section, "md")[0]?.props().text).toBe(markdown);
		expect(startContent(expanded)).toBe(`omomp · 2 components · 1 release day · 3 changes\n\n${markdown}`);
	});

	test("the entry's stored text is the summary, and labels follow the omomp language at render time", () => {
		expect(startContent(summary)).toBe(
			[
				"omomp · 2 components · 1 release day · 3 changes",
				"1 added · 2 fixed · Use /omomp-changelog for details",
				"fx-a 0.1.0 → 0.2.0  2 changes",
				"fx-b 0.1.0 → 0.1.1  1 change",
			].join("\n"),
		);
		process.env.OMOMP_LANG = "zh";
		try {
			const [section] = ofKind(renderStartMessage(startMessage(summary), { expanded: false }), "section");
			expect(section?.props().head).toEqual([{ t: "omomp · 2 个组件 · 1 个发布日 · 3 项变更", s: "accent strong" }]);
			expect(ofKind(section, "item")[0]?.props().value).toBe("2 项变更");
		} finally {
			process.env.OMOMP_LANG = "en";
		}
	});

	test("an entry whose details do not match keeps the host's default card", () => {
		expect(renderStartMessage(startMessage({ layout: "summary" }), { expanded: false })).toBeUndefined();
	});
});

describe("parseView", () => {
	test("defaults, last, full, and everything else is usage", () => {
		expect(parseView("")).toEqual({ kind: "days", count: 3 });
		expect(parseView(" LAST ")).toEqual({ kind: "days", count: 1 });
		expect(parseView("last 2")).toEqual({ kind: "days", count: 2 });
		expect(parseView("full")).toEqual({ kind: "full" });
		for (const bad of ["bogus", "last 0", "last x", "full 2"]) expect(parseView(bad)).toEqual({ kind: "usage" });
	});
});

describe("nestCategories", () => {
	test("leaves headings inside code fences alone", () => {
		expect(nestCategories(["### Added", "```", "### not a heading", "```"].join("\n"))).toBe(
			["#### Added", "```", "### not a heading", "```"].join("\n"),
		);
	});
});
