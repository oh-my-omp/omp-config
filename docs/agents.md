# Subagents

[Home](../README.md) · English | [简体中文](agents.zh-CN.md)

## Boundary with OMP and `omp-subagent-ng`

- **Bundled OMP agents stay unblocked**: `agent/config.yml` does not set `task.disabledAgents`; OMP's built-in agents (`task`, `scout`, `sonic`, `security-reviewer`, `reviewer`) remain available for direct use on any machine.
- **Daily models and built-in roles stay machine-local**: OMP's built-in `modelRoles` (`default`, `smol`, `slow`, `plan`, `commit`, `tiny`, `memory`, `task`, `advisor`, `judge`) are left unset in this repository; `modelRoles`, `task.agentModelOverrides`, and `task.perCallModelAllow` are in `LOCAL_CONFIG_FIELDS`, so the updater never writes or overwrites them. `agent/config.yml` declares no custom `modelTags`; extensions resolve models through OMP's built-in roles via `oh-my-omp/shared` primitives (`model-policy.ts`, `shared-judge.ts`, `shared-llm.ts`, `shared-agent.ts`), while still honoring optional machine-local `modelRoles.<extension>` overrides.
- **Per-call model allowlist**: `agent/config.yml` enables `task.perCallModel: "on"` so per-call `model` selection can use operator-approved models narrowed by the machine-local `task.perCallModelAllow` allowlist.
- **Model provider policy**: `agent/config.yml` lists `google` in `disabledProviders`, removing Google's native Gemini and Gemma models from model resolution, role chains, task models, and `/model`. Multi-model gateways (`commandcode`, `openrouter`, `kilo`, `github-copilot`, `cursor`, `opencode-*`) keep their own catalogs; do not bind Gemini models there.
- **External swarm orchestration boundary**: [`omp-subagent-ng`](https://github.com/oh-my-omp/omp-subagent-ng#readme) owns its internal orchestration, internal tools (`fork_task`, `flow`, etc.), and internal agent definitions. Externally, `omp-subagent-ng` requires a configured subagent model allowlist (failing closed with an error and zero feature injection when absent), exposes only `swarm` (`subagent_swarm`, `swarm_message`) to the main session while leaving the host's native `task` tool open to the main session, and does not block or shadow OMP's bundled agent definitions.

## Harness Task Settings

- **Structured results (`task.structured: true`)**: subagents return structured payloads via `yield` when a schema is declared; callers may supply an `outputSchema` with `schemaMode: "strict"`.
- **Recursion depth (`task.maxRecursionDepth: 5`)**: OMP's default is `1`, which strips `task` from depth-1 children; `5` leaves room for nested subagent and swarm orchestration.
- **Worktree isolation (`task.isolation.enabled: true`, `task.isolation.merge: branch`)**: isolated writers run in their own worktree and merge back via branch cherry-picks preserving commit messages and Todo trailers.
- **Completion probe off (`task.completionProbe: false`)**: disables host completion-probe side requests so running subagents avoid extra prompt-cache writes.
- **Effort ceiling (`task.maxEffort: high`)**: caps subagent thinking levels at `high`.
- **Concurrency (`task.maxConcurrency: 64`)**: seeded default concurrency limit (`SEED_CONFIG_FIELDS`); machines can adjust it freely without updater overwrites.
