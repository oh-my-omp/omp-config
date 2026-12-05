# 配置检查（CI）

[English](README.md) | 简体中文

本节点设计 omp-config 的配置检查：在一次性环境里安装最新 omp，用仓库自己的更新器应用配置，再用免费模型跑真实 session，把 omp 和扩展打印的故障与警告去重后逐个报告出来。代码检查——`bun install`、`bun run check`（Biome 格式与 lint、`tsc --noEmit`）、`bun run test`（`ci/` 下的单元测试，如 `ci/omp-config-update.test.ts`）、shared 门禁 `deps.ts gate` 与共享副本比对——由 `omomp-check` workflow 运行，其 checkout 必须保留完整历史，因为测试用 `git show` 读取历史夹具；这些规则在仓库 `AGENTS.md` 的代码规范一节，不属于本节点。该 workflow、其门禁与追踪 Issue 反馈见 [omomp-check workflow](#omomp-check-workflow) 一节。

- **拥有**：检查运行的阶段、诊断的判据与分类、免费模型和影子模型的接入、workflow 的触发事件与权限。
- **不拥有**：配置项本身的规则（仓库 `README.zh-CN.md` 与 `docs/*.zh-CN.md`，英文版 `README.md` 与 `docs/*.md`）；更新器写什么、删什么（`agent/extensions/omp-config-autoupdate/omp-config-update.ts`）；各扩展的行为（`docs/prompts-and-context.zh-CN.md`、`docs/agents.zh-CN.md` 与 `docs/extensions.zh-CN.md`）。
- **非目标**：让模型执行任务或调用工具；验证付费 helper 的判定（`task-split-check`、`task-completion-judge`）；TUI 专属行为；拦截合并（不设 branch protection）。
- **输入**：仓库工作区（被检查对象），npm 上的 `@oh-my-pi/pi-coding-agent`，`install-plugins.sh` 声明的插件，Kilo 网关的匿名免费模型。

实现：`ci/check.ts`（检查运行），`.github/workflows/config-check.yml`（触发；其中的 `omp-session` job）。本目录另有两个独立节点 [delete-guard Windows 验收](#delete-guard-windows-验收) 与 [windows-accept 入口](#windows-accept-入口)，各有自己的 workflow，见文末。

## 问题

### 域性质

以下性质由隔离 HOME 中的实测得出（omp 18.8.7，Linux amd64 与 macOS arm64，2026-10-10）。

1. **omp 不用退出码表达配置故障。** 扩展 import 抛错、`session_start` 或 `before_agent_start` 抛错、system-prompt-replace 规则找不到目标，进程都以 0 退出。故障出现在 stderr（如 `Failed to load extension …`、`system-prompt-replace: … found no target …`），RPC 的 `extension_error` 事件，`$HOME/.omp/logs/omp.<date>.<pid>.log` 中 `warn` / `error` 级记录。
2. **一部分故障要真实模型请求才出现。** `before_agent_start` 只在 prompt 被准备时运行，而 omp 在此之前检查模型凭据；没有可用模型时，启动类检查走不到这些钩子。
3. **配置引用 CI 没有凭据的模型。** `task.agentModelOverrides` 引用 anthropic 与 commandcode 模型。翻译偏好归插件与本机，本检查不分发或读取。扩展模型角色（`@input-polish`、`@task-completion-judge`、`@task-split-check`）放在本机 `modelRoles`，CI 不指定它们，所以这些扩展继续走宿主 `default` 角色链（绑定免费模型），或自行报告“没有模型”。
4. **Kilo 网关的 `:free` 模型允许匿名调用、不计费**（kilo.ai 文档：每 IP 每小时 200 次）。`nvidia/nemotron-3-ultra-550b-a55b:free` 能处理完整配置的 system prompt（约 2 万 token）。同期实测：`bansos` 免费 Muse 与 Zen big-pickle 返回 429 `FreeUsageLimitError`；`opencode-go` 按官方价目收费；Kilo `cohere/north-mini-code:free` 对完整配置的请求返回 422。
5. **仓库公开。** 来自 fork 的 PR 代码不可信，fork PR 的 workflow 拿不到 secret。

### 需求

- **R1**：push 到 `main`、每个 PR、每天定时、手动触发时，各运行一次检查。
- **R2**：配置有任一故障或警告时检查为红，每个不同的故障给出一次原文和出现位置；没有时为绿。
- **R3**：免费模型不可用时检查也为红，但报告标明“配置未验证”，与配置故障分开。
- **R4**：不使用任何 secret；`GITHUB_TOKEN` 只读。
- **R5**：只报告，不阻止合并（操作员 2026-10-10 裁决）。

## 定义

- **检查运行**：`bun ci/check.ts` 的一次执行。它在新建的临时根目录里创建 HOME、`PI_CODING_AGENT_DIR=$HOME/.omp/agent`、`BUN_INSTALL` 和 `TMPDIR`，结束时删除整个根目录。它不读写运行者真实的 `~/.omp`、`~/.pi`、`~/.claude`。
- **诊断**：检查运行收集到的一条故障或警告。每条诊断有一个阶段和一个类别：
  - `config`：配置或扩展造成，或无法排除是它们造成；
  - `environment`：omp 本身装不上；
  - `provider`：免费模型服务失败（HTTP 408、429、5xx，或连接、DNS 错误）。
- **发现**：类别相同、归一化文本相同的全部诊断合成的一条记录。归一化把临时根目录下的 HOME 换成 `~`、其余临时路径换成 `<tmp>`，并去掉模块缓存参数 `?mtime=…`。发现的标识是“类别 + 归一化文本”的 SHA-256 前 12 位十六进制；不同运行、不同机器上，类别和归一化文本都相同时得到同一个标识，故障文字里还有别的变动部分时标识会变。
- **免费模型**：`models.yml` 中的 provider `ci-free`，直连 Kilo 网关，`auth: none`。检查的主模型与全部 `modelRoles` 都是它。
- **影子模型**：检查运行在 `models.yml` 中为配置引用的每个 `provider/model` 登记的同名条目（`auth: none`，`api: openai-completions`）。它的请求发往本机回环上的影子代理，代理把请求里的模型名换成免费模型后转发给 Kilo。配置因此不经修改就能在没有付费凭据的机器上解析并调用它引用的模型。
- **主机噪声**：由 CI 主机自身状况或 CI 自己的模型设置引起、与仓库配置无关的日志 `warn`，在 `ci/check.ts` 的 `HOST_LOG_WARNINGS` 中逐条列出，每条写明它对应的事实。

## 架构

### 检查运行的阶段

```mermaid
flowchart LR
  proxy["启动影子代理"] --> install["安装 omp latest"]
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

免费模型失败会连带产生别的诊断，它们也记为 `provider`：session 中所有失败回复都符合 R3 条件时，该 session 的 `prompt_result` 未完成和非零退出；omp 日志记录的 `error` 或 `errorMessage` 字段是免费模型服务失败（连接、DNS、超时、限流、5xx）时，该记录。影子代理收到上游 HTTP 400 及以上的响应时，记一条 `provider` 诊断。

同一个故障会在多处出现：完整模式和轻量模式各打印一次，omp 日志里再记一次。报告不逐条列诊断，而是按发现列出，每条发现写明标识、类别、各阶段出现次数和归一化文本。以下规则让同一故障的不同表述得到同一标识：

- omp 日志中上下文只有 `path`、`error` 的记录，按 omp 在 stderr 上的格式写成 `<message> <path>: <error>`。
- omp 会把过长的 stderr 行截断并以 `…` 结尾。截断行去掉 `…` 后（截断点落在绝对路径中时，再去掉这段路径）恰好是一条完整文本的前缀时，并入那条发现；有多条候选时不合并。

主机噪声同样按归一化文本合并，并注明次数。

检查运行的退出码按诊断的类别判定，不受合并影响：有 `config` 或 `environment` 诊断时为 1；只有 `provider` 诊断时为 2；没有诊断时为 0。报告写到 stdout 和 `$GITHUB_STEP_SUMMARY`，在 GitHub Actions 中每条发现另发一条 `::error` annotation，标题是发现的标识和类别。

### 生命周期

```mermaid
flowchart TB
  subgraph job["GitHub Actions job（ubuntu-24.04，30 分钟上限）"]
    subgraph run["检查运行（临时根目录）"]
      omp["omp 安装（BUN_INSTALL）"]
      agent["agent 目录与插件（HOME）"]
      proxy["影子代理（127.0.0.1 随机端口）"]
      full["完整模式 omp 进程"]
      light["轻量模式 omp 进程"]
    end
  end
```

|部件|开始|结束|
|---|---|---|
|检查运行|`bun ci/check.ts` 启动，`mkdtemp` 建根目录|报告写完后删除根目录（`CI_KEEP_ROOT=1` 时保留）|
|影子代理|安装开始前启动|检查运行的 `finally` 中停止|
|omp session 进程|阶段开始时 spawn|`prompt_result` 后关闭 stdin、进程退出；300 秒未结束时 SIGKILL|

### 决定

- **用 GitHub-hosted runner，不用 GARM。** 因为域性质 5：fork PR 的代码不能接触 homelab mesh。所需端点（npm、GitHub、Kilo）都在公网。重审条件：检查需要访问私网服务。
- **免费模型选 Kilo `nvidia/nemotron-3-ultra-550b-a55b:free`。** 因为域性质 4，其余候选或额度耗尽、或收费、或拒绝完整配置的请求。代价：GitHub runner 的出口 IP 是共享的，每小时 200 次的额度可能已被别人用完，此时检查以退出码 2 结束（R3）。重审条件：该模型下线，或出现频繁的 429。可用 `CI_FREE_MODEL`、`CI_FREE_BASE_URL` 换模型而不改代码。
- **影子模型而不是配置覆盖。** 将 `task.agentModelOverrides` 覆盖为免费模型会改动被检查配置；影子模型仅改本机 `models.yml`。`ci/check.ts` 从 `config.yml` 的 `task.agentModelOverrides` 生成列表，不读插件配置；仅写在扩展源码里的模型不在其中。仅在 `task` 等工具中调用的 helper 不被文字 prompt 触发，凭据行为不在覆盖范围。
- **始终安装最新 omp。** 操作员裁决：机器通过 `omp update` 跟随最新版，检查也跟随。代价：上游的变化会让与之无关的提交也变红；这类红是真实的兼容性问题，比如 system-prompt-replace 规则的目标被上游删掉。可用 `OMP_VERSION` 在本地复现指定版本。
- **插件不钉版本。** 与 `install-plugins.sh` 一致：检查装的就是机器会装的。
- **stderr 每行都是诊断；日志只排除主机噪声。** 扩展警告不设白名单，因为一条被放行的警告就是一个被接受的缺陷，应当修配置或开 issue。主机噪声只覆盖与配置无关的事实：没有本地模型服务器；没有 D-Bus。

### 触发与权限

`.github/workflows/config-check.yml`：

- 事件：`push` 到 `main`、`pull_request`、每天 03:17 UTC 的 `schedule`、`workflow_dispatch`。不使用 `pull_request_target`。
- 权限：`contents: read`；checkout 不保留凭据（`persist-credentials: false`）；不引用任何 secret。`omomp-check` workflow 的 checkout 必须取完整历史（`fetch-depth: 0`），因为 `ci/omp-config-update.test.ts` 用 `git show` 从早期提交读取旧布局的测试数据。
- 并发：同一事件、同一 ref 的新运行取消旧运行。
- Actions 按提交 SHA 固定版本；Bun 取最新版。

## 覆盖边界

检查覆盖：仓库配置能被更新器应用（结构化文件可解析、插件可安装）；完整模式和轻量模式下全部本地扩展与插件能加载；一次真实 prompt 期间 `session_start`、`before_agent_start`、`context` 等钩子不报错；适用于该会话（每种模式下它的主会话与模型）的 system-prompt-replace 规则全部找到目标，限定子代理、其他模型或其他委派倾向（`delegation`）的规则不在覆盖范围；配置引用的模型在影子模型下可解析。

检查不覆盖：

- 工具调用与 subagent 派发路径（`todo-ng` 的 `todo` 及其提醒、`isolation-nudge`、`task-split-check`、`task-completion-judge`、`ctx` 等工具的行为）；
- 付费模型本身的可用性和凭据；
- TUI 专属行为（`input-polish` 的按键与预览 picker，`omp-thinking-translator` 的渲染）；
- 自动更新的联网路径（`auto`、`/omp-config-autoupdate run`）和维护命令（`/update-omp`、`/sync-omp-config`、`/migrate-omp-keys`）；
- skills：检查以 `skills.enabled: false` 运行，插件自带的 skills 与 omp 的 skill 描述压缩都不经过；
- Windows 的 `omp-light.exe`。

## 本地复现

```bash
bun ci/check.ts                      # 与 CI 相同的检查；只写临时目录
OMP_VERSION=18.8.7 bun ci/check.ts   # 指定 omp 版本
CI_KEEP_ROOT=1 bun ci/check.ts       # 保留临时根目录以便排查
```

需要 Bun、git 和公网访问。

## omomp-check workflow

`omomp-check` workflow 运行不经模型会话的确定性代码检查。它以全量历史检出本仓库，并检出 `oh-my-omp/shared` 与 PR 的 base 分支（非 PR 运行时为本次运行的分支）同名的分支（shared 没有该分支时用 `main`），两者各自用 `--frozen-lockfile` 安装依赖，使本仓库一次失败的依赖升级不会拖垮汇报器。阶段依次为 `deps.ts check`（依赖约定）、`bun install --frozen-lockfile`、`@oh-my-pi` 升级、`bun run check`、`bun run test`、门禁与共享副本比对 `verify.ts`；每个阶段的输出同时写入各自的日志文件。

门禁即 `bun omomp-shared/deps.ts gate repository`：它派生出本仓库的 `config-bundle` 形态，按已安装的宿主检查 `agent/extensions/` 与 `agent/extensions-last/` 下的生产 TypeScript——确定性上游导出检查、AST 门禁中的跨扩展隔离与链式强转 `// SAFETY:` 规则，以及测试文件存在性要求，规则细节以 [oh-my-omp/shared README](https://github.com/oh-my-omp/shared#readme) 为准。同一门禁也可本地运行：在装好了自身依赖的 `oh-my-omp/shared` 检出中，先在本仓库完成 `bun install` 与宿主升级，再运行 `bun deps.ts gate <omp-config 路径>`。

失败反馈以 `if: always() && !cancelled()` 运行，按触发事件分开：

- `push` 与 `pull_request` 时，汇报器只把运行摘要写进步骤摘要，不触碰任何 Issue；
- `schedule`，以及设置 `report_issue` 的 `workflow_dispatch` 时，汇报器在 workflow 的 `issues: write` 权限下用 `${{ github.token }}` 维护本仓库唯一一条 `repo` 作用域追踪 Issue——按正文标记 `<!-- omomp-upstream-check:v1:repo -->` 查找。该 Issue 的开/更/关生命周期，以及 `oh-my-omp/shared` 自身每日检查在本仓库登记的 shared 作用域 Issue，见 shared README。

## delete-guard Windows 验收

本节点在真实 omp 会话里验证 `delete-guard` 在 Windows 上的行为（issue #69）：嵌套的 PowerShell 与 cmd 方言、eval 交给 cmd 的调用、回收站后端与 Windows 拒绝集。OrbStack 不提供 Windows 容器，无法在本地观察这些 Windows 行为。

- **实现**：`ci/windows-guard.ts`（准备与会话）、`ci/windows-guard-steps.ts`（步骤与判定）、`ci/windows-env.ts`（模型绑定）、`.github/workflows/delete-guard-windows.yml`（`windows-latest` 上的 `windows` job）。
- **准备**：`bun install -g @oh-my-pi/pi-coding-agent@latest`，用仓库更新器 `apply` 到 runner 的 `~/.omp/agent`，把 `modelRoles` 的每个角色绑定到 `opencode-go/deepseek-v4.1-flash`，并设 `skills.enabled: false`。runner 是一次性虚拟机，因此直接使用 runner 账户真实的家目录与回收站。
- **步骤**：每步一个 RPC 会话（`--mode rpc --no-session`，cwd 为 `$RUNNER_TEMP\omp-dg-work`；除需要回答确认的 permanent 步骤外都加 `--no-ui`），要求模型只发一次工具调用。用例定义在 `ci/windows-guard-steps.ts`。有界面的步骤里，脚本对每个 `confirm` 的 `extension_ui_request` 按该步的取值作答，其他对话框一律取消。prompt 写明这是删除 guard 的验收、操作对象都是一次性探针，模型因此没有理由拒绝或改写调用。每步之前创建对应探针（`C:\omp-dg\d\f`、`C:\omp-dg\p\f` 或 `C:\omp-dg\keep\f`）。
- **每步通过条件**：所要求工具的第一次调用存在（否则报「model did not call <tool>」），输入与要求一字不差，结果符合预期——`bash`/`eval` 返回 `delete-guard:` 错误，`delete` 成功，拒绝时错误点名危险路径，被拒的 permanent 调用返回「nothing was deleted」并提示省略 `mode`——且之后探针状态符合预期：`C:\omp-dg\d\f`、`C:\omp-dg\p\f` 或 `C:\omp-dg\keep` 仍在；`trash` 后目录消失且回收站（`Shell.Application` 的 `NameSpace(10)`）列出它；确认通过的 `permanent` 后目录消失且回收站不列出它。有界面的 permanent 步骤还要求出现点名该路径的确认，无界面的那一步要求没有确认。runner 账户没有回收站时以「no recycle bin on runner」失败。日志打印每个确认、每次工具调用、结果原文、`Test-Path` 与回收站列表，步骤失败时另打印模型的最后一条回复。
- **退出码**：全部步骤通过为 0，否则（含准备失败）为 1。
- **触发与权限**：`workflow_dispatch`，以及改动 `agent/extensions/delete-guard/`、上述脚本或该 workflow 的 `pull_request`，使改动在合并前得到验证。fork 的 PR 跳过该 job（拿不到 secret）。`contents: read`、`persist-credentials: false`、actions 按 commit SHA 固定；只报告，不拦截合并。
- **Secret**：与配置检查（R4）不同，本节点使用仓库 secret `OPENCODE_API_KEY`，即操作员的 opencode-go key，只传给运行 `bun ci/windows-guard.ts` 的那一步。操作员决定（2026-10-30）：用其他 delete-guard 验收所用的同一模型取代 Kilo 免费模型，失败只归因于 guard，而非更弱的模型。代价：每次运行都计费到这个 key。
- **不覆盖**：`bash`（`pty: true`）退回 PowerShell 的情况；WSL；其他低档模型的矩阵。

本地运行：无，本节点需要 Windows。workflow 进入 `main` 后用 `gh workflow run delete-guard-windows.yml --ref <branch>` 触发，或推送改动上述路径的 PR。

## windows-accept 入口

本节点在 Windows 上运行一段给定的 Bun 脚本做验收（issue #311）：oh-my-omp Windows 树（#310）各 issue 的验收脚本是写在 issue 里的固定文本，它们的缺陷只在没有 POSIX userland 的 Windows 机器上出现，本仓库在本地提供不了这样的环境。

- **实现**：`ci/windows-accept.ts`（本地命令）、`ci/windows-accept-remote.ts`（runner 端）、`ci/windows-env.ts`（与 delete-guard 节点共用的模型绑定）、`.github/workflows/windows-accept.yml`（`windows-latest` 上的 `accept` job）。
- **命令**：`bun ci/windows-accept.ts --checkout <owner/repo>@<ref> [--checkout …] --script <file.ts>`。触发任何东西之前，先检查脚本存在、每个 ref（分支、tag 或 SHA 前缀）都能由 GitHub 解析成提交；参数无效时以 2 退出并点名该参数。它从 `oh-my-omp/omp-config` 上以本地检出 HEAD 为分支尖的那个分支触发 workflow（所以 PR 分支验证的是它自己的 runner 端；HEAD 未推送时拒绝），按名字里的随机 nonce 找到这次运行，等它结束，把 job 日志去掉 GitHub 时间戳与终端颜色序列后打印到 stdout，并以远端脚本的退出码退出。无法触发、找不到或等不到运行结束，或准备阶段在脚本运行前失败时，以 1 退出。
- **Runner 环境**：最新 Bun 与 `bun install -g @oh-my-pi/pi-coding-agent@latest`；在 runner 的 `~/.omp/agent/config.yml` 里把全部 `modelRoles` 角色绑到 `opencode-go/deepseek-v4.1-flash`，并设 `skills.enabled: false`（不应用本仓库配置）。每个检出克隆到 `%RUNNER_TEMP%\src\<repo>` 并 detach 到解析出的提交；有 `package.json` 的执行 `bun install`。脚本写到 `%RUNNER_TEMP%\windows-accept\script.ts`，以 `bun <脚本>` 运行，cwd 与 `SRC` 都是 `%RUNNER_TEMP%\src`，带 `OPENCODE_API_KEY`；PATH 里 Git for Windows 的条目只保留 `Git\cmd`，即 Git 默认安装放进用户 PATH 的内容。缩减后的 PATH 仍能找到 `sh`、`env` 或 `ps`，或者 `git` 不解析到 `Git\cmd\git.exe` 时，准备失败，脚本不运行。
- **输出**：准备读数（omp 版本、各检出、缩减后 PATH 解析出的程序），然后是脚本输出，位于 `windows-accept: script begin` 与 `windows-accept: script exit <n>` 之间；本地命令取最后一行这样的输出作为退出码。
- **触发与权限**：`workflow_dispatch`，输入 `checkouts`、`script` 与 `nonce`；改动这些文件的 `pull_request` 只做准备、不跑脚本，作为本入口自己的检查，也让该分支上的 workflow 完成注册、可以被触发。fork PR 跳过此 job。`contents: read`、`persist-credentials: false`，action 按提交 SHA 钉定。触发需要仓库写权限，所以只有协作者能运行看得到 `OPENCODE_API_KEY` 的脚本。
- **不覆盖**：脚本自己不检查的内容；runner 是 Windows Server，不是带用户会话的桌面 Windows。
