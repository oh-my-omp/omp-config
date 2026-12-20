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
	trip: z.number(),
	episodeWaitedMs: z.number(),
	episodeElapsedMs: z.number(),
	instruction: z.string(),
	delivery: z.enum(["interrupt", "elapsed"]),
});

export type WaitGuardMessageDetails = z.infer<typeof detailsSchema>;

export interface TripFacts {
	readonly waitedMs: number;
	readonly maxMs: number;
	readonly streakCalls: number;
	readonly trip: number;
	readonly episodeWaitedMs: number;
	readonly episodeElapsedMs: number;
}

export interface DirectiveParams extends TripFacts {
	readonly instruction: string;
	readonly isMain: boolean;
	readonly canBlockFollowUp: boolean;
}

function episodeLine(params: TripFacts): string {
	return `这是同一段等待中第 ${params.trip} 次触发 wait-guard：自这段等待的第一次 wait 起已过 ${formatWaitDuration(params.episodeElapsedMs)}，其中 wait 累计 ${formatWaitDuration(params.episodeWaitedMs)}。检查之后再 wait 只开启新的 ${formatWaitDuration(params.maxMs)} 窗口，这段累计不会清零；只有某次 wait 拿到已结清的结果、用户发来输入或会话重置时才清零。`;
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
	const escalation =
		params.trip <= 1
			? []
			: [
					`前 ${params.trip - 1} 次触发之后的检查都没有让这段等待结束，说明“看一眼状态、判断进展正常、继续 wait”行不通。禁止再这样做：`,
					"- 查清等待目标为什么还没完成、还差哪一步、还要多久；用消息催办或缩小范围（子代理与编排器：`swarm_message` 的 `check_in`/`wrap_up`，或写 `agent://<id>`），失控或卡死的用 `write proc://<id>/kill` 终止并改走其他路径。",
					"- 并行推进所有不依赖这个结果的工作，不让会话空等。",
					...(params.isMain ? ["- 用 `write out://` 告诉用户已经等了多久、卡在哪里、你做了什么处置，再决定是否继续等待。"] : []),
				];
	return [
		"<wait-guard>",
		...(params.trip <= 1 ? [] : [episodeLine(params)]),
		`连续 wait 已达到上限 ${limit}（本窗口累计 ${waited}，${callNote}）。wait 已被强制返回，无论第几次调用 wait，达到上限后都必须立即检查，不能无动于衷地继续死等。`,
		...escalation,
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
		...(params.trip <= 1 ? [] : [episodeLine(params)]),
		"性能过慢、网络异常、卡死都是故障：请先使用检查工具（如 `read proc://`、`read proc://<id>`、`read history://<id>`、查看日志或 `bash` 排查进程/网络/性能）确认并处置问题，拿到检查结果后再决定是否继续 wait。",
		`定制要求：${params.instruction}`,
	].join("\n");
}

const clean = (value: string): string => replaceTabs(sanitizeText(value));

export function renderWaitGuardMessage(message: CustomMessage<unknown>): JSXNode | undefined {
	const parsed = detailsSchema.safeParse(message.details);
	if (!parsed.success) return undefined;
	const { waitedMs, maxMs, streakCalls, trip, episodeWaitedMs, episodeElapsedMs, instruction } = parsed.data;
	const waited = formatWaitDuration(waitedMs);
	const limit = formatWaitDuration(maxMs);
	const head =
		trip <= 1
			? tr(
					`wait-guard: continuous wait hit ${limit} (${waited}, ${streakCalls} call${streakCalls === 1 ? "" : "s"}) — inspection required`,
					`wait-guard：连续 wait 已达上限 ${limit}（累计 ${waited}，连续 ${streakCalls} 次）— 必须检查`,
				)
			: tr(
					`wait-guard: trip ${trip} of one wait — ${formatWaitDuration(episodeElapsedMs)} since its first wait, ${formatWaitDuration(episodeWaitedMs)} spent in wait (${limit} per window) — act now`,
					`wait-guard：同一段等待第 ${trip} 次触发 — 自首次 wait 起已过 ${formatWaitDuration(episodeElapsedMs)}，wait 累计 ${formatWaitDuration(episodeWaitedMs)}（每窗口上限 ${limit}）— 必须处置`,
				);
	return jsx("section", {
		tone: "warning",
		head: [{ t: clean(head), s: "strong" }],
		children: jsx("md", { text: clean(instruction) }),
	});
}
