# 子代理

[返回首页](../README.zh-CN.md) · [English](agents.md) | 简体中文

## 与 OMP 及 `omp-subagent-ng` 的边界

- **不再封锁 OMP 内置 agent**：`agent/config.yml` 不设置 `task.disabledAgents`，OMP 内置的 `task`、`scout`、`sonic`、`security-reviewer`、`reviewer` 全部保持开放，由用户自由使用。
- **日常模型与原生 role 完全归本机**：本仓库不填写 OMP 原生 `modelRoles`（`default`、`smol`、`slow`、`plan`、`commit`、`tiny`、`memory`、`task`、`advisor`、`judge`）；`modelRoles`、`task.agentModelOverrides` 与 `task.perCallModelAllow` 均归属 `LOCAL_CONFIG_FIELDS`，更新器从不写入或覆写。`agent/config.yml` 不再声明自定义 `modelTags`；各扩展经 `oh-my-omp/shared` 共通原语（`model-policy.ts`、`shared-judge.ts`、`shared-llm.ts`、`shared-agent.ts`）直接收敛至 OMP 原生角色，同时保留本机 `modelRoles.<extension>` 的显式覆盖能力。
- **按次选型与本机白名单**：`agent/config.yml` 开启 `task.perCallModel: "on"`，允许调用方按宿主授权池与本机 `task.perCallModelAllow` 白名单在调用时指定精确模型。
- **模型提供商策略**：`agent/config.yml` 在 `disabledProviders` 中保留 `google`，从模型解析、角色链、task 模型与 `/model` 中移除 Google 原生 Gemini 与 Gemma 模型。多模型网关（`commandcode`、`openrouter`、`kilo`、`github-copilot`、`cursor`、`opencode-*`）保留各自目录，不得在其中绑定 Gemini 模型。
- **外部 swarm 编排边界**：[`omp-subagent-ng`](https://github.com/oh-my-omp/omp-subagent-ng#readme) 自治管理其内部编排、内部工具（`fork_task`、`flow` 等）与内部 agent 定义。对外边界上，`omp-subagent-ng` 开启时必须配置有效的 subagent 模型白名单（未配置时直接报错且不注入任何功能），仅向主会话暴露 `swarm`（`subagent_swarm`、`swarm_message`）且不再对主会话关闭原生 `task`，同时不封锁、不覆盖 OMP 默认的任何 agent 定义。

## 宿主 `task.*` 设置

- **结构化交付（`task.structured: true`）**：声明 schema 的子代理经 `yield` 交付结构化结果；调用方可在调用时传 `outputSchema` 并配合 `schemaMode: "strict"`。
- **递归深度（`task.maxRecursionDepth: 5`）**：OMP 默认值为 `1`（会移除 depth 1 子代理的 `task` 工具）；设为 `5` 为多层子代理与 swarm 编排留足深度。
- **工作树隔离（`task.isolation.enabled: true`、`task.isolation.merge: branch`）**：隔离写入子代理在独立工作树中运行，并以保留提交信息与 Todo trailer 的 branch 方式合回。
- **关闭完成度探针（`task.completionProbe: false`）**：关闭宿主旁路完成度探针，避免运行中子代理触发额外的提示词缓存写入。
- **思考强度上限（`task.maxEffort: high`）**：将子代理思考深度上限钳位在 `high`。
- **并发上限（`task.maxConcurrency: 64`）**：作为 `SEED_CONFIG_FIELDS` 播种的默认并发上限，本机调整后更新器不再覆盖。
