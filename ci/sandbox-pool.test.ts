import { describe, expect, test } from "bun:test";
import { routedProviders, sandboxModels, withPoolFallback } from "../sandbox/pool.ts";

const root = (high: Record<string, unknown>) => ({
	providers: {
		plain: { baseUrl: "https://plain.example", apiKey: "k" },
		upstream: {
			baseUrl: "https://upstream.example/v1",
			poolRouter: { provider: "routed", probe: { timeoutMs: 3000 }, pools: { high, low: { id: "small", minScore: 10 } } },
		},
	},
});

const highOf = (models: unknown): unknown => {
	const parsed = JSON.parse(JSON.stringify(models));
	return parsed.providers.upstream.poolRouter.pools.high;
};

describe("sandboxModels", () => {
	test("lets every score above 20 and no score of 20 into the high pool, leaving the rest as it was", () => {
		const input = root({ id: "high", minScore: 40, defaultEffort: "high" });
		const { minScore, ...rest } = highOf(sandboxModels(input, "")) as { minScore: number };
		expect(20 >= minScore).toBe(false);
		expect(20.01 >= minScore).toBe(true);
		expect(rest).toEqual({ id: "high", defaultEffort: "high" });
		expect(sandboxModels(input, "")).toEqual(root({ id: "high", minScore, defaultEffort: "high" }));
		expect(input).toEqual(root({ id: "high", minScore: 40, defaultEffort: "high" }));
	});

	test("does not raise a high pool that already admits lower scores or every model", () => {
		expect(highOf(sandboxModels(root({ minScore: 15 }), ""))).toEqual({ minScore: 15 });
		expect(highOf(sandboxModels(root({ members: "all" }), ""))).toEqual({ members: "all" });
	});
});

describe("withPoolFallback", () => {
	const fallback = "omp-gateway/anthropic/claude-haiku-5-5";

	test("appends the gateway model to the high and low pools and to no other chain", () => {
		const models = sandboxModels(root({ id: "high", minScore: 40 }), "token");
		const config = { theme: "x", retry: { maxRetries: 3, fallbackChains: { "routed/high": ["upstream/a"], web: ["web/exa"] } } };
		expect(withPoolFallback(config, models)).toEqual({
			theme: "x",
			retry: {
				maxRetries: 3,
				fallbackChains: { "routed/high": ["upstream/a", fallback], "routed/small": [fallback], web: ["web/exa"] },
			},
		});
		expect(routedProviders(models)).toEqual(["routed"]);
	});

	test("adds no fallback when the host has no gateway token", () => {
		const models = sandboxModels(root({ minScore: 40 }), "");
		expect(Object.keys(models.providers as object)).toEqual(["plain", "upstream"]);
		expect(withPoolFallback({ theme: "x" }, models)).toEqual({ theme: "x" });
	});
});
