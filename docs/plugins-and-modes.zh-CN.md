# 插件

[返回首页](../README.zh-CN.md) · [English](plugins-and-modes.md) | 简体中文

## 插件（`install-plugins.sh`）

独立插件通过 `install-plugins.sh` 安装到 `~/.omp/plugins/`（必装项加默认注释掉的可选项，不固定版本号，`~/.omp/plugins/` 不纳入本仓库）。每个 omomp 插件声明为 `<url>#release`，机器安装的是它 `release` 分支的头，该分支由插件的每日发布移动，`main` 上未发布的改动不会装到机器上。下表只记录安装源与 omp-config 的集成关系；插件的用法与配置由链接指向的插件来源维护。

- 每次运行更新器都会按 `install-plugins.sh` 中声明的 spec 刷新全部必装项及每个已安装的可选项，并保留用户对每个已装插件的启用状态与 features 选择：
  - 缺失的必装插件执行 `omp install <spec>`；
  - 记录的 spec 与声明相同的已装插件（同一 GitHub owner/repo 且 `#ref` 相同，两边都不带 ref 也算相同；或以裸名声明、记录为版本范围的 npm 包）执行 `omp plugin upgrade <name>`：`#release` 与默认分支来源移到新提交，裸名 npm 包升到最新版，`enabled` 与 `enabledFeatures` 保持不变；
  - spec 变了的已装插件（换了 `#ref`、npm 版本或来源，或从不带 ref 的 URL 改声明为 `#release`）执行 `omp install <spec>`，原先停用的再执行 `omp plugin disable <name>`；features 按新 spec 求出。以范围、不完整版本或 dist-tag 声明的 npm 条目每次 apply 都这样重装；钉在与记录相同的精确版本上的不运行任何命令；
  - 以本地链接方式安装的插件（依赖值为 `link:`、`file:`、`workspace:` 或 `portal:`，`omp plugin link` 装的、没有依赖项的条目，或 `~/.omp/plugins/node_modules` 中的符号链接）不会被安装覆盖或升级。在已装依赖上做的链接，会在任一插件被安装或升级时被宿主的 bun 安装换回依赖副本，所以更新器在自己的命令之后用 `omp plugin link` 重新链接，并恢复被 link 重置的 `enabled` 与 `enabledFeatures`；
  - 既不是 GitHub 来源（`https://`、`git+https://`、`git@github.com:`、`github:`）也不是 npm 包名的 spec 不运行任何命令，报告记一条「不认得的插件 spec，未处理」的 note。
- 启动自动更新在远端配置提交未变时，仍按同样的规则刷新每个不带 `#ref` 或处在 `#release` 通道的 GitHub 条目（必装项及已安装的可选项），使各插件跟随自己的发布（不带 ref 的跟随默认分支），不必等配置提交；钉在其他引用上的条目等到下次配置提交。已安装条目按 owner/repo 与声明的 GitHub 来源匹配，兼容 OMP 记录的 `github:`、HTTPS 和 git URL 等形式。
- `./plugin-audit.sh` 以 `omp install` 在 `~/.omp/plugins/package.json` 中记录的包名（下表第二列）比对 Git/URL 条目；本机已安装的可选插件列在 `[保留]` 下，不算缺失也不进卸载候选。

| `install-plugins.sh` 条目 | `omp plugin list` 包名 | 类别 | omp-config 集成关系 |
|---|---|---|---|
| [`https://github.com/oh-my-omp/omp-todo-ng#release`](https://github.com/oh-my-omp/omp-todo-ng) | `omp-todo-ng` | 必装（GitHub） | 运行在原生 Todo 之上，原生 Todo 保持开启（`agent/config.yml` 中 `todo.enabled: true`）；见 [todo-ng](#todo-ng)。 |
| [`https://github.com/oh-my-omp/omp-actual-terminal#release`](https://github.com/oh-my-omp/omp-actual-terminal) | `omp-actual-terminal` | 必装（GitHub） | 原生 launch 已关闭（`agent/config.yml` 中 `launch.enabled: false`）；接管 `bash`（`pty: true` 终端 job），提供 `terminal_steps` / `monitor` / `term://` 与 `help://bash/terminal`。 |
| [`https://github.com/mouriya-s-lab/pi-bansos`](https://github.com/mouriya-s-lab/pi-bansos) | `pi-bansos` | 必装（GitHub fork） | — |
| [`https://github.com/oh-my-omp/omp-thinking-translator#release`](https://github.com/oh-my-omp/omp-thinking-translator) | `omp-thinking-translator` | 必装（GitHub） | 插件拥有的配置不由更新器或同步操作写入；见 [思考翻译](#思考翻译)。 |
| [`https://github.com/oh-my-omp/omp-ask-ng#release`](https://github.com/oh-my-omp/omp-ask-ng) | `omp-ask-ng` | 必装（GitHub） | — |
| [`https://github.com/oh-my-omp/omp-peers#release`](https://github.com/oh-my-omp/omp-peers) | `omp-peers` | 必装（GitHub） | — |
| [`https://github.com/oh-my-omp/omp-sessions#release`](https://github.com/oh-my-omp/omp-sessions) | `omp-sessions` | 必装（GitHub） | — |
| [`https://github.com/oh-my-omp/omp-subagent-ng#release`](https://github.com/oh-my-omp/omp-subagent-ng) | `omp-subagent-ng` | 必装（GitHub） | 外部 swarm 编排（`subagent_swarm`、`swarm_message`）；`agent/config.yml` 开启 `task.perCallModel: "on"` 并设置 `task.maxRecursionDepth: 5`，将 `modelRoles` 与 `task.perCallModelAllow` 留给本机，不再封锁任何 OMP 默认内置 agent。 |
| [`# https://github.com/oh-my-omp/omp-remote-build#release`](https://github.com/oh-my-omp/omp-remote-build) | `omp-remote-build` | 可选（默认注释） | — |

### todo-ng

插件运行在原生 Todo 之上，因此 `agent/config.yml` 保持原生 Todo 开启（`todo.enabled: true`）：插件的 `todo` 工具覆盖内置工具，并在进程内关闭原生提醒。omp-subagent-ng 的 `task-completion-judge` 通过 `omp-todo-ng:read` 事件请求会话的 Todo 状态。

更新器在安装插件之前，先检查 Todo、ctx 和子代理清理目标的归属。OMP 插件目录确认 `omp-todo-ng` 已启用且 `./index.ts` 存在后，更新器清理 `agent/extensions/omp-config-autoupdate/omp-config-update.ts` 中 `TODO_RETIREMENTS` 列出的本地 Todo 文件；只有就绪插件还包含 `src/ctx` 时，才会清理 `CTX_RETIREMENTS` 列出的文件。OMP 插件目录确认 `omp-subagent-ng` 已启用且 `./extensions/fork-task/index.ts`、`internal/agents/fork-self.md`、五个迁出扩展的 `index.ts` 与七个名册定义都存在（`SUBAGENT_PLUGIN`）后，更新器清理 `SUBAGENT_RETIREMENTS` 列出的文件，并在迁出扩展的目录清空后将其删除。本仓库曾经自带的名册定义改按本机所有的规则处理：`agents/` 中未改的副本被删除，改过的保留并记 note（它会取代插件里的同名 agent），本机删除过的每一个也记 note，说明插件现已重新提供。`/sync-omp-config` 排除相同的路径。

插件工具文档：`help://todo/lifecycle`（调用 `todo({})` 直接读取实时计划状态）。

### 思考翻译

翻译设置见 [omp-thinking-translator README](https://github.com/oh-my-omp/omp-thinking-translator#readme)。其配置通过插件设置与 `config.yml` `modelRoles.omp-thinking-translator` 管理；更新器会自动清理已废弃的 `~/.omp/agent/thinking-translator.json`。

