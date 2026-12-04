import { type CustomMessage, z } from "@oh-my-pi/pi-coding-agent";
import { type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { tr } from "../_shared/i18n.ts";
import type { InjectMode } from "../_shared/session-filter.ts";

const scoreSchema = z.object({ question: z.string(), p: z.number() });

const judgmentSchema = z.object({
	judge: z.string(),
	rule: z.string(),
	scores: z.array(scoreSchema),
	prompt: z.string(),
});

const detailsSchema = z.object({
	inject: z.enum(["system", "user"]),
	judgments: z.array(judgmentSchema),
	deliveryId: z.string().optional(),
});

export type Score = z.infer<typeof scoreSchema>;
export type TurnJudgment = z.infer<typeof judgmentSchema>;
export type PromptDetails = z.infer<typeof detailsSchema>;

export const scoreText = (scores: readonly Score[]): string => scores.map(({ question, p }) => `${question} ${p.toFixed(2)}`).join(" · ");

export function promptLine(judgment: { readonly judge: string; readonly rule: string; readonly scores: readonly Score[] }): string {
	const parts = scoreText(judgment.scores);
	return tr(
		`turn-judge ${judgment.judge}: when.${judgment.rule} (${parts})`,
		`turn-judge ${judgment.judge}：when.${judgment.rule}（${parts}）`,
	);
}

function injectLabel(inject: InjectMode): string {
	switch (inject) {
		case "system":
			return tr("injected as a system notice", "作为系统通知注入");
		case "user":
			return tr("injected as a user message", "作为用户消息注入");
		default: {
			const unreachable: never = inject;
			return unreachable;
		}
	}
}

const clean = (value: string): string => replaceTabs(sanitizeText(value));

function judgmentSection(judgment: TurnJudgment, inject: InjectMode, key: string): JSXNode {
	return jsx("section", {
		key,
		tone: "info",
		head: [
			{ t: clean(promptLine(judgment)), s: "strong" },
			{ t: ` · ${injectLabel(inject)}`, s: "muted" },
		],
		children: jsx("md", { text: clean(judgment.prompt) }),
	});
}

export function renderTurnJudgeMessage(message: CustomMessage<unknown>): JSXNode | undefined {
	const parsed = detailsSchema.safeParse(message.details);
	if (!parsed.success || parsed.data.judgments.length === 0) return undefined;
	const { inject, judgments } = parsed.data;
	const sections = judgments.map((judgment, index) => judgmentSection(judgment, inject, String(index)));
	return sections.length === 1 ? sections[0] : jsx("col", { children: sections });
}
