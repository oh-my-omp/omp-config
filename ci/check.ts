#!/usr/bin/env bun

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { encodeResponse, encodeStream, formatError, type ParsedRequest, parseRequest } from "@oh-my-pi/pi-ai/providers/openai-chat-server";
import type { logger } from "@oh-my-pi/pi-utils";

const REPO = resolve(import.meta.dir, "..");
const OMP_VERSION = process.env.OMP_VERSION?.trim() || "latest";
const FREE_PROVIDER = "ci-free";
const FREE_MODEL = process.env.CI_FREE_MODEL?.trim() || "nvidia/nemotron-3-ultra-550b-a55b:free";
const FREE_BASE_URL = process.env.CI_FREE_BASE_URL?.trim() || "https://api.kilo.ai/api/gateway";
const LIVE_FLAG = "--live";
const INSTALL_TIMEOUT_MS = 600_000;
const SESSION_TIMEOUT_MS = 300_000;
const PROMPT = "Reply with exactly: OK";
const PROMPT_REPLY = "OK";
const JUDGMENT_LABEL = /Answer with exactly one (?:of|level number): `([^`]+)`/;
const JUDGMENT_YES_NO = "Answer one word: YES if so; NO otherwise.";
const THINKING_LEVELS: Record<string, true> = {
	off: true,
	minimal: true,
	low: true,
	medium: true,
	high: true,
	xhigh: true,
	max: true,
	auto: true,
	inherit: true,
};

const HOST_LOG_WARNINGS: readonly { readonly match: (record: LogRecord) => boolean; readonly reason: string }[] = [
	{
		match: (r) => /model discovery failed/i.test(r.message) && /\/\/(127\.0\.0\.1|localhost)[:/]/.test(String(r.url ?? "")),
		reason: "no local model server (ollama, llama.cpp, LM Studio) on the CI host",
	},
	{
		match: (r) => r.message.startsWith("Failed to acquire power assertion"),
		reason: "no D-Bus system bus on the CI host",
	},
];

type Mode = { readonly kind: "local" } | { readonly kind: "live" };

type Phase = "arguments" | "install" | "apply" | "full session" | "light session" | "omp log" | "model server";

type Diagnostic = { readonly kind: "environment" | "config" | "provider"; readonly phase: Phase; readonly text: string };

type Finding = { readonly hash: string; readonly kind: Diagnostic["kind"]; readonly text: string; readonly phases: Map<Phase, number> };

type ModelRef = { readonly provider: string; readonly id: string };

type LogRecord = { readonly level: logger.LogLevel; readonly message: string; readonly [field: string]: unknown };

type ScriptedReply = { readonly subject: string; readonly reply: string };

type ServedRequest =
	| ({ readonly kind: "answered"; readonly provider: string; readonly model: string; readonly stream: boolean } & ScriptedReply)
	| { readonly kind: "forwarded"; readonly provider: string; readonly model: string; readonly status: number }
	| { readonly kind: "rejected"; readonly provider: string; readonly reason: string }
	| { readonly kind: "listed"; readonly provider: string; readonly models: number }
	| { readonly kind: "unserved"; readonly method: string; readonly path: string };

type Catalog = Map<string, readonly string[]>;

type ApplyReport = {
	readonly written: readonly string[];
	readonly errors: readonly string[];
	readonly pluginErrors: readonly string[];
	readonly pluginsInstalled: readonly string[];
	readonly pluginsMissing: readonly string[];
};

type Mapping = Record<string, unknown>;

function isMapping(value: unknown): value is Mapping {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lines(text: string): string[] {
	return text
		.split("\n")
		.map((line) => line.trimEnd())
		.filter((line) => line.trim() !== "");
}

function failureKind(mode: Mode, providerFailure: boolean): Diagnostic["kind"] {
	switch (mode.kind) {
		case "local":
			return "config";
		case "live":
			return providerFailure ? "provider" : "config";
		default: {
			const unreachable: never = mode;
			return unreachable;
		}
	}
}

function run(command: readonly string[], env: Record<string, string>, cwd: string, timeoutMs: number) {
	const [program, ...args] = command;
	if (program === undefined) throw new Error("run: empty command");
	const result = spawnSync(program, args, {
		env,
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: timeoutMs,
		maxBuffer: 256 * 1024 * 1024,
	});
	const failure = result.error ? result.error.message : undefined;
	return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", failure };
}

type IsolatedEnv = { readonly HOME: string; readonly PI_CODING_AGENT_DIR: string; readonly [name: string]: string };

function isolatedEnv(root: string): IsolatedEnv {
	const home = join(root, "home");
	const bunInstall = join(root, "bun");
	for (const dir of [home, join(root, "tmp"), join(root, "work")]) mkdirSync(dir, { recursive: true });
	return {
		HOME: home,
		PI_CODING_AGENT_DIR: join(home, ".omp", "agent"),
		BUN_INSTALL: bunInstall,
		PATH: [join(bunInstall, "bin"), dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
		TMPDIR: join(root, "tmp"),
		XDG_CONFIG_HOME: join(home, ".config"),
		XDG_CACHE_HOME: join(home, ".cache"),
		XDG_DATA_HOME: join(home, ".local", "share"),
		LANG: "C.UTF-8",
		TERM: "dumb",
		NO_COLOR: "1",
		OMP_SKIP_SETUP: "1",
	};
}

function parseSelector(raw: string): ModelRef | undefined {
	const selector = raw.trim();
	const colon = selector.lastIndexOf(":");
	const bare = colon > 0 && THINKING_LEVELS[selector.slice(colon + 1)] ? selector.slice(0, colon) : selector;
	const slash = bare.indexOf("/");
	return slash > 0 ? { provider: bare.slice(0, slash), id: bare.slice(slash + 1) } : undefined;
}

function configuredModels(): ModelRef[] {
	const selectors: string[] = [];
	const config: unknown = Bun.YAML.parse(readFileSync(join(REPO, "agent/config.yml"), "utf8"));
	const overrides =
		isMapping(config) && isMapping(config.task) && isMapping(config.task.agentModelOverrides) ? config.task.agentModelOverrides : {};
	for (const chain of Object.values(overrides)) if (typeof chain === "string") selectors.push(...chain.split(","));
	const refs = new Map<string, ModelRef>();
	for (const selector of selectors) {
		const ref = parseSelector(selector);
		if (ref) refs.set(`${ref.provider}/${ref.id}`, ref);
	}
	return [...refs.values()];
}

function modelEntry(id: string): Mapping {
	return {
		id,
		name: id,
		api: "openai-completions",
		reasoning: false,
		input: ["text"],
		contextWindow: 1_000_000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
	};
}

function freeBaseUrl(mode: Mode, port: number): string {
	switch (mode.kind) {
		case "local":
			return `http://127.0.0.1:${port}/${FREE_PROVIDER}/v1`;
		case "live":
			return FREE_BASE_URL;
		default: {
			const unreachable: never = mode;
			return unreachable;
		}
	}
}

function modelsYaml(mode: Mode, catalog: Catalog, port: number): string {
	const providers = Object.fromEntries(
		[...catalog].map(([provider, ids]) => [
			provider,
			{
				baseUrl: provider === FREE_PROVIDER ? freeBaseUrl(mode, port) : `http://127.0.0.1:${port}/${provider}/v1`,
				api: "openai-completions",
				auth: "none",
				authHeader: false,
				models: ids.map(modelEntry),
			},
		]),
	);
	return Bun.YAML.stringify({ providers }, null, 2);
}

function scriptedReply(context: Context): ScriptedReply {
	const prompts = context.messages.flatMap((message) => {
		if (message.role !== "user" && message.role !== "developer") return [];
		const { content } = message;
		return [typeof content === "string" ? content : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")];
	});
	const last = prompts.at(-1) ?? "";
	const label = JUDGMENT_LABEL.exec(last)?.[1];
	if (label !== undefined) return { subject: "a judgment question", reply: label };
	if (last.includes(JUDGMENT_YES_NO)) return { subject: "a judgment question", reply: "NO" };
	if (prompts.some((text) => text.includes(PROMPT))) return { subject: "the check prompt", reply: PROMPT_REPLY };
	const first = last.split("\n", 1)[0] ?? "";
	return { subject: JSON.stringify(first.length > 80 ? `${first.slice(0, 80)}…` : first), reply: PROMPT_REPLY };
}

async function answerLocally(provider: string, body: Mapping, request: Request, served: ServedRequest[]): Promise<Response> {
	let parsed: ParsedRequest;
	try {
		parsed = parseRequest(body, request.headers);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		served.push({ kind: "rejected", provider, reason });
		return formatError(400, "invalid_request_error", reason);
	}
	const scripted = scriptedReply(parsed.context);
	served.push({ kind: "answered", provider, model: parsed.modelId, stream: parsed.stream, ...scripted });
	const model = createMockModel({ id: parsed.modelId, provider, handler: { content: [scripted.reply] } });
	const events = model.stream(model, parsed.context);
	if (parsed.stream)
		return new Response(encodeStream(events, parsed.modelId, parsed.options), {
			headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
		});
	return Response.json(encodeResponse(await events.result(), parsed.modelId));
}

async function forwardLive(provider: string, body: Mapping, request: Request, served: ServedRequest[]): Promise<Response> {
	const upstream = await fetch(`${FREE_BASE_URL}/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json", accept: request.headers.get("accept") ?? "text/event-stream" },
		body: JSON.stringify({ ...body, model: FREE_MODEL }),
	});
	served.push({ kind: "forwarded", provider, model: String(body.model), status: upstream.status });
	return new Response(upstream.body, {
		status: upstream.status,
		headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" },
	});
}

function startModelServer(mode: Mode, catalog: Catalog, served: ServedRequest[]) {
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			const [, provider, endpoint] = /^\/([^/]+)\/v1\/(chat\/completions|models)$/.exec(path) ?? [];
			const listed = provider === undefined ? undefined : catalog.get(provider);
			if (request.method === "GET" && endpoint === "models" && provider !== undefined && listed !== undefined) {
				served.push({ kind: "listed", provider, models: listed.length });
				return Response.json({
					object: "list",
					data: listed.map((id) => ({ id, object: "model", created: 0, owned_by: "omp-config-check" })),
				});
			}
			if (request.method !== "POST" || endpoint !== "chat/completions" || provider === undefined) {
				served.push({ kind: "unserved", method: request.method, path });
				return formatError(404, "not_found_error", "not served by the omp-config check's model server");
			}
			const body: unknown = await request.json().catch(() => undefined);
			if (!isMapping(body)) {
				served.push({ kind: "rejected", provider, reason: "request body is not a JSON object" });
				return formatError(400, "invalid_request_error", "request body is not a JSON object");
			}
			switch (mode.kind) {
				case "local":
					return answerLocally(provider, body, request, served);
				case "live":
					return forwardLive(provider, body, request, served);
				default: {
					const unreachable: never = mode;
					return unreachable;
				}
			}
		},
	});
}

function servedDiagnostics(mode: Mode, served: readonly ServedRequest[], out: Diagnostic[]): void {
	for (const request of served) {
		switch (request.kind) {
			case "answered":
			case "listed":
			case "unserved":
				break;
			case "forwarded":
				if (request.status >= 400)
					out.push({
						kind: failureKind(mode, true),
						phase: "model server",
						text: `${request.provider}/${request.model} → HTTP ${request.status}`,
					});
				break;
			case "rejected":
				out.push({ kind: "config", phase: "model server", text: `${request.provider} chat request rejected: ${request.reason}` });
				break;
			default: {
				const unreachable: never = request;
				throw new Error(`Unexpected served request: ${String(unreachable)}`);
			}
		}
	}
}

function servedLog(served: readonly ServedRequest[]): string[] {
	return served.map((request) => {
		switch (request.kind) {
			case "answered":
				return `${request.provider}/${request.model} (${request.stream ? "stream" : "json"}): ${request.subject} answered ${JSON.stringify(request.reply)}`;
			case "forwarded":
				return `${request.provider}/${request.model}: forwarded to ${FREE_BASE_URL} as ${FREE_MODEL} → HTTP ${request.status}`;
			case "rejected":
				return `${request.provider}: rejected (${request.reason})`;
			case "listed":
				return `GET /${request.provider}/v1/models: listed ${request.models} model${request.models === 1 ? "" : "s"}`;
			case "unserved":
				return `${request.method} ${request.path}: not served (HTTP 404)`;
			default: {
				const unreachable: never = request;
				return unreachable;
			}
		}
	});
}

function installOmp(env: Record<string, string>, cwd: string, out: Diagnostic[]): string | undefined {
	const install = run(["bun", "install", "-g", `@oh-my-pi/pi-coding-agent@${OMP_VERSION}`], env, cwd, INSTALL_TIMEOUT_MS);
	if (install.code !== 0) {
		out.push({
			kind: "environment",
			phase: "install",
			text: `bun install -g @oh-my-pi/pi-coding-agent@${OMP_VERSION} exited ${install.code}: ${install.failure ?? install.stderr.trim()}`,
		});
		return undefined;
	}
	const version = run(["omp", "--version"], env, cwd, 60_000);
	if (version.code !== 0) {
		out.push({
			kind: "environment",
			phase: "install",
			text: `omp --version exited ${version.code}: ${version.failure ?? version.stderr.trim()}`,
		});
		return undefined;
	}
	return version.stdout.trim();
}

function applyConfig(env: IsolatedEnv, cwd: string, out: Diagnostic[]): ApplyReport | undefined {
	const apply = run(
		[
			"bun",
			join(REPO, "agent/extensions/omp-config-autoupdate/omp-config-update.ts"),
			"apply",
			"--source",
			REPO,
			"--agent-dir",
			env.PI_CODING_AGENT_DIR,
			"--json",
		],
		env,
		cwd,
		INSTALL_TIMEOUT_MS,
	);
	for (const line of lines(apply.stderr)) out.push({ kind: "config", phase: "apply", text: line });
	const last = lines(apply.stdout).at(-1);
	let parsed: unknown;
	try {
		parsed = last === undefined ? undefined : JSON.parse(last);
	} catch {
		parsed = undefined;
	}
	const report = isApplyReport(parsed) ? parsed : undefined;
	if (!report) {
		out.push({
			kind: "config",
			phase: "apply",
			text: `updater exited ${apply.code} without a JSON report${apply.failure ? `: ${apply.failure}` : ""}`,
		});
		return undefined;
	}
	for (const error of [...report.errors, ...report.pluginErrors]) out.push({ kind: "config", phase: "apply", text: error });
	for (const spec of report.pluginsMissing) out.push({ kind: "config", phase: "apply", text: `plugin not installed: ${spec}` });
	if (apply.code !== 0 && report.errors.length + report.pluginErrors.length === 0)
		out.push({ kind: "config", phase: "apply", text: `updater exited ${apply.code}` });
	return report;
}

function isStringArray(value: unknown): value is readonly string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isApplyReport(value: unknown): value is ApplyReport {
	return (
		isMapping(value) &&
		isStringArray(value.written) &&
		isStringArray(value.errors) &&
		isStringArray(value.pluginErrors) &&
		isStringArray(value.pluginsInstalled) &&
		isStringArray(value.pluginsMissing)
	);
}

const PROVIDER_FAILURE =
	/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up|network|rate limit|\b(?:408|429|5\d\d)\b/i;

function isProviderFailure(message: Mapping): boolean {
	const status = message.errorStatus;
	if (typeof status === "number" && (status === 408 || status === 429 || status >= 500)) return true;
	return PROVIDER_FAILURE.test(String(message.errorMessage ?? ""));
}

async function runSession(
	mode: Mode,
	phase: Phase,
	command: readonly string[],
	env: Record<string, string>,
	cwd: string,
	out: Diagnostic[],
): Promise<void> {
	const proc = Bun.spawn([...command], { env, cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	const stderr = new Response(proc.stderr).text();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		proc.kill("SIGKILL");
	}, SESSION_TIMEOUT_MS);
	const events: Mapping[] = [];
	let promptSent = false;
	let promptDone = false;
	let buffer = "";
	const decoder = new TextDecoder();
	const handle = (line: string): void => {
		let event: unknown;
		try {
			event = JSON.parse(line);
		} catch {
			out.push({ kind: "config", phase, text: `non-JSON line on the RPC stdout: ${line}` });
			return;
		}
		if (!isMapping(event)) return;
		events.push(event);
		if (!promptSent && event.type === "ready") {
			proc.stdin.write(`${JSON.stringify({ id: "ci", type: "prompt", message: PROMPT })}\n`);
			proc.stdin.flush();
			promptSent = true;
			return;
		}
		const rejected = event.type === "response" && event.id === "ci" && event.success === false;
		if (!promptDone && (rejected || (event.type === "prompt_result" && event.id === "ci"))) {
			promptDone = true;
			proc.stdin.end();
		}
	};
	for await (const chunk of proc.stdout) {
		buffer += decoder.decode(chunk, { stream: true });
		for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
			const line = buffer.slice(0, newline).trim();
			buffer = buffer.slice(newline + 1);
			if (line !== "") handle(line);
		}
	}
	if (buffer.trim() !== "") handle(buffer.trim());
	const code = await proc.exited;
	clearTimeout(timer);

	for (const line of lines(await stderr)) out.push({ kind: "config", phase, text: line });
	if (timedOut) out.push({ kind: "config", phase, text: `session did not finish within ${SESSION_TIMEOUT_MS / 1000} s` });
	if (!promptSent) out.push({ kind: "config", phase, text: "omp exited before the RPC ready frame" });
	const replies = events.flatMap((event) =>
		event.type === "message_end" && isMapping(event.message) && event.message.role === "assistant" ? [event.message] : [],
	);
	const failedReplies = replies.filter((reply) => reply.stopReason === "error" || reply.stopReason === "aborted");
	const fallout = failureKind(mode, failedReplies.length > 0 && failedReplies.every(isProviderFailure));
	for (const event of events) {
		if (event.type === "extension_error")
			out.push({ kind: "config", phase, text: `extension_error in ${event.extensionPath} during ${event.event}: ${event.error}` });
		if (event.type === "response" && event.id === "ci" && event.success === false)
			out.push({ kind: "config", phase, text: `prompt rejected: ${event.error}` });
		if (event.type === "prompt_result" && event.id === "ci" && event.status !== "completed")
			out.push({ kind: fallout, phase, text: `prompt ended with status ${event.status}` });
	}
	for (const reply of failedReplies) {
		const text = `${reply.provider}/${reply.model} reply ${reply.stopReason}${reply.errorStatus ? ` (HTTP ${reply.errorStatus})` : ""}: ${reply.errorMessage}`;
		out.push({ kind: failureKind(mode, isProviderFailure(reply)), phase, text });
	}
	for (const reply of replies) {
		if (!failedReplies.includes(reply) && (reply.provider !== FREE_PROVIDER || reply.model !== FREE_MODEL)) {
			out.push({ kind: "config", phase, text: `reply came from ${reply.provider}/${reply.model}, not ${FREE_PROVIDER}/${FREE_MODEL}` });
		}
	}
	if (promptSent && !timedOut && replies.length === 0) out.push({ kind: "config", phase, text: "no assistant reply" });
	if (code !== 0 && !timedOut) out.push({ kind: fallout, phase, text: `omp exited ${code}` });
}

function logRecordOf(value: unknown): LogRecord | undefined {
	if (!isMapping(value) || typeof value.message !== "string") return undefined;
	if (value.level !== "warn" && value.level !== "error") return undefined;
	return { ...value, level: value.level, message: value.message };
}

function readLogs(mode: Mode, home: string, out: Diagnostic[], ignored: string[]): void {
	const dir = join(home, ".omp", "logs");
	if (!existsSync(dir)) return;
	for (const name of readdirSync(dir)
		.filter((file) => file.endsWith(".log"))
		.sort()) {
		for (const line of lines(readFileSync(join(dir, name), "utf8"))) {
			let record: unknown;
			try {
				record = JSON.parse(line);
			} catch {
				continue;
			}
			const entry = logRecordOf(record);
			if (entry === undefined) continue;
			const { timestamp: _t, pid: _p, level, message, ...context } = entry;
			const keys = Object.keys(context);
			const text =
				keys.length === 2 && typeof context.path === "string" && typeof context.error === "string"
					? `${message} ${context.path}: ${context.error}`
					: `${message}${keys.length ? ` ${JSON.stringify(context)}` : ""}`;
			const host = level === "warn" ? HOST_LOG_WARNINGS.find((rule) => rule.match(entry)) : undefined;
			if (host) ignored.push(`${text} — ${host.reason}`);
			else
				out.push({
					kind: failureKind(mode, PROVIDER_FAILURE.test(`${entry.error ?? ""} ${entry.errorMessage ?? ""}`)),
					phase: "omp log",
					text,
				});
		}
	}
}

function normalizer(root: string, home: string): (text: string) => string {
	// Real paths first: on macOS /private/var/… contains /var/… and must be replaced before it.
	const prefixes: [string, string][] = [
		[realpathSync(home), "~"],
		[home, "~"],
		[realpathSync(root), "<tmp>"],
		[root, "<tmp>"],
	];
	return (text) => prefixes.reduce((current, [path, label]) => current.replaceAll(path, label), text).replace(/\?mtime=\d+/g, "");
}

function findings(diagnostics: readonly Diagnostic[], normalize: (text: string) => string): Finding[] {
	const byHash = new Map<string, Finding>();
	for (const d of diagnostics) {
		const text = normalize(d.text);
		const hash = createHash("sha256").update(`${d.kind}\0${text}`).digest("hex").slice(0, 12);
		const finding = byHash.get(hash) ?? { hash, kind: d.kind, text, phases: new Map<Phase, number>() };
		finding.phases.set(d.phase, (finding.phases.get(d.phase) ?? 0) + 1);
		byHash.set(hash, finding);
	}
	for (const cut of [...byHash.values()].filter((f) => f.text.endsWith("…"))) {
		const prefix = cut.text.slice(0, -1).replace(/\/[^\s'"]*$/, "");
		const candidates = [...byHash.values()].filter((f) => f !== cut && f.kind === cut.kind && f.text.startsWith(prefix));
		const full = candidates[0];
		if (candidates.length !== 1 || full === undefined) continue;
		for (const [phase, count] of cut.phases) full.phases.set(phase, (full.phases.get(phase) ?? 0) + count);
		byHash.delete(cut.hash);
	}
	return [...byHash.values()];
}

function report(
	facts: readonly string[],
	diagnostics: readonly Diagnostic[],
	ignored: readonly string[],
	served: readonly string[],
	normalize: (text: string) => string,
): number {
	const failed = diagnostics.some((d) => d.kind !== "provider");
	const providerOnly = !failed && diagnostics.length > 0;
	const verdict = failed
		? "FAIL: configuration or environment diagnostics"
		: providerOnly
			? "FAIL: free model provider unavailable; configuration not verified"
			: "PASS: no diagnostics";
	const distinct = findings(diagnostics, normalize);
	const ignoredCounts = new Map<string, number>();
	for (const text of ignored.map(normalize)) ignoredCounts.set(text, (ignoredCounts.get(text) ?? 0) + 1);
	const code = (text: string): string => `\`${text.replaceAll("`", "'")}\``;
	const markdown = [
		"# omp-config check",
		"",
		...facts.map((fact) => `- ${fact}`),
		"",
		`## ${verdict}`,
		"",
		...(distinct.length
			? distinct.map(
					(f) =>
						`- \`${f.hash}\` **${f.kind}** — ${[...f.phases].map(([phase, count]) => `${phase} ×${count}`).join(", ")}: ${code(f.text)}`,
				)
			: ["- none"]),
		...(ignoredCounts.size
			? [
					"",
					"## Host-environment log warnings (not counted)",
					"",
					...[...ignoredCounts].map(([text, count]) => `- ×${count} ${code(text)}`),
				]
			: []),
		...(served.length ? ["", "## Model server requests", "", ...served.map((line) => `- ${code(normalize(line))}`)] : []),
		"",
	].join("\n");
	process.stdout.write(markdown);
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
	if (process.env.GITHUB_ACTIONS === "true") {
		for (const f of distinct)
			process.stdout.write(
				`::error title=${f.hash} (${f.kind})::${f.text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}\n`,
			);
	}
	return failed ? 1 : providerOnly ? 2 : 0;
}

function modeFact(mode: Mode, port: number): string {
	switch (mode.kind) {
		case "local":
			return `mode: local; every model request is answered by the check's scripted model server at 127.0.0.1:${port} (\`${LIVE_FLAG}\` or CI_LIVE_MODEL=1 for the live free model)`;
		case "live":
			return `mode: live; the free model is called at ${FREE_BASE_URL}`;
		default: {
			const unreachable: never = mode;
			return unreachable;
		}
	}
}

async function main(): Promise<number> {
	const args = process.argv.slice(2);
	const mode: Mode = args.includes(LIVE_FLAG) || process.env.CI_LIVE_MODEL?.trim() === "1" ? { kind: "live" } : { kind: "local" };
	const root = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "omp-config-check-"));
	const env = isolatedEnv(root);
	const normalize = normalizer(root, env.HOME);
	const work = join(root, "work");
	const diagnostics: Diagnostic[] = [];
	const ignored: string[] = [];
	const served: ServedRequest[] = [];
	const catalog: Catalog = new Map();
	const server = startModelServer(mode, catalog, served);
	const port = server.port ?? 0;
	const facts: string[] = [`requested omp: ${OMP_VERSION}`, modeFact(mode, port), `free model: ${FREE_PROVIDER}/${FREE_MODEL}`];
	const finish = (): number => {
		servedDiagnostics(mode, served, diagnostics);
		return report(facts, diagnostics, ignored, servedLog(served), normalize);
	};
	try {
		for (const arg of args.filter((value) => value !== LIVE_FLAG))
			diagnostics.push({ kind: "environment", phase: "arguments", text: `unknown argument ${arg}; usage: bun ci/check.ts [${LIVE_FLAG}]` });
		if (diagnostics.length > 0) return finish();
		const version = installOmp(env, work, diagnostics);
		if (version === undefined) return finish();
		facts.push(`installed: ${version}`);
		const applied = applyConfig(env, work, diagnostics);
		if (applied === undefined || applied.errors.length + applied.pluginErrors.length > 0) return finish();
		facts.push(`updater wrote ${applied.written.length} entries; plugins installed: ${applied.pluginsInstalled.join(", ") || "none"}`);
		const shadows = configuredModels();
		facts.push(
			`configured models shadowed through the check's model server: ${shadows.map((ref) => `${ref.provider}/${ref.id}`).join(", ")}`,
		);
		catalog.set(FREE_PROVIDER, [FREE_MODEL]);
		for (const [provider, refs] of Map.groupBy(shadows, (ref) => ref.provider))
			catalog.set(
				provider,
				refs.map((ref) => ref.id),
			);
		writeFileSync(join(env.PI_CODING_AGENT_DIR, "models.yml"), modelsYaml(mode, catalog, port));
		const model = `${FREE_PROVIDER}/${FREE_MODEL}`;
		const configPath = join(env.PI_CODING_AGENT_DIR, "config.yml");
		const config: unknown = Bun.YAML.parse(readFileSync(configPath, "utf8"));
		const roles = Object.fromEntries(
			["default", "smol", "slow", "plan", "commit", "tiny", "memory", "task", "advisor"].map((role) => [role, model]),
		);
		writeFileSync(
			configPath,
			Bun.YAML.stringify({ ...(isMapping(config) ? config : {}), modelRoles: roles, skills: { enabled: false } }, null, 2),
		);
		const rpc = ["--mode", "rpc", "--no-ui", "--no-session", "--model", model];
		await runSession(mode, "full session", ["omp", ...rpc], env, work, diagnostics);
		await runSession(mode, "light session", ["omp-light", ...rpc], env, work, diagnostics);
		readLogs(mode, env.HOME, diagnostics, ignored);
		const shadowed = served.flatMap((request) =>
			(request.kind === "answered" || request.kind === "forwarded") && request.provider !== FREE_PROVIDER
				? [`${request.provider}/${request.model}`]
				: [],
		);
		facts.push(`shadowed models requested: ${shadowed.join(", ") || "none"}`);
		return finish();
	} finally {
		server.stop(true);
		if (process.env.CI_KEEP_ROOT === "1") process.stderr.write(`kept ${root}\n`);
		else rmSync(root, { recursive: true, force: true });
	}
}

process.exitCode = await main();
