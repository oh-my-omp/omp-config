import { type CustomMessage, z } from "@oh-my-pi/pi-coding-agent";
import { type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { tr } from "../_shared/i18n.ts";

export const WAIT_GUARD_MESSAGE_TYPE = "omp-config/wait-guard";

const detailsSchema = z.object({
	waitedMs: z.number(),
	maxMs: z.number(),
	streakCalls: z.number(),
	instruction: z.string(),
	delivery: z.enum(["interrupt", "elapsed"]),
});

export type WaitGuardMessageDetails = z.infer<typeof detailsSchema>;

export interface DirectiveParams {
	readonly waitedMs: number;
	readonly maxMs: number;
	readonly streakCalls: number;
	readonly instruction: string;
	readonly isMain: boolean;
	readonly canBlockFollowUp: boolean;
}

export function formatWaitDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.round(ms / 1000));
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) {
		if (minutes > 0 && seconds > 0) return `${hours}h${minutes}m${seconds}s`;
		if (minutes > 0) return `${hours}h${minutes}m`;
		if (seconds > 0) return `${hours}h${seconds}s`;
		return `${hours}h`;
	}
	return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`;
}

export function buildInspectDirective(params: DirectiveParams): string {
	const waited = formatWaitDuration(params.waitedMs);
	const limit = formatWaitDuration(params.maxMs);
	const callNote = params.streakCalls <= 1 ? "第 1 次 wait 调用即达到上限" : `已连续 ${params.streakCalls} 次调用 wait 累计达到上限`;
	const mainLine = params.isMain
		? "- 禁止在未检查的情况下直接结束本轮（End your turn）把会话挂起干等。"
		: "- 禁止在未检查的情况下直接再次调用 `wait` 继续干等。";
	const gateLine = params.canBlockFollowUp
		? "- 在你执行至少一次实质检查/处置工具（如 `read`、`bash`、`write`、`eval` 等，不含 `wait`/`todo`/`think`）并读到结果前，后续 `wait` 调用会被拦截。"
		: "";
	return [
		"<wait-guard>",
		`连续 wait 已达到上限 ${limit}（本次累计 ${waited}，${callNote}）。wait 已被强制返回，无论第几次调用 wait，达到上限后都必须立即检查，不能无动于衷地继续死等。`,
		"性能过慢、网络异常、进程或子代理卡死都属于故障，不得当作正常等待继续拖延：",
		"- 立即调用检查工具核实当前等待目标的真实状态：例如 `read proc://`、`read proc://<id>`、`read history://<id>`、读取日志文件，或用 `bash` 检查进程存活/CPU/IO/网络连通性与响应延迟。",
		"- 明确诊断是否存在性能过慢、网络故障或卡死；确认异常时必须采取处置（修复、重试、通知子代理或 `write proc://<id>/kill` 终止卡死任务），只有在证据表明推进正常且无故障时才继续等待。",
		mainLine,
		...(gateLine === "" ? [] : [gateLine]),
		`定制要求：${params.instruction}`,
		"</wait-guard>",
	].join("\n");
}

export function buildBlockReason(params: Omit<DirectiveParams, "isMain" | "canBlockFollowUp">): string {
	const waited = formatWaitDuration(params.waitedMs);
	const limit = formatWaitDuration(params.maxMs);
	return [
		`wait-guard: 连续 wait 已达到上限 ${limit}（累计 ${waited}，连续 ${params.streakCalls} 次），当前禁止直接再次调用 wait。`,
		"性能过慢、网络异常、卡死都是故障：请先使用检查工具（如 `read proc://`、`read proc://<id>`、`read history://<id>`、查看日志或 `bash` 排查进程/网络/性能）确认并处置问题，拿到检查结果后再决定是否继续 wait。",
		`定制要求：${params.instruction}`,
	].join("\n");
}

const clean = (value: string): string => replaceTabs(sanitizeText(value));

export function renderWaitGuardMessage(message: CustomMessage<unknown>): JSXNode | undefined {
	const parsed = detailsSchema.safeParse(message.details);
	if (!parsed.success) return undefined;
	const { waitedMs, maxMs, streakCalls, instruction } = parsed.data;
	const waited = formatWaitDuration(waitedMs);
	const limit = formatWaitDuration(maxMs);
	const head = tr(
		`wait-guard: continuous wait hit ${limit} (${waited}, ${streakCalls} call${streakCalls === 1 ? "" : "s"}) — inspection required`,
		`wait-guard：连续 wait 已达上限 ${limit}（累计 ${waited}，连续 ${streakCalls} 次）— 必须检查`,
	);
	return jsx("section", {
		tone: "warning",
		head: [{ t: clean(head), s: "strong" }],
		children: jsx("md", { text: clean(instruction) }),
	});
}
