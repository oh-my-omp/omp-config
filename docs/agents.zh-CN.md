# 子代理

[返回首页](../README.zh-CN.md) · [English](agents.md) | 简体中文

`agent/config.yml` 在 `task.disabledAgents` 中禁用了 OMP 内置子代理（`task`、`scout`、`sonic`、`security-reviewer`；即使写进 `spawns` 也会在 preflight 被拒）。`agent/agents/*.md` 包含可选的 worker/顾问定义、`reviewer`（OMP 内置审查代理的副本，按同名覆盖内置定义）（frontmatter 陷阱见 [`agent/agents/README.zh-CN.txt`](../agent/agents/README.zh-CN.txt)；非 agent 笔记使用 `.txt`）。

子代理体系基于以下设计原则：
1. **跨模型特性互补**：以少量调用延迟换取不同模型的特性组合——`claude-opus` 适合发散设计（`discuss:divergent`、`task:high`），DeepSeek V4.1 Flash 承担执行、保守讨论与顾问（`task:mid`、`task:low`、`task:free`、`discuss:steady`、`mentor:default`）——通过跨模型校验收敛单一模型的推理偏差。
2. **每条绑定在应用本仓库的机器上都能解析**：链里只写机器带有凭据的渠道（`anthropic`、`commandcode`），不留答不了的回退环；`task.disabledAgents` 里的 agent 不设绑定。Gemini 模型禁用：任何绑定、角色与 `retry.fallbackChains` 条目都不写 Gemini 模型，`config.yml` 在 `disabledProviders` 中列出 `google`，把该 provider 的模型（Gemini，以及本仓库不用的 Google 开放模型 Gemma）从模型解析、角色链、task 模型与 `/model` 中移除。OMP 没有按模型拒绝的设置，多模型网关（`commandcode`、`openrouter`、`kilo`、`github-copilot`、`cursor`、`opencode-*`）与其他模型并列提供的 Gemini id 仍可选中，不得写入。
3. **无状态 `task` 执行器与受机制约束的少量顾问角色**：主代理编写子代理 prompt 时会将自身假设带入子代理，因此常规任务不使用预设人设或固定工作流节点（禁用 `scout`、`security-reviewer` 等内置角色），统一由主代理编排无状态的通用 `task` 执行器（按模型与可信度分为 `task:high/mid/low/free`）。非 `task` 角色仅在需要严格隔离职责边界时设立（使顾问既不受主代理转述偏差主导，也不替代主代理决策），并通过 [`user-prompt-inject`](#user-prompt-inject) 注入根会话用户消息、`discuss:*` 限制只读工具、`mentor:default` 移除全部工具在运行期约束边界，因此顾问角色只定义 `discuss:steady`、`discuss:divergent` 与 `mentor:default`；`reviewer` 是唯一的审查角色。

## 子代理定义与模型绑定

子代理的职责、工具限制和 `spawns` 列表写在 `agent/agents/<name>.md` 中，具体模型链写在 `agent/config.yml` 的 `task.agentModelOverrides` 下（修改模型绑定若改变了档位或成本量级，需同步更新 `agent/agents/<name>.md` 的 `description` 与下表）。`config.yml` 设置了 `task.structured: true`：每个 task 子代理都必须通过 `yield` 交付结果，`task-completion-judge` 拦截的也是这次调用。除 `reviewer` 外每个定义都声明同一个 `output` schema `{ report: string }`，父会话收到的结果在 `report` 里；`reviewer` 保留内置的裁决 schema（`overall_correctness`、`explanation`、`confidence`、可选 `findings`）；调用方传的 `outputSchema` 仍会在该次调用中覆盖它。

| 子代理 | `description` 标明的成本（每 1M token） | `config.yml` 绑定的模型链 | 允许派生 (`spawns`) / 工具 (`tools`) | 职责与限制 |
|---|---|---|---|---|
| `task:high` | Claude Opus 5.5，约 $0.45 | `anthropic/claude-opus-5-5:high` | `spawns: task:mid, task:low, task:free, task:high, discuss:steady, discuss:divergent, mentor:default` | 未经用户在当前对话明确允许不得调用。唯一可承担架构/核心设计并继续向下派生一层（depth 1 → depth 2）的 worker（首项默认 `spawns` 为 `task:mid`），负责其子批次的接口契约、验收与集成。 |
| `task:mid` | DeepSeek V4.1 Flash | `commandcode/deepseek/deepseek-v4.1-flash:high` | `spawns: mentor:default` | 默认 worker 档位：负责架构与核心设计之外的实现、调查、调试和验证，并裁决 `task:low` 与 `task:free` worker 之间的分歧。 |
| `task:low` | DeepSeek V4.1 Flash | `commandcode/deepseek/deepseek-v4.1-flash:high` | `spawns: mentor:default` | 用于不需要默认 `task:mid` 的例行片段（批量机械修改、查找、例行检查），并用于独立复现和验证 `task:free` 的结果。 |
| `task:free` | DeepSeek V4.1 Flash | `commandcode/deepseek/deepseek-v4.1-flash:low` | `spawns: mentor:default` | 仅用于找线索、候选位置和出错无妨的试探；任何实质结论必须由父会话或 `task:low+` 独立验证，多个 `task:free` 结果一致不代表已验证。 |
| `discuss:divergent` | — | `anthropic/claude-opus-5-5:medium` | `tools: read, grep, glob` | 只读发散讨论者：审视问题提法与给定约束，在存在实质不同的做法（删功能、改状态归属、一次解决同类问题）时给出带 `path:line` 依据和取舍代价的替代方案。 |
| `discuss:steady` | — | `commandcode/deepseek/deepseek-v4.1-flash:high` | `tools: read, grep, glob` | 只读保守讨论者：对照实际代码与 `path:line` 检查方案的隐含假设、未覆盖状态、迁移影响面以及更简单的做法。 |
| `mentor:default` | — | `commandcode/deepseek/deepseek-v4.1-flash:high` | `tools: []`（仅 `yield`） | 无工具顾问：长调查开始前协助收敛计划与决定性检查点，交付前核对改动、已跑验证与未验证项；回复内容必须放在 `yield` 参数内。 |
| `reviewer` | — | `@slow` | `tools: read, find, grep, glob, bash, lsp, web_search, ast_grep`；`spawns: scout`（已禁用，派生会在 preflight 被拒） | OMP 内置 `reviewer` 的副本，作为定制审查角色的基础：只读审查补丁，以 `yield` 交付 `overall_correctness`、`explanation`、`confidence` 与增量 `findings`（P0–P3，锚定补丁）。 |

## 顾问上下文与 `user-prompt-inject`

默认情况下，子代理只看到调用方写在 `task` 和 `context` 里的转述。针对 `mentor:default`、`discuss:steady` 与 `discuss:divergent` 的约定：

1. [`user-prompt-inject`](#user-prompt-inject) 从根主会话提取用户原始输入，插入 `mentor:default`、`discuss:steady` 与 `discuss:divergent` 每次模型请求的开头，让顾问直接对照用户原话核对计划。
2. 重大决策同时询问 `discuss:steady` 与 `discuss:divergent`；同一话题后续追问通过 `write agent://<id>` 发给原代理，不重复新建。主会话通过 [`append-system-model`](prompts-and-context.zh-CN.md#append-system-model) 的片段 `APPEND-SYSTEM-decision-support.md` 获得这条规则和 `mentor:default` 规则：只在完整模式注入，主模型为 `claude-opus-5-5` 时不注入。
3. `mentor:default` 的 `tools` 为空，咨询方需要把涉及的文件路径、符号、命令和实测输出直接写进消息，而不是只给文件名。

### user-prompt-inject

源码：`agent/extensions/user-prompt-inject/`。

在子代理每次模型调用（`context` 事件，含首次派发、`write agent://<id>` 唤醒与 parked 恢复）时，沿 `ctx.agent.parentId` 在进程 `AgentRegistry` 中向上查到根主会话（含 `task:high` 派出的 depth-2 孙代），读取主会话当前分支（`getBranch()`，含压缩前历史；OMP 放在子代理 worker 线程中的子代理改从根会话已落盘的记录读取同一分支，即以最后一条记录为末端的路径）上所有 `role: "user"`、`attribution: "user"` 且非 `synthetic` 的非空文本消息，以及该分支上 `ask` 工具结果里用户的回答，按匹配的 `PROMPT-INJECT-<label>.md` 模板渲染后，作为一条不写盘的 developer 消息（`<user-prompt-inject name=…>`）插到请求上下文最前面：

- **模板扫描**：扫描 `~/.omp/agent/extensions/user-prompt-inject/PROMPT-INJECT-*.md` 以及 `cwd` 至 git 根或家目录先到者（含）各层（向上未遇边界即达文件系统根时只扫 `cwd`）的 `<dir>/PROMPT-INJECT-*.md` 与 `<dir>/.omp/PROMPT-INJECT-*.md`。仓库自带并同步 `PROMPT-INJECT-user-goal.md`（`target: mentor:default, discuss:steady, discuss:divergent`、`name: user-goal`、`enabled: true`，正文用 `{{user_prompt[0:e]}}` 注入全部用户输入、用 `{{ask_answers}}` 注入用户在 ask 中的回答）。
- **占位符语法**：`{{user_prompt[0]}}`（第一条）、`{{user_prompt[-1]}}`（最新一条）、`{{user_prompt[a:e]}}`（左闭右开切片，支持负数下标，每条渲染为 `<user_prompt index="N">…</user_prompt>`）。`{{ask_answers}}` 按时间顺序渲染根分支上每次已作答的 `ask` 调用，每次一个 `<ask_answer index="N">…</ask_answer>`，内含每个已作答问题一行 `问题 → 答案`（取消或被拒的 ask 不渲染，没有时渲染为空），让顾问看到用户在 ask 中作的决定，并与用户打字的请求区分开。其他 `{{user_prompt…}}` / `{{ask_answers…}}` 写法会记一条 warning 并跳过该文件。
- **扩展消息的 `attribution: "agent"`**：`pi.sendUserMessage` 不传 `attribution` 时默认为 `"user"`。本仓库所有发送 user 角色消息的扩展（`watchdog-agent`、`turn-judge`、`tool-policy-nag`、`wt-tool`、`harness-restart`、`child-memory-warning`）均显式传 `attribution: "agent"`，避免把扩展消息当成用户输入注入给顾问。

## 派发规则与并行写入隔离

- **选择 agent**：按各 agent 的定义文本（`agent/agents/<name>.md` 中的 `description`）选择并派发。
- **递归深度上限为 2**：`agent/config.yml` 设置 `task.maxRecursionDepth: 2`；OMP 19.4.0 起默认值为 1，会让 depth 1 的子代理失去 `task` 工具。主会话为 depth 0，其子代理为 depth 1。`task:high` 是可继续展开可执行任务切片的 worker 档位。OMP 在 depth 2 移除 `task` 工具，因此孙代必须直接接收可执行叶子任务。
- **`agent` 与 `effort`**：普通 `task` 显式填写 `agent`，避免落入已禁用的默认值。用户未要求时不传 `effort`。
- **worker 执行流程**：`task:*` 子代理在修改代码前必须先阅读相关代码并与 `mentor:default` 审阅计划（depth 2 除外）。工作切片（会改动文件、配置、git 或外部状态）全程使用 `todo` 记录步骤，仍有未完成项时不得提前 `yield`，也不得用 `drop`/`rm` 缩小任务范围；非工作切片（调查、讨论、回答问题）不建 `todo`。
- **并发写入与 `isolated: true`**：同一仓库有两个及以上 agent 并发写入时，每个 writer 都必须显式填写 `isolated: true`。共享只读代理仍可继续联系，plan mode 强制共享、只读。隔离任务使用仓库相对路径；`task.isolation.merge: branch` 逐个 cherry-pick 子代理提交，保留说明与 Todo trailer，需检查返回的合并或无变更结果。
