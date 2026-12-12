# 配置检查与 CI

[English](README.md) | 简体中文

本节点设计 omp-config 的配置检查：在一次性环境里安装最新 omp，用仓库自己的更新器应用配置，再跑真实 session，其模型请求由检查自带的脚本化模型服务器应答（加 `--live` 时改由 Kilo 网关的免费模型应答），把 omp 和扩展打印的故障与警告去重后逐个报告出来。代码检查——`bun install`、`bun run typecheck`（`tsc --noEmit`）、`bun run lint`（Biome 格式与 lint）、`bun run test`（`ci/` 下的单元测试，如 `ci/omp-config-update.test.ts`）、shared 门禁 `deps.ts gate` 与共享副本比对——由 `omomp-check` workflow 运行；这些规则在仓库 `AGENTS.md` 的代码规范一节，不属于本节点。该 workflow、其门禁与追踪 Issue 反馈见 [omomp-check workflow](#omomp-check-workflow) 一节。

- **拥有**：检查运行的阶段、诊断的判据与分类、模型服务器、免费模型和影子模型的接入，以及 `omomp-check` workflow 的触发方式。
- **不拥有**：配置项本身的规则（仓库 `README.zh-CN.md` 与 `docs/*.zh-CN.md`，英文版 `README.md` 与 `docs/*.md`）；更新器写什么、删什么（`agent/extensions/omp-config-autoupdate/omp-config-update.ts`）；各扩展的行为（`docs/prompts-and-context.zh-CN.md`、`docs/agents.zh-CN.md` 与 `docs/extensions.zh-CN.md`）。
- **非目标**：让模型执行任务或调用工具；验证付费 helper 的判定（`task-split-check`、`task-completion-judge`）；TUI 专属行为；在 CI 中运行。
- **输入**：仓库工作区（被检查对象），npm 上的 `@oh-my-pi/pi-coding-agent`，`install-plugins.sh` 声明的插件，以及仅在 live 模式下使用的 Kilo 网关匿名免费模型。

实现：`ci/check.ts`，手动运行的入口；不属于 `bun test`，也不在任何 workflow 中运行。在 `bun run test` 中运行真实 omp 的 [Trace 测试](#trace-测试) 见 workflow 一节之后，其后是 [UI E2E 套件](#ui-e2e-套件)：在 omp TUI 与无头 Tern 中驱动各扩展 UI 表面的手动入口。本目录另有两个独立的手动节点 [delete-guard Windows 验收](#delete-guard-windows-验收) 与 [windows-accept 入口](#windows-accept-入口)，见文末。

## 问题

### 域性质

以下性质由隔离 HOME 中的实测得出（omp 18.8.7，Linux amd64 与 macOS arm64，2026-10-10）。

1. **omp 不用退出码表达配置故障。** 扩展 import 抛错、`session_start` 或 `before_agent_start` 抛错、system-prompt-replace 规则找不到目标，进程都以 0 退出。故障出现在 stderr（如 `Failed to load extension …`、`system-prompt-replace: … found no target …`），RPC 的 `extension_error` 事件，`$HOME/.omp/logs/omp.<date>.<pid>.log` 中 `warn` / `error` 级记录。
2. **一部分故障要真实模型请求才出现。** `before_agent_start` 只在 prompt 被准备时运行，而 omp 在此之前检查模型凭据；没有可用模型时，启动类检查走不到这些钩子。
3. **配置引用检查没有凭据的模型。** `task.agentModelOverrides` 引用 anthropic 与 commandcode 模型。翻译偏好归插件与本机，本检查不分发或读取。扩展模型角色（`@input-polish`、`@task-completion-judge`、`@task-split-check`）放在本机 `modelRoles`，检查不指定它们，所以这些扩展继续走宿主 `default` 角色链（绑定免费模型），或自行报告“没有模型”。
4. **Kilo 网关的 `:free` 模型允许匿名调用、不计费**（kilo.ai 文档：每 IP 每小时 200 次）。`nvidia/nemotron-3-ultra-550b-a55b:free` 能处理完整配置的 system prompt（约 2 万 token）。同期实测：`bansos` 免费 Muse 与 Zen big-pickle 返回 429 `FreeUsageLimitError`；`opencode-go` 按官方价目收费；Kilo `cohere/north-mini-code:free` 对完整配置的请求返回 422。

### 需求

- **R1**：手动运行 `bun ci/check.ts`。
- **R2**：配置有任一故障或警告时检查为红，每个不同的故障给出一次原文和出现位置；没有时为绿。
- **R3**：live 模式下免费模型不可用时检查也为红，但报告标明“配置未验证”，与配置故障分开。
- **R4**：不使用任何 secret 或 API key。
- **R5**：默认模式不需要模型网络访问：omp 发出的每个模型请求都由检查的模型服务器在本机回环上应答。

## 定义

- **检查运行**：`bun ci/check.ts` 的一次执行。它在新建的临时根目录里创建 HOME、`PI_CODING_AGENT_DIR=$HOME/.omp/agent`、`BUN_INSTALL` 和 `TMPDIR`，结束时删除整个根目录。它不读写真实的 `~/.omp`、`~/.pi`、`~/.claude`。
- **诊断**：检查运行收集到的一条故障或警告。每条诊断有一个阶段和一个类别：
  - `config`：配置或扩展造成，或无法排除是它们造成；
  - `environment`：omp 本身装不上，或命令行参数无效；
  - `provider`：仅 live 模式：免费模型服务失败（HTTP 408、429、5xx，或连接、DNS 错误）。本地模式下这类失败一律记为 `config`。
- **发现**：类别相同、归一化文本相同的全部诊断合成的一条记录。归一化把临时根目录下的 HOME 换成 `~`、其余临时路径换成 `<tmp>`，并去掉模块缓存参数 `?mtime=…`。发现的标识是“类别 + 归一化文本”的 SHA-256 前 12 位十六进制；不同运行、不同机器上，类别和归一化文本都相同时得到同一个标识，故障文字里还有别的变动部分时标识会变。
- **免费模型**：`models.yml` 中的 provider `ci-free`，`auth: none`，检查的主模型与全部 `modelRoles` 都是它。本地模式下它的 base URL 是检查的模型服务器；live 模式（`--live` 或 `CI_LIVE_MODEL=1`）下是 Kilo 网关。
- **影子模型**：检查运行在 `models.yml` 中为配置引用的每个 `provider/model` 登记的同名条目（`auth: none`，`api: openai-completions`）。它的请求发往本机回环上检查的模型服务器：本地模式下服务器用脚本化回复应答；live 模式下把请求里的模型名换成免费模型后转发给 Kilo。配置因此不经修改就能在没有付费凭据的机器上解析并调用它引用的模型。
- **模型服务器**：检查在 `127.0.0.1`（随机端口）上的 HTTP 服务器。它用 omp 自己的 OpenAI chat 编解码（`@oh-my-pi/pi-ai/providers/openai-chat-server`）解析 chat-completions 请求；本地模式下用 omp 的 mock 模型（`@oh-my-pi/pi-ai/providers/mock`）应答流式与非流式请求：判定问题（omp 文本判定格式）取第一个给出的答案（选项标签、等级 `0`，是非题答 `NO`）；检查的 prompt 与其余请求都答 `OK`。`GET /<provider>/v1/models` 列出检查为该 provider 登记的模型；其他路径回 404，只记入列表。报告在“Model server requests”下列出每个请求。
- **主机噪声**：由主机自身状况或检查自己的模型设置引起、与仓库配置无关的日志 `warn`，在 `ci/check.ts` 的 `HOST_LOG_WARNINGS` 中逐条列出，每条写明它对应的事实。

## 架构

### 检查运行的阶段

```mermaid
flowchart LR
  server["启动模型服务器"] --> install["安装 omp latest"]
  install --> apply["更新器 apply（含插件）"]
  apply --> models["写 models.yml、modelRoles 并关闭 skills"]
  models --> full["完整模式 session<br/>omp --mode rpc"]
  full --> light["轻量模式 session<br/>omp-light --mode rpc"]
  light --> logs["读 omp 日志"]
  logs --> report["报告与退出码"]
```

|阶段|做什么|产生的诊断|
|---|---|---|
|install|`bun install -g @oh-my-pi/pi-coding-agent@${OMP_VERSION:-latest}`，`omp --version`|失败为 `environment`，检查就此结束|
|apply|`bun agent/extensions/omp-config-autoupdate/omp-config-update.ts apply --source <仓库> --agent-dir … --json`|stderr 每行；JSON 报告的 `errors`；`pluginsMissing` 每项；没有 JSON 报告。没有报告或存在任何 `errors` 条目时检查就此结束：预检与插件错误会让更新器在写入任何文件之前停止，写入错误则留下未完成的切换，两者都不会留下可供 session 运行的完整配置|
|models|写 `models.yml`（免费模型 + 影子模型），把 `config.yml` 的 `modelRoles` 设为免费模型，`skills.enabled` 设为 `false`|无|
|full session、light session|RPC 模式启动，等 `ready` 后发一条 prompt，保持 stdin 直到 `prompt_result`，再关闭并等进程退出|见下方判据|
|omp 日志|读 `$HOME/.omp/logs/*.log` 的 `warn`、`error` 记录|不属于主机噪声的每条记录|

`modelRoles` 与 `skills` 是更新器不写的本机字段（`LOCAL_CONFIG_FIELDS`）。检查运行像一台机器那样设置它们，因此不改变被检查的托管配置。关闭 skills 是因为一次性 HOME 没有 skill 描述缓存：开启时，omp 会在每次运行中让免费模型在后台压缩每个已安装插件的 skill 描述。

### 诊断判据

session 阶段的每一项都是一条诊断：

- stderr 的每一个非空行；
- stdout 上不是 JSON 的行（扩展直接打印会破坏 RPC 协议）；
- 每个 `extension_error` 事件；
- prompt 被拒绝（`response.success: false`），或 `prompt_result.status` 不是 `completed`；
- assistant 回复 `stopReason` 为 `error` 或 `aborted`：符合 R3 条件的记为 `provider`，其余记为 `config`；
- 回复来自免费模型以外的 provider 或模型；
- 没有任何 assistant 回复，或超过 300 秒未结束；
- 进程退出码非 0。

live 模式下免费模型失败会连带产生别的诊断，它们也记为 `provider`：session 中所有失败回复都符合 R3 条件时，该 session 的 `prompt_result` 未完成和非零退出；omp 日志记录的 `error` 或 `errorMessage` 字段是免费模型服务失败（连接、DNS、超时、限流、5xx）时，该记录。模型服务器无法解析某个 chat-completions 请求时，记一条 `config` 诊断；live 模式下转发的请求收到上游 HTTP 400 及以上的响应时，记一条 `provider` 诊断。

同一个故障会在多处出现：完整模式和轻量模式各打印一次，omp 日志里再记一次。报告不逐条列诊断，而是按发现列出，每条发现写明标识、类别、各阶段出现次数和归一化文本。以下规则让同一故障的不同表述得到同一标识：

- omp 日志中上下文只有 `path`、`error` 的记录，按 omp 在 stderr 上的格式写成 `<message> <path>: <error>`。
- omp 会把过长的 stderr 行截断并以 `…` 结尾。截断行去掉 `…` 后（截断点落在绝对路径中时，再去掉这段路径）恰好是一条完整文本的前缀时，并入那条发现；有多条候选时不合并。

主机噪声同样按归一化文本合并，并注明次数。

检查运行的退出码按诊断的类别判定，不受合并影响：有 `config` 或 `environment` 诊断时为 1；只有 `provider` 诊断时为 2，只会出现在 live 模式；没有诊断时为 0。未知的命令行参数是一条 `environment` 诊断，检查在安装前结束。报告写到 stdout。

### 生命周期

```mermaid
flowchart TB
  subgraph run["检查运行（临时根目录）"]
    omp["omp 安装（BUN_INSTALL）"]
    agent["agent 目录与插件（HOME）"]
    server["模型服务器（127.0.0.1 随机端口）"]
    full["完整模式 omp 进程"]
    light["轻量模式 omp 进程"]
  end
```

|部件|开始|结束|
|---|---|---|
|检查运行|`bun ci/check.ts` 启动，`mkdtemp` 建根目录|报告写完后删除根目录（`CI_KEEP_ROOT=1` 时保留）|
|模型服务器|安装开始前启动|检查运行的 `finally` 中停止|
|omp session 进程|阶段开始时 spawn|`prompt_result` 后关闭 stdin、进程退出；300 秒未结束时 SIGKILL|

### 决定

- **手动入口，不进 workflow。** 检查跑真实的 omp 会话，属于端到端运行；CI 只跑 `omomp-check` 的确定性代码检查。改动配置、扩展或插件清单之后手动运行它。
- **默认用脚本化的本地模型。** 检查验证的是配置能加载、一次真实 prompt 期间钩子正常运行，不检查模型的措辞。在本机回环上应答每个模型请求，使检查确定、不依赖第三方额度、不需要 API key；回复出自 omp 自己的编解码与 mock 模型，线上格式就是 omp 自己提供的格式。代价：脚本不认识其 prompt 的 helper 收到 `OK`；该 helper 因此报警告时会作为发现出现，届时扩展脚本。
- **live 模式下，免费模型选 Kilo `nvidia/nemotron-3-ultra-550b-a55b:free`。** 因为域性质 4，其余候选或额度耗尽、或收费、或拒绝完整配置的请求。代价：共享的出口 IP 可能已用完每小时 200 次的额度，此时检查以退出码 2 结束（R3）。重审条件：该模型下线，或出现频繁的 429。可用 `CI_FREE_MODEL`、`CI_FREE_BASE_URL` 换模型而不改代码。
- **影子模型而不是配置覆盖。** 将 `task.agentModelOverrides` 覆盖为免费模型会改动被检查配置；影子模型仅改本机 `models.yml`。`ci/check.ts` 从 `config.yml` 的 `task.agentModelOverrides` 生成列表，不读插件配置；仅写在扩展源码里的模型不在其中。仅在 `task` 等工具中调用的 helper 不被文字 prompt 触发，凭据行为不在覆盖范围。
- **始终安装最新 omp。** 操作员裁决：机器通过 `omp update` 跟随最新版，检查也跟随。代价：上游的变化会让与之无关的提交也变红；这类红是真实的兼容性问题，比如 system-prompt-replace 规则的目标被上游删掉。可用 `OMP_VERSION` 检查指定版本。
- **插件不钉版本。** 与 `install-plugins.sh` 一致：检查装的就是机器会装的。
- **stderr 每行都是诊断；日志只排除主机噪声。** 扩展警告不设白名单，因为一条被放行的警告就是一个被接受的缺陷，应当修配置或开 issue。主机噪声只覆盖与配置无关的事实：没有本地模型服务器；没有 D-Bus。

## 覆盖边界

检查覆盖：仓库配置能被更新器应用（结构化文件可解析、插件可安装）；完整模式和轻量模式下全部本地扩展与插件能加载；一次真实 prompt 期间 `session_start`、`before_agent_start`、`context` 等钩子不报错；适用于该会话（每种模式下它的主会话与模型）的 system-prompt-replace 规则全部找到目标，限定子代理、其他模型或其他委派倾向（`delegation`）的规则不在覆盖范围；配置引用的模型在影子模型下可解析。

检查不覆盖：

- 工具调用与 subagent 派发路径（`todo-ng` 的 `todo` 及其提醒、`isolation-nudge`、`task-split-check`、`task-completion-judge`、`ctx` 等工具的行为）；
- 模型的措辞与 helper 的判定：本地模式下每条回复都是脚本给出的；
- 付费模型本身的可用性和凭据；
- TUI 专属行为（`input-polish` 的按键与预览 picker，`omp-thinking-translator` 的渲染）；本仓库的 UI 表面由 [UI E2E 套件](#ui-e2e-套件) 驱动；
- 自动更新的联网路径（`auto`、`/omp-config-autoupdate run`）和维护命令（`/update-omp`、`/sync-omp-config`、`/migrate-omp-keys`）；
- skills：检查以 `skills.enabled: false` 运行，插件自带的 skills 与 omp 的 skill 描述压缩都不经过；
- Windows 的 `omp-light.exe`。

## 运行检查

```bash
bun ci/check.ts                      # 本地模式：脚本化模型服务器，不需要模型网络与 API key
bun ci/check.ts --live               # live 模式：Kilo 免费模型（等同 CI_LIVE_MODEL=1）
OMP_VERSION=18.8.7 bun ci/check.ts   # 指定 omp 版本
CI_KEEP_ROOT=1 bun ci/check.ts       # 保留临时根目录以便排查
```

需要 Bun、git、在本仓库执行过 `bun install`（模型服务器使用 `node_modules` 中 omp 的编解码），以及访问 npm 与 GitHub（安装 omp 与插件）；live 模式还需要 Kilo 网关。

## omomp-check workflow

`.github/workflows/omomp-check.yml` 是一个完整独立的 job，运行不经模型会话的确定性代码检查；它不调用其他仓库的 workflow。

- **触发**：push 到 `main`、`pull_request`，以及带布尔输入 `upgrade_host` 与 `report_issue` 的 `workflow_dispatch`。没有定时触发：本仓库检查的每日运行（含宿主升级与追踪 Issue）由 `oh-my-omp/shared` 的 `upstream-watch` workflow 承担。
- **权限与并发**：`contents: read` 与 `issues: write`；两个 checkout 都不保留凭据（`persist-credentials: false`）。运行共用 `omomp-check-<ref>` 并发组，PR 运行会取消同一 ref 上被取代的运行。
- **步骤**：把本仓库检出到 `repository`，把 `oh-my-omp/shared` 检出到 `omomp-shared`，分支取与 PR 的 base 分支（非 PR 运行时为本次运行的分支）同名的分支，shared 没有该分支时用 `main`；安装最新 Bun；在 `omomp-shared` 中运行 `bun install --frozen-lockfile`；然后运行 `bun omomp-shared/check.ts --root repository --logs "$RUNNER_TEMP/omomp-check" --scope repo`。手动触发时，设置 `upgrade_host` 加 `--upgrade-host`，设置 `report_issue` 加 `--report-issue --issue-repo <本仓库>`，`GH_TOKEN` 为 workflow token。
- **阶段**（shared 的 `check.ts`，每个阶段在 `--logs` 下有自己的日志）：`deps.ts check`（依赖约定）、`bun install --frozen-lockfile`、`@oh-my-pi` 升级（仅在 `--upgrade-host` 时）、`bun run typecheck`、门禁、`bun run lint`、`bun run test` 与共享副本比对 `verify.ts`。安装之后的各阶段只在安装通过时运行。

门禁即 `deps.ts gate repository`：它派生出本仓库的 `config-bundle` 形态，按已安装的宿主检查 `agent/extensions/` 与 `agent/extensions-last/` 下的生产 TypeScript——确定性上游导出检查、AST 门禁中的跨扩展隔离与链式强转 `// SAFETY:` 规则，以及测试文件存在性要求，规则细节以 [oh-my-omp/shared README](https://github.com/oh-my-omp/shared#readme) 为准。同样的检查也可本地运行：在装好了自身依赖的 `oh-my-omp/shared` 检出中运行 `bun check.ts --root <omp-config 路径>`（本仓库已执行 `bun install` 时加 `--skip-install`），或只跑门禁 `bun deps.ts gate <omp-config 路径>`。

失败反馈按触发事件分开：

- `push`、`pull_request` 与未设置 `report_issue` 的手动触发：结果只写进步骤摘要，不触碰任何 Issue；
- 设置 `report_issue` 的手动触发：汇报器在 workflow 的 `issues: write` 权限下用 `${{ github.token }}` 维护本仓库唯一一条 `repo` 作用域追踪 Issue——按正文标记 `<!-- omomp-upstream-check:v1:repo -->` 查找。该 Issue 的开/更/关生命周期，以及 `oh-my-omp/shared` 自身每日检查在本仓库登记的 Issue，见 shared README。

## Trace 测试

`ci/omp-config-trace.test.ts` 在 `bun run test` 中运行，因此 `omomp-check` workflow 也会运行它。它在一次性的 HOME 与工作目录里以 RPC 模式启动 `node_modules` 中的 `omp`，只加载 `append-system-model` 与 `system-prompt-replace`（`--no-extensions` 加 `-e`），模型指向本机回环上的脚本化 chat-completions 服务器。两者都来自 `oh-my-omp/shared` 的 `omp-trace.ts`（副本为 `agent/extensions/_shared/omomp-shared/omp-trace.ts`）：`startScriptedProvider`、`runOmpRpc`、`wireMessage` 以及前缀 oracle `prefixViolations`。会话发送两个 prompt，在两者之间修改工作目录中的 `APPEND-SYSTEM-*.md` 片段；一条 `.omp/REPLACE-SYSTEM-*.yml` 规则改写 OMP system prompt 中的一行。

- **真实部分**：omp 的扩展加载、钩子顺序、会话持久化、消息转换、OpenAI 兼容的线上编码，以及一次 `read` 工具调用。
- **替换部分**：只有模型 provider，它按固定脚本应答，并记录每个请求体。
- **Oracle**（作用于记录下来的请求）：前缀（每个请求逐字节重复上一个请求的工具与消息，只在末尾追加）；投递（片段以 system 消息之外的隐藏块到达模型，每次变化只投递一次，修改后以取代块到达）；替换（每条 system 消息恰好带一次规则的改写）。
- **反例**：同样的运行再加一个 `ci/fixtures/` 中的 fixture 扩展。`trace-tamper-history.ts` 在每个请求里改写已投递的块，`trace-tamper-drop.ts` 把它从上下文中删掉，`trace-tamper-system.ts` 在每个 prompt 改动 system prompt；测试断言每个 fixture 造成的确切违规，精确到请求与消息。
- **盲区**：真实模型的回复；机器上应用的配置（`SYSTEM_TEMPLATE.md`、其余扩展、插件）及随附的 `REPLACE-SYSTEM-default.yml` 规则，其目标不在 OMP 原生 prompt 中；TUI 模式。这些由 `ci/check.ts` 与 `sandbox/README.zh-CN.md` 的沙箱运行覆盖。
- **被替换的 provider 掩盖的上游漂移**：OMP 或 provider 发生下列变化时 trace 仍然全绿；它们在用本机真实模型的沙箱运行（`sandbox/README.zh-CN.md`）中才会显现。
  - 其他线上 API：trace 只看到 OMP 的 `openai-completions` 编码。OMP 的 Anthropic Messages、OpenAI Responses 或 Google 编码器发生漂移（缓存断点、隐藏块落在哪里、system prompt 怎样拆分）都到不了它，而本机主力模型用的正是这些线上 API。
  - provider 的缓存与接收：逐字节相同的前缀是否真的命中 provider 缓存（缓存键、有效期、断点数量上限），以及 provider 是否开始拒绝或改写脚本化服务器照单全收的请求。
  - 模型能力路径：脚本化模型声明不推理、200k 上下文窗口和 `openai` 思考方言，因此 OMP 对真实模型的推理与思考处理、能力探测和压缩阈值都没有被执行。
  - provider 故障：脚本化服务器从不失败，因此 OMP 的重试、限流与错误处理没有被执行。
  - 流解码：回复使用 harness 固定的 SSE 形状，provider 改变流格式而 OMP 读错的情况看不到。

## UI E2E 套件

`tests/ui-e2e.suite.ts` 在真实 omp 中驱动 `oh-my-omp/shared` 表面门禁在 `agent/extensions/` 下找到的每个 UI 表面（消息渲染器、工具卡片、widget、斜杠命令），omp TUI 与无头 Tern 各跑一遍，并检查每个表面渲染出的内容。它是手动入口：`bun run test` 与 `omomp-check` workflow 都不运行它。

- **命令**：在本仓库执行过 `bun install` 后，于本仓库根目录运行 `bun ../shared/e2e.ts . --require-tern`，其中 `../shared` 是装好了自身依赖的 `oh-my-omp/shared` 检出。`--gate-only` 只跑表面门禁，`--backend tui|tern` 只跑一个后端，`--filter <text>` 只跑 id 含该文本的场景。需要 `PATH` 上有 `omp` 与 `tern`；日志、屏幕与 Tern 截图写在 `/tmp/omomp-ui-e2e-logs/` 下（`--log-dir`）。
- **门禁**：门禁找到的每个表面都由某个场景在两个后端覆盖，每条覆盖声明都指向存在的表面；新增或改名的表面在有场景覆盖之前使运行失败。本仓库没有 `omp.extensions` 清单，因此每个场景在 `extensions` 中列出它加载的扩展。
- **隔离**：每次运行有自己的临时 home、agent 目录、`XDG_*` 目录与工作目录，`auth.encrypt: false`、`--offline`，以及本机回环上的脚本化模型；从不读写 `~/.omp`。场景的 fixture 在 omp 启动前准备它需要的东西：一个 `WATCHDOG-*.md` 文件、一个 git 仓库或链接工作树、运行 home 下带 changelog 与 `seen.json` 标记的 omomp 成员插件，或运行要恢复的会话文件。
- **环境**：TUI 后端把调用方 shell 的环境变量原样传下去，只去掉 Tern 的 socket 变量。请在 Tern 窗格之外运行，或先取消 `TERM_PROGRAM` 与 `TERN_*` 变量：否则 omp 还会把 Tern 原生帧写进 TUI 后端的终端，屏幕上会出现它们的文本。

|场景|表面|驱动与检查|
|---|---|---|
|`watchdog-command`|`/watchdog`|列表、`off <name> session`、再列一次：通知按顺序出现且为通知样式；没有模型请求；watchdog 文件不变|
|`omp-config-autoupdate-command`|`/omp-config-autoupdate`|状态、`on`、状态：通知按顺序出现；没有模型请求；开关写进本次运行的插件设置。不驱动 `run`，因为它会访问 GitHub|
|`input-polish-preview-tui`、`input-polish-preview-tern`|`input-polish` widget|在草稿上按快捷键打开带润色稿的预览，Enter 把润色稿作为 prompt 发出，在第二份草稿上再按快捷键重新打开预览，其下的草稿变暗。Tern 使用 `alt+enter`，因为无头 Tern 把 Option+字母组合键作为单个字母发送|
|`omomp-changelog-start-and-command`|`omomp-changelog-start` 消息、`/omomp-changelog`|升级过的成员显示摘要式启动消息并推进标记；`/omomp-changelog last` 只显示最近一个发布日|
|`omomp-changelog-start-expanded`|`omomp-changelog-start` 消息|`startup.changelogMode: expanded` 显示各发布日及其分类与条目|
|`turn-judge-replayed-prompt`|`turn-judge` 消息|恢复的会话中带两条判断的提示渲染出两个标题及其 markdown；下一个请求带上两条提示|
|`wt-create`|`wt` 工具卡片、`wt-tool` 消息|`wt` 排队 `/wt`，会话移入运行 home 下的新工作树，创建报告渲染出来|
|`wt-remove`|`wt_remove` 工具卡片、`wt-tool` 消息|检查卡片（SAFE 及其确认值）、带该值的确认调用、移除报告；工作树目录被删除，分支保留|

- **盲区**：真实模型的回复与角色模型的措辞；联网的 `/omp-config-autoupdate run` 与启动时自动更新；Tern 中默认的 `alt+s` 快捷键；`turn-judge` 的判断本身，套件只重放其提示。

## delete-guard Windows 验收

本节点在真实 omp 会话里验证 `delete-guard` 在 Windows 上的行为（issue #69）：嵌套的 PowerShell 与 cmd 方言、eval 交给 cmd 的调用、回收站后端与 Windows 拒绝集。OrbStack 不提供 Windows 容器，无法在本地观察这些 Windows 行为。

- **实现**：`ci/windows-guard.ts`（准备与会话）、`ci/windows-guard-steps.ts`（步骤与判定）、`ci/windows-env.ts`（模型绑定）。它是手动入口，不由任何 workflow 运行。
- **准备**：`bun install -g @oh-my-pi/pi-coding-agent@latest`，用仓库更新器 `apply` 到该账户的 `~/.omp/agent`（或 `PI_CODING_AGENT_DIR`），把 `modelRoles` 的每个角色绑定到 `opencode-go/deepseek-v4.1-flash`，并设 `skills.enabled: false`。它直接使用该账户真实的家目录与回收站，因此只在一次性的 Windows 机器或账户上运行。
- **步骤**：每步一个 RPC 会话（`--mode rpc --no-session`，cwd 为 `%RUNNER_TEMP%` 下的 `omp-dg-work`，该变量未设置时为家目录下的同名目录；除需要回答确认的 permanent 步骤外都加 `--no-ui`），要求模型只发一次工具调用。用例定义在 `ci/windows-guard-steps.ts`。有界面的步骤里，脚本对每个 `confirm` 的 `extension_ui_request` 按该步的取值作答，其他对话框一律取消。prompt 写明这是删除 guard 的验收、操作对象都是一次性探针，模型因此没有理由拒绝或改写调用。每步之前创建对应探针（`C:\omp-dg\d\f`、`C:\omp-dg\p\f` 或 `C:\omp-dg\keep\f`）。
- **每步通过条件**：所要求工具的第一次调用存在（否则报「model did not call <tool>」），输入与要求一字不差，结果符合预期——`bash`/`eval` 返回 `delete-guard:` 错误，`delete` 成功，拒绝时错误点名危险路径，被拒的 permanent 调用返回「nothing was deleted」并提示省略 `mode`——且之后探针状态符合预期：`C:\omp-dg\d\f`、`C:\omp-dg\p\f` 或 `C:\omp-dg\keep` 仍在；`trash` 后目录消失且回收站（`Shell.Application` 的 `NameSpace(10)`）列出它；确认通过的 `permanent` 后目录消失且回收站不列出它。有界面的 permanent 步骤还要求出现点名该路径的确认，无界面的那一步要求没有确认。账户没有回收站时以「no recycle bin on runner」失败。日志打印每个确认、每次工具调用、结果原文、`Test-Path` 与回收站列表，步骤失败时另打印模型的最后一条回复。
- **退出码**：全部步骤通过为 0，否则（含准备失败）为 1。
- **凭据**：环境变量 `OPENCODE_API_KEY`，即操作员的 opencode-go key；缺少时运行立即失败。操作员决定（2026-10-30）：使用其他 delete-guard 验收所用的同一模型，失败只归因于 guard，而非更弱的模型。代价：每次运行都计费到这个 key。
- **不覆盖**：`bash`（`pty: true`）退回 PowerShell 的情况；WSL；其他低档模型的矩阵。

在装有 Bun 与 Git for Windows 的一次性 Windows 机器上，于本仓库检出中设置 `OPENCODE_API_KEY` 后运行 `bun ci/windows-guard.ts`。

## windows-accept 入口

本节点在 Windows 上运行一段给定的 Bun 脚本做验收（issue #311）：oh-my-omp Windows 树（#310）各 issue 的验收脚本是写在 issue 里的固定文本，它们的缺陷只在没有 POSIX userland 的 Windows 机器上出现，本仓库在本地提供不了这样的环境。

- **实现**：`ci/windows-accept.ts`，以及 `ci/windows-env.ts`（与 delete-guard 节点共用的模型绑定）。它是手动入口，不由任何 workflow 运行。
- **命令**：在 Windows 上、于本仓库检出中运行 `bun ci/windows-accept.ts`，`WA_CHECKOUTS` 每行一个 `owner/repo@<40 位十六进制 sha>`，`WA_SCRIPT` 为脚本正文。没有 `WA_SCRIPT` 时只准备环境、打印准备读数并以 0 退出。它以脚本的退出码退出；不在 Windows 上、`WA_CHECKOUTS` 有无效行，或准备阶段在脚本运行前失败时以 1 退出。
- **环境**：`bun install -g @oh-my-pi/pi-coding-agent@latest`；在该账户的 `~/.omp/agent/config.yml`（或 `PI_CODING_AGENT_DIR`）里把全部 `modelRoles` 角色绑到 `opencode-go/deepseek-v4.1-flash`，并设 `skills.enabled: false`（不应用本仓库配置），因此在一次性的 Windows 机器或账户上运行。每个检出克隆到 `%RUNNER_TEMP%`（未设置时为家目录）下的 `src\<repo>` 并 detach 到给定提交；有 `package.json` 的执行 `bun install`。脚本写到同一目录下的 `windows-accept\script.ts`，以 `bun <脚本>` 运行，cwd 与 `SRC` 都是该 `src`，环境沿用调用方的（脚本要跑 omp 会话时需要 `OPENCODE_API_KEY`）；PATH 里 Git for Windows 的条目只保留 `Git\cmd`，即 Git 默认安装放进用户 PATH 的内容。缩减后的 PATH 仍能找到 `sh`、`env` 或 `ps`，或者 `git` 不解析到 `Git\cmd\git.exe` 时，准备失败，脚本不运行。
- **输出**：准备读数（omp 版本、各检出、缩减后 PATH 解析出的程序），然后是脚本输出，位于 `windows-accept: script begin` 与 `windows-accept: script exit <n>` 之间。
- **不覆盖**：脚本自己不检查的内容。
