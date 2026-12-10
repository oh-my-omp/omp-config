import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "@oh-my-pi/pi-coding-agent";

export type ScriptedCall = { readonly name: string; readonly arguments: Readonly<Record<string, unknown>> };

export type ScriptedTurn = { readonly text: string; readonly calls?: readonly ScriptedCall[] };

export type RpcFrame = Readonly<Record<string, unknown>>;

const wireMessageSchema = z.object({
	role: z.string(),
	content: z.union([z.string(), z.array(z.object({ type: z.string(), text: z.string().optional() })), z.null()]).optional(),
});

const completionRequestSchema = z.object({
	model: z.string(),
	stream: z.boolean().optional(),
	messages: z.array(z.unknown()),
	tools: z.array(z.unknown()).optional(),
});

export type CompletionRequest = z.infer<typeof completionRequestSchema>;

export type ServedRequest = { readonly model: string; readonly scripted: boolean; readonly body: CompletionRequest };

export type WireMessage = { readonly role: string; readonly text: string };

export type OmpStep = { readonly prompt: string; readonly before?: () => void };

export type OmpRunSpec = {
	readonly cwd: string;
	readonly extensions: readonly string[];
	readonly script: readonly ScriptedTurn[];
	readonly steps: readonly OmpStep[];
	readonly timeoutMs: number;
};

export type OmpTrace = {
	readonly main: readonly ServedRequest[];
	readonly frames: readonly RpcFrame[];
	readonly completed: number;
	readonly exitCode: number | null;
	readonly stderr: string;
};

const PROVIDER = "scripted";
const MAIN = "main";
const AUX = "aux";
const EXIT_GRACE_MS = 5_000;
const OMP = join(import.meta.dir, "..", "node_modules", ".bin", "omp");

export function wireMessage(message: unknown): WireMessage {
	const parsed = wireMessageSchema.safeParse(message);
	if (!parsed.success) return { role: "unknown", text: "" };
	const { role, content } = parsed.data;
	if (typeof content === "string") return { role, text: content };
	return { role, text: (content ?? []).map((part) => part.text ?? "").join("\n") };
}

function chunk(delta: Readonly<Record<string, unknown>>, finish: string | null): Record<string, unknown> {
	return {
		id: "chatcmpl-trace",
		object: "chat.completion.chunk",
		created: 0,
		model: MAIN,
		choices: [{ index: 0, delta, finish_reason: finish }],
	};
}

function streamOf(turn: ScriptedTurn, callPrefix: string): string {
	const calls = turn.calls ?? [];
	const chunks = [chunk({ role: "assistant", content: "" }, null)];
	if (turn.text !== "") chunks.push(chunk({ content: turn.text }, null));
	for (const [index, call] of calls.entries()) {
		const toolCall = {
			index,
			id: `${callPrefix}_${index}`,
			type: "function",
			function: { name: call.name, arguments: JSON.stringify(call.arguments) },
		};
		chunks.push(chunk({ tool_calls: [toolCall] }, null));
	}
	const last = chunk({}, calls.length > 0 ? "tool_calls" : "stop");
	last.usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
	chunks.push(last);
	return `${chunks.map((part) => `data: ${JSON.stringify(part)}\n\n`).join("")}data: [DONE]\n\n`;
}

function completionOf(model: string): Record<string, unknown> {
	return {
		id: "chatcmpl-trace",
		object: "chat.completion",
		created: 0,
		model,
		choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	};
}

function startScriptedProvider(script: readonly ScriptedTurn[]): {
	readonly baseUrl: string;
	readonly requests: readonly ServedRequest[];
	stop(): void;
} {
	const queue = [...script];
	const requests: ServedRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/chat/completions")) {
				return new Response("not served by the scripted provider", { status: 404 });
			}
			const body = completionRequestSchema.parse(await request.json());
			const turn = body.model === MAIN ? queue.shift() : undefined;
			requests.push({ model: body.model, scripted: turn !== undefined, body });
			if (body.stream !== true) return Response.json(completionOf(body.model));
			return new Response(streamOf(turn ?? { text: "ok" }, `call_${requests.length}`), {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	return {
		baseUrl: `http://127.0.0.1:${server.port}/v1`,
		requests,
		stop: () => {
			server.stop(true);
		},
	};
}

function modelsConfig(baseUrl: string): Record<string, unknown> {
	const model = (id: string) => ({
		id,
		name: id,
		reasoning: false,
		input: ["text"],
		contextWindow: 200_000,
		maxTokens: 8_192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
	});
	return {
		providers: { [PROVIDER]: { baseUrl, api: "openai-completions", auth: "none", authHeader: false, models: [model(MAIN), model(AUX)] } },
	};
}

function frameReader(stdout: ReadableStream<Uint8Array>, frames: RpcFrame[], onFrame: () => void): Promise<void> {
	return (async () => {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const part of stdout) {
			buffer += decoder.decode(part, { stream: true });
			for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line === "") continue;
				const parsed: unknown = JSON.parse(line);
				if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
					frames.push(Object.fromEntries(Object.entries(parsed)));
			}
			onFrame();
		}
	})();
}

export async function traceOmp(spec: OmpRunSpec): Promise<OmpTrace> {
	const provider = startScriptedProvider(spec.script);
	const root = mkdtempSync("/tmp/omp-config-trace-");
	const home = join(root, "home");
	const agentDir = join(home, ".omp", "agent");
	const sessions = join(root, "sessions");
	for (const dir of [agentDir, sessions]) mkdirSync(dir, { recursive: true });
	const aux = `${PROVIDER}/${AUX}`;
	const config = {
		modelRoles: { default: aux, smol: aux, slow: aux, plan: aux, commit: aux, title: aux, task: aux },
		skills: { enabled: false },
		startup: { showSplash: false, setupWizard: false },
		async: { enabled: false },
	};
	writeFileSync(join(agentDir, "models.yml"), `${JSON.stringify(modelsConfig(provider.baseUrl), null, 2)}\n`);
	writeFileSync(join(agentDir, "config.yml"), `${JSON.stringify(config, null, 2)}\n`);
	const child = Bun.spawn(
		[
			process.execPath,
			OMP,
			"--mode",
			"rpc",
			"--no-extensions",
			...spec.extensions.flatMap((extension) => ["-e", extension]),
			"--no-title",
			"--session-dir",
			sessions,
			"--model",
			`${PROVIDER}/${MAIN}`,
		],
		{
			cwd: spec.cwd,
			env: { PATH: process.env.PATH ?? "", HOME: home, PI_CODING_AGENT_DIR: agentDir, OMOMP_LANG: "en" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const stderr = new Response(child.stderr).text();
	const frames: RpcFrame[] = [];
	const watchers = new Set<() => void>();
	const until = (test: () => boolean): Promise<boolean> => {
		if (test()) return Promise.resolve(true);
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => {
			watchers.delete(check);
			resolve(false);
		}, spec.timeoutMs);
		const check = (): void => {
			if (!test()) return;
			clearTimeout(timer);
			watchers.delete(check);
			resolve(true);
		};
		watchers.add(check);
		return promise;
	};
	const reader = frameReader(child.stdout, frames, () => {
		for (const watcher of [...watchers]) watcher();
	});
	const results = () => frames.filter((frame) => frame.type === "prompt_result").length;
	let completed = 0;
	try {
		if (await until(() => frames.some((frame) => frame.type === "ready"))) {
			for (const [index, step] of spec.steps.entries()) {
				step.before?.();
				child.stdin.write(`${JSON.stringify({ id: `trace-${index}`, type: "prompt", message: step.prompt })}\n`);
				child.stdin.flush();
				if (!(await until(() => results() > index))) break;
				completed = index + 1;
			}
		}
		child.stdin.end();
		const grace = Promise.withResolvers<null>();
		const timer = setTimeout(() => grace.resolve(null), EXIT_GRACE_MS);
		const exitCode = await Promise.race([child.exited, grace.promise]);
		clearTimeout(timer);
		if (exitCode === null) child.kill("SIGKILL");
		await reader;
		const main = provider.requests.filter((request) => request.model === MAIN);
		return { main, frames, completed, exitCode, stderr: await stderr };
	} finally {
		child.kill("SIGKILL");
		provider.stop();
		rmSync(root, { recursive: true, force: true });
	}
}
