# 子代理

[返回首页](../README.zh-CN.md) · [English](agents.md) | 简体中文

`agent/config.yml` 在 `task.disabledAgents` 中禁用了 OMP 内置子代理（`task`、`scout`、`sonic`、`security-reviewer`；即使写进 `spawns` 也会在 preflight 被拒）。可选的 worker/顾问定义与 `reviewer`（OMP 内置审查代理的副本，按同名覆盖内置定义）随 [`omp-subagent-ng`](https://github.com/oh-my-omp/omp-subagent-ng#readme) 插件放在其 `agents/` 目录（frontmatter 陷阱记录在它的 `agents/README.txt`）；本仓库只为它们绑定模型并设置宿主的 `task.*`。`~/.omp/agent/agents/` 或项目 `.omp/agents/` 中的同名定义优先于插件的。

子代理体系基于以下设计原则：
1. **跨模型特性互补**：以少量调用延迟换取不同模型的特性组合——`claude-opus` 适合发散设计（`discuss:divergent`、`task:high`），DeepSeek V4.1 Flash 承担执行、保守讨论与顾问（`task:mid`、`task:low`、`task:readonly`、`task:free`、`discuss:steady`、`mentor:default`）——通过跨模型校验收敛单一模型的推理偏差。
2. **每条绑定在应用本仓库的机器上都能解析**：链里只写机器带有凭据的渠道（`anthropic`、`commandcode`），不留答不了的回退环；`task.disabledAgents` 里的 agent 不设绑定。Gemini 模型禁用：任何绑定、角色与 `retry.fallbackChains` 条目都不写 Gemini 模型，`config.yml` 在 `disabledProviders` 中列出 `google`，把该 provider 的模型（Gemini，以及本仓库不用的 Google 开放模型 Gemma）从模型解析、角色链、task 模型与 `/model` 中移除。OMP 没有按模型拒绝的设置，多模型网关（`commandcode`、`openrouter`、`kilo`、`github-copilot`、`cursor`、`opencode-*`）与其他模型并列提供的 Gemini id 仍可选中，不得写入。
3. **无状态 `task` 执行器与受机制约束的少量顾问角色**：主代理编写子代理 prompt 时会将自身假设带入子代理，因此常规任务不使用预设人设或固定工作流节点（禁用 `scout`、`security-reviewer` 等内置角色），统一由 omp-subagent-ng 的 swarm 编排者（主代理经 `subagent_swarm` 把工作交给它；插件设置 `delegation` 为 `direct` 时才由主代理自己）编排无状态的通用 `task` 执行器（按模型、工具与可信度分为 `task:high/mid/low/readonly/free`，从不按推理强度区分）。非 `task` 角色仅在需要严格隔离职责边界时设立（使顾问既不受主代理转述偏差主导，也不替代主代理决策），并通过 omp-subagent-ng 的 [`user-prompt-inject`](https://github.com/oh-my-omp/omp-subagent-ng#readme) 注入根会话用户消息、`discuss:*` 限制只读工具、`mentor:default` 移除全部工具在运行期约束边界，因此顾问角色只定义 `discuss:steady`、`discuss:divergent` 与 `mentor:default`；`reviewer` 是唯一的审查角色。

## 子代理定义与模型绑定

子代理的职责、工具限制、`spawns` 列表与前置 `model: "@<role>"` 绑定写在 omp-subagent-ng 的 `agents/<name>.md` 中；具体模型链保存在本机 `~/.omp/agent/config.yml` 的 `modelRoles` 下（由 `agent/config.yml` 的 `modelTags` 在 `/model` 中登记），使子代理、`flow`、`fork_task` 与 `eval` `completion()` 共享同一权威模型源（`task.agentModelOverrides` 仅保留作按 agent 覆盖的逃生舱）。`config.yml` 设置了 `task.structured: true`：每个 task 子代理都必须通过 `yield` 交付结果，omp-subagent-ng 的 `task-completion-judge` 拦截的也是这次调用。除 `reviewer` 外每个定义都声明同一个 `output` schema `{ report: string }`，父会话收到的结果在 `report` 里；`reviewer` 保留内置的裁决 schema（`overall_correctness`、`explanation`、`confidence`、可选 `findings`）；调用方传的 `outputSchema` 仍会在该次调用中覆盖它；[tool-topics](extensions.zh-CN.md#tool-topics) 渲染的 `task` 说明要求调用方传一个：用带类型的结构（裁决枚举、逐项检查的布尔值、`{ file, line, claim, verified }` 记录）配合 `schemaMode: "strict"`，而不是散文 `report`。

| 子代理 | `modelRoles` 角色 | 推荐模型链 | 允许派生 (`spawns`) / 工具 (`tools`) | 职责与限制 |
|---|---|---|---|---|
| `task:high` | `@task-high` | `anthropic/claude-opus-5-5:high` | `spawns: task:mid, task:low, task:free, task:high, discuss:steady, discuss:divergent, mentor:default` | 未经用户在当前对话明确允许不得调用。唯一可承担架构/核心设计并继续向下派生 worker 的档位，负责其子批次的接口契约、验收与集成。 |
| `task:mid` | `@task-mid` | `commandcode/deepseek/deepseek-v4.1-flash:high` | `spawns: mentor:default` | 架构与核心设计之外的升级档位：用于需要跨文件行为综合、隐蔽根因调试或真实运行端到端验证（PTY、沙箱、浏览器、真实 `omp` 会话、独立验收）的片段，并裁决 `task:low` 与 `task:free` worker 之间的分歧。 |
| `task:low` | `@task-low` | `commandcode/deepseek/deepseek-v4.1-flash:high` | `spawns: mentor:default` | 架构与核心设计之外、边界清楚的单一职责工作的默认叶子档位：机械修改、按已定事实更新文档、类型转换/lint/类型迁移、查找与例行检查；也用于独立验证 `task:free` 的结果。绑定保持 `:high` 思考强度，档位选择的是模型，而不是更低的推理强度。`task.agentSoftRequestBudget` 给它每次运行 120 个请求。 |
| `task:readonly` | `@task-low` | 共用 `modelRoles.task-low`（可经 `task.agentModelOverrides` 单独覆盖） | 有 `bash`，用来查看；没有 `edit`、`write`、`delete` | 纯只读的检查与审计：阅读、搜索代码，运行只查看的命令，并报告发现；不改文件。 |
| `task:free` | `@task-free` | `commandcode/deepseek/deepseek-v4.1-flash:low` | `spawns: mentor:default` | 仅用于找线索、候选位置和出错无妨的试探；任何实质结论必须由父会话或 `task:low+` 独立验证，多个 `task:free` 结果一致不代表已验证。 |
| `discuss:divergent` | `@discuss-divergent` | `anthropic/claude-opus-5-5:medium` | `tools: read, grep, glob` | 只读发散讨论者：审视问题提法与给定约束，在存在实质不同的做法（删功能、改状态归属、一次解决同类问题）时给出带 `path:line` 依据和取舍代价的替代方案。 |
| `discuss:steady` | `@discuss-steady` | `commandcode/deepseek/deepseek-v4.1-flash:high` | `tools: read, grep, glob` | 只读保守讨论者：对照实际代码与 `path:line` 检查方案的隐含假设、未覆盖状态、迁移影响面以及更简单的做法。 |
| `mentor:default` | `@mentor-default` | `commandcode/deepseek/deepseek-v4.1-flash:high` | `tools: []`（仅 `yield`） | 无工具顾问：长调查开始前协助收敛计划与决定性检查点，交付前核对改动、已跑验证与未验证项；回复内容必须放在 `yield` 参数内。 |
| `reviewer` | `@reviewer` | `@slow` | `tools: read, find, grep, glob, bash, lsp, web_search, ast_grep`；`spawns: scout`（已禁用，派生会在 preflight 被拒） | OMP 内置 `reviewer` 的副本，作为定制审查角色的基础：只读审查补丁，以 `yield` 交付 `overall_correctness`、`explanation`、`confidence` 与增量 `findings`（P0–P3，锚定补丁）。 |

## 顾问上下文

默认情况下，子代理只看到调用方写在 `task` 和 `context` 里的转述。针对 `mentor:default`、`discuss:steady` 与 `discuss:divergent` 的约定：

1. omp-subagent-ng 的 [`user-prompt-inject`](https://github.com/oh-my-omp/omp-subagent-ng#readme) 从根主会话提取用户原始输入，插入 `mentor:default`、`discuss:steady` 与 `discuss:divergent` 每次模型请求的开头，让顾问直接对照用户原话核对计划。它只收集 `attribution: "user"` 的消息，因此本仓库所有发送 user 角色消息的扩展（`watchdog-agent`、`turn-judge`、`tool-policy-nag`、`wt-tool`、`harness-restart`、`child-memory-warning`）都显式传 `attribution: "agent"`；`pi.sendUserMessage` 不传时默认为 `"user"`。
2. 重大决策同时询问 `discuss:steady` 与 `discuss:divergent`；同一话题后续追问通过 `write agent://<id>` 发给原代理，不重复新建。主会话通过 [`append-system-model`](prompts-and-context.zh-CN.md#append-system-model) 的片段 `APPEND-SYSTEM-decision-support.md` 获得这条规则和 `mentor:default` 规则：只在完整模式注入，主模型为 `claude-opus-5-5` 时不注入，且只在主会话持有 `task` 时注入：持有 `subagent_swarm` 的 swarm 主会话不做任何咨询。
3. `mentor:default` 的 `tools` 为空，咨询方需要把涉及的文件路径、符号、命令和实测输出直接写进消息，而不是只给文件名。

## 派发规则与并行写入隔离

- **选择 agent**：按各 agent 的定义文本（其 `description`）选择并派发。
- **递归深度上限为 5**：`agent/config.yml` 设置 `task.maxRecursionDepth: 5`；OMP 19.4.0 起默认值为 1，会让 depth 1 的子代理失去 `task` 工具。主会话为 depth 0。插件默认的 `delegation: swarm` 下编排者在 depth 1，其 worker 在 depth 2、worker 的 mentor 在 depth 3，`task:high` worker 的子代理在 depth 3、它们的 mentor 在 depth 4；`direct` 下没有编排者，每一层都浅一级。`task:high` 是唯一可继续展开可执行任务切片的 worker 档位；OMP 在 depth 5 移除 `task` 工具，因此该层的子代理没有 mentor 可咨询。
- **`agent` 与 `effort`**：普通 `task` 显式填写 `agent`，避免落入已禁用的默认值。用户未要求时不传 `effort`。
- **请求预算**：`agent/config.yml` 用 `task.agentSoftRequestBudget` 把 `task:low` 的预算设为每次运行 120 个请求；其余 agent 沿用 OMP `task.softRequestBudget` 的默认值 200。超过预算时注入一次收尾提醒，到预算的 1.5 倍时运行被停止并交回已有结果，因此 `task:low` 的片段按远低于该预算的规模切分。
- **worker 执行流程**：`task:*` 子代理在修改代码前先阅读相关代码，只在片段原来比预想更含糊、跨切面或有风险时咨询 `mentor:default`，只读审计、按已定事实更新文档与机械迁移从不咨询（递归深度上限处的子代理没有 `task` 工具，也就没有 mentor）。工作切片（会改动文件、配置、git 或外部状态）全程使用 `todo` 记录步骤，仍有未完成项时不得提前 `yield`，也不得用 `drop`/`rm` 缩小任务范围；非工作切片（调查、讨论、回答问题）不建 `todo`。
- **写入与 `isolated: true`**：每个能写文件的 agent 都必须显式填写 `isolated: true`，只有一个 writer 时也一样；否则 omp-subagent-ng 拒绝派发。共享只读代理仍可继续联系，plan mode 强制共享、只读。隔离任务使用仓库相对路径；`task.isolation.merge: branch` 逐个 cherry-pick 子代理提交，保留说明与 Todo trailer，需检查返回的合并或无变更结果。
