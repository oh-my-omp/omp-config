import { readFileSync, writeFileSync } from "node:fs";

export type Mapping = { readonly [key: string]: unknown };
export const isMapping = (value: unknown): value is Mapping => typeof value === "object" && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value !== "";

const GATEWAY_PROVIDER = "omp-gateway";
const GATEWAY_URL = "http://host.docker.internal:4000";
const FALLBACK_MODEL = "anthropic/claude-haiku-5-5";
const LEAST_ABOVE_20 = 20.000000000000004;

function gatewayProvider(token: string): Mapping {
	return {
		baseUrl: GATEWAY_URL,
		api: "anthropic-messages",
		auth: "apiKey",
		authHeader: true,
		apiKey: token,
		models: [
			{
				id: FALLBACK_MODEL,
				name: "Claude Haiku 5.5 (host gateway)",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 1_000_000,
				maxTokens: 128_000,
			},
		],
	};
}

function poolsOf(router: Mapping): Mapping {
	return isMapping(router.pools) ? router.pools : {};
}

function withHighPoolAbove20(provider: unknown): unknown {
	if (!isMapping(provider) || !isMapping(provider.poolRouter)) return provider;
	const pools = poolsOf(provider.poolRouter);
	const high = isMapping(pools.high) ? pools.high : {};
	if (high.members === "all" || (typeof high.minScore === "number" && high.minScore <= LEAST_ABOVE_20)) return provider;
	return { ...provider, poolRouter: { ...provider.poolRouter, pools: { ...pools, high: { ...high, minScore: LEAST_ABOVE_20 } } } };
}

export function sandboxModels(root: Mapping, gatewayToken: string): Mapping {
	if (!isMapping(root.providers)) throw new Error("models.yml has no providers mapping");
	const providers: Record<string, unknown> = {};
	for (const [name, provider] of Object.entries(root.providers)) providers[name] = withHighPoolAbove20(provider);
	if (gatewayToken !== "") providers[GATEWAY_PROVIDER] = gatewayProvider(gatewayToken);
	return { ...root, providers };
}

function routersOf(root: unknown): { readonly provider: string; readonly pools: Mapping }[] {
	if (!isMapping(root) || !isMapping(root.providers)) return [];
	return Object.values(root.providers).flatMap((provider) =>
		isMapping(provider) && isMapping(provider.poolRouter) && isNonEmptyString(provider.poolRouter.provider)
			? [{ provider: provider.poolRouter.provider, pools: poolsOf(provider.poolRouter) }]
			: [],
	);
}

export function routedProviders(root: unknown): string[] {
	return routersOf(root).map(({ provider }) => provider);
}

export function withPoolFallback(config: Mapping, models: unknown): Mapping {
	if (!isMapping(models) || !isMapping(models.providers) || !(GATEWAY_PROVIDER in models.providers)) return config;
	const retry = isMapping(config.retry) ? config.retry : {};
	const chains: Record<string, unknown> = { ...(isMapping(retry.fallbackChains) ? retry.fallbackChains : {}) };
	for (const { provider, pools } of routersOf(models)) {
		for (const key of ["high", "low"]) {
			const pool = pools[key];
			const selector = `${provider}/${isMapping(pool) && isNonEmptyString(pool.id) ? pool.id : key}`;
			const chain = chains[selector];
			chains[selector] = [...(Array.isArray(chain) ? chain : []), `${GATEWAY_PROVIDER}/${FALLBACK_MODEL}`];
		}
	}
	return { ...config, retry: { ...retry, fallbackChains: chains } };
}

if (import.meta.main) {
	const path = process.argv[2];
	if (path === undefined) throw new Error("usage: pool.ts MODELS_YML < GATEWAY_TOKEN");
	const root: unknown = Bun.YAML.parse(readFileSync(path, "utf8"));
	if (!isMapping(root)) throw new Error("models.yml root is not a mapping");
	const token = (await Bun.stdin.text()).trim();
	const models = sandboxModels(root, token);
	writeFileSync(path, Bun.YAML.stringify(models));
	console.log(
		`pool: ${routedProviders(models).join(", ") || "no routed provider"}; fallback ${token === "" ? "none (no gateway token on the host)" : `${GATEWAY_PROVIDER}/${FALLBACK_MODEL}`}`,
	);
}
