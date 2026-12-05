import { type CustomMessage, type MessageRenderOptions, z } from "@oh-my-pi/pi-coding-agent";
import { type JSX, type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { tr } from "../_shared/i18n.ts";
import type { Digest } from "./days.ts";
import { headerLine, summaryLines } from "./render.ts";

export const START_MESSAGE_TYPE = "omomp-changelog-start";

const digestSchema = z.object({
	components: z.array(z.object({ name: z.string(), from: z.string(), to: z.string(), changes: z.number() })),
	dayCount: z.number(),
	changeCount: z.number(),
	categories: z.array(z.object({ category: z.string(), count: z.number() })),
});

const startSchema = z.union([
	z.object({ layout: z.literal("summary"), digest: digestSchema }),
	z.object({ layout: z.literal("expanded"), digest: digestSchema, markdown: z.string() }),
]);

export type StartDetails = z.infer<typeof startSchema>;
type DigestDetails = z.infer<typeof digestSchema>;

function unexpected(value: never): never {
	throw new Error(`Unexpected omomp-changelog layout: ${String(value)}`);
}

function node<K extends keyof JSX.IntrinsicElements>(kind: K, props: JSX.IntrinsicElements[K] & Parameters<typeof jsx>[1]): JSXNode {
	return jsx(kind, props);
}

const clean = (value: string): string => replaceTabs(sanitizeText(value));

export function digestDetails(digest: Digest): DigestDetails {
	return {
		components: digest.components.map((component) => ({ ...component })),
		dayCount: digest.dayCount,
		changeCount: digest.changeCount,
		categories: [...digest.categories.entries()].map(([category, count]) => ({ category, count })),
	};
}

const digestOf = (details: DigestDetails): Digest => ({
	...details,
	categories: new Map(details.categories.map(({ category, count }) => [category, count])),
});

export function startContent(details: StartDetails): string {
	const digest = digestOf(details.digest);
	switch (details.layout) {
		case "summary":
			return [headerLine(digest), ...summaryLines(digest)].join("\n");
		case "expanded":
			return [headerLine(digest), details.markdown].join("\n\n");
		default:
			return unexpected(details);
	}
}

function summaryBody(digest: Digest): JSXNode[] {
	const [breakdown] = summaryLines(digest);
	return [
		node("text", { key: "breakdown", tone: "muted", spans: [{ t: clean(breakdown ?? "") }], wrap: "word" }),
		node("list", {
			key: "components",
			children: digest.components.map((component) =>
				node("item", {
					key: component.name,
					label: clean(component.name),
					detail: clean(`${component.from} → ${component.to}`),
					value: tr(`${component.changes} ${component.changes === 1 ? "change" : "changes"}`, `${component.changes} 项变更`),
				}),
			),
		}),
	];
}

export function renderStartMessage(message: CustomMessage<unknown>, _options: MessageRenderOptions): JSXNode | undefined {
	const parsed = startSchema.safeParse(message.details);
	if (!parsed.success) return undefined;
	const details = parsed.data;
	const digest = digestOf(details.digest);
	const head = [{ t: headerLine(digest), s: "accent strong" }];
	switch (details.layout) {
		case "summary":
			return node("section", { tone: "info", head, children: summaryBody(digest) });
		case "expanded":
			return node("section", { tone: "info", head, children: node("md", { text: details.markdown }) });
		default:
			return unexpected(details);
	}
}
