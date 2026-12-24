# 提示词与上下文

[返回首页](../README.zh-CN.md) · [English](prompts-and-context.md) | 简体中文

## 提示词文件

非空壳 harness 在基础模板、内置工具说明与子代理包装层中自带的预定义文本容易与本地规则重复或冲突，而模型遇到前后矛盾的提示词时会直接忽略。提示词按职责与作用域拆分为以下文件与扩展，使每条指令只出现一次、消除内置文本与本地规则之间的矛盾，并将主会话文体/顾问规则与子代理或特定模型的增量隔离开来。文件决定 OMP 构建的基础提示；[tool-topics](extensions.zh-CN.md#tool-topics) 改写该提示中 OMP 自有工具的说明，其余扩展以增量消息补充各自的定制：

| 文件 / 扩展 | 作用域 | 内容与职责 |
|---|---|---|
| `agent/SYSTEM_TEMPLATE.md` | 主会话 + 子代理 | OMP 内置的提示词模板 `packages/coding-agent/src/prompts/system/system-prompt.md`，除这里列出的定制外照用原文（纯文本 `SYSTEM.md` 不解析模板表达式）。负责工作流规范，并渲染当前工具/技能/规则列表。`# Delegation` 在会话持有 `task` 或 `subagent_swarm` 时渲染，因此经 `subagent_swarm` 委派的 swarm 主会话也保留何时委派的规则，文中的 `task` 换成 `subagent_swarm`；关于 `tasks[]` 批次、`scout` 代理和子代理互相发消息的文字只在持有 `task` 时渲染。`# Tool I/O` 多一行，要求按工具说明里的 `Topics` 索引读取 `help://<tool>/<topic>`；todo 那一行不豁免琐碎请求，因为 omp-todo-ng 要求任何改动前先有 todo。不重复打印单个工具的调用说明。唯一的工具路由段是 `# Code by Syntax Shape`，每一行只在会话有对应工具时渲染（`{% if "ast_grep" in tools %}`、`{% if "ast_edit" in tools %}`）：按参数找调用、找声明、import 或多行结构交给 `ast_grep` 而不是 `grep` 正则；同一处结构改动出现在多个位置时交给 `ast_edit` 而不是反复调用 `edit`。它放在模板里，是因为模型在读到任何设备说明之前就已决定用哪个工具。定制直接写在这里；[system-prompt-replace](#system-prompt-replace) 规则只留给 OMP 拥有的文字。 |
| `agent/PERSONALITY.md` | 仅主会话（子代理固定 `personality: none`） | 填充 `# Personality` 下的 `{{personality}}`。前半部分保留 OMP `personality: default` 原文（`Evidence-first terse engineer`）；后半部分定义 `# Writing` 分析与研究写作规范：结论、数字或机制直接开篇，一句话写清时间、主体、动作、规模与来源，多项对象或指标合并进一张表且不在正文逐行复述，删去过程自述、重复解释、叠加免责声明与文末总结。 |
| `agent/APPEND_SYSTEM.md`（轻量模式为空文件 `APPEND_SYSTEM_LIGHT.md`） | 仅主会话 | 增加主会话默认规则：用户的明确指令优先于默认规则；最终回复使用带主语的完整句子、首次提及时指认对象、结论旁附 `path:line` 或实测输出、不用类比；不为省 token 跳过必读文件或截断内容（改设计文档前先通读全文及关联文档）。 |
| [repo-rules](#repo-rules) | 主会话 + 子代理（子代理不含 AGENTS.md） | 以相对仓库根的路径投递工作目录的 `AGENTS.md` / `CLAUDE.md`，取代 OMP 原生的上下文文件注入；加载 `.claude/rules`、`.agents/rules`、`.pi/rules` 中的规则文件；二者合为一条增量消息，并处理所有规则来源的 `paths` 按路径触发。 |
| [tool-topics](extensions.zh-CN.md#tool-topics) | 主会话 + 子代理（完整与轻量模式） | 只把 system prompt 中 OMP 自己的工具实例的说明改写为 surface 加 `Topics` 索引；由插件或扩展注册的工具保留自己的说明与专题，包括以相同名称替换内置工具的情况，例如 `omp-ask-ng` 的 `ask`。详细调用说明按需读取 `help://<tool>/<topic>`，`SYSTEM_TEMPLATE.md` 要求调用前先读条件命中的专题。 |
| [system-prompt-replace](#system-prompt-replace) | 按规则（默认所有会话；完整与轻量模式） | 按 `REPLACE-SYSTEM-*.yml` 规则文件对渲染出的 system prompt 给出措辞级修改，直接发送修改好的 system prompt；每条规则可以全局生效，也可以限定会话、cwd、模型、provider、当前模型的委派倾向（delegation bias）或模式，并用 `exclude.*` 写明何时不生效。 |
| [append-system-model](#append-system-model) | 按片段（默认仅主会话） | 把 frontmatter 条件（会话、cwd、模型、provider、当前模型的委派倾向、完整/轻量模式，以及表示何时不注入的 `exclude.*`）命中的 `APPEND-SYSTEM-*.md` 片段作为一条增量消息送达。仓库自带 `APPEND-SYSTEM-decision-support.md`：完整模式的主会话持有 `task` 时，重大决策询问 `discuss:steady` 与 `discuss:divergent`，长调查在开始前与交付前会商 `mentor:default`（持有 `subagent_swarm` 而没有 `task` 的 swarm 主会话不注入）；主模型为 `claude-opus-5-5` 时不注入。 |
| [tool-topics](extensions.zh-CN.md#tool-topics) | 主会话 + 子代理 | `TOPIC` frontmatter 的 `inject:` 规则在命中的只读工具调用后，把专题在每个真实上下文中投递一次；追加 developer 上下文，而不是扩大常驻工具说明。 |

OMP 自带的 `systemPromptTemplates` 设置（`config.yml`，18.19.0 起）把模型选择子串映射到模板文件，最长命中优先；选择键只有模型，命中的文件为该模型整份替换内置基础提示词。OMP 只在没有显式或已发现的提示词时读取它，而本仓库安装的 `agent/SYSTEM_TEMPLATE.md` 就是已发现的 `SYSTEM_TEMPLATE.md`，所以 omomp 会话里按模型选的模板文件从不被读取。采用它还意味着每个模型各维护一份完整模板，并在每次 OMP 升级后逐份对照内置模板。因此按会话或按模型增补的文字仍写成 [append-system-model](#append-system-model) 片段，对 OMP 自己文字（内置工具说明与子代理段）的措辞修改仍写成 [system-prompt-replace](#system-prompt-replace) 规则。

扩展不修改 OMP 工具定义的措辞。只要上一次请求的提示缓存可能还在，且会话持有的工具没有增减，OMP 重新声明工具时（重启、OMP 或插件升级），`system-prompt-replace` 就沿用那次请求所带的工具定义，并用 `<system-reminder source="omp-config/sent-tools">` 增量列出现在应当改读的地方：随 prompt 送达；不经过 `before_agent_start` 的运行则在第一次工具调用之后送达。OMP 按新定义检查调用。工具有增减，或做过 compaction，就直接发出新定义。system prompt 在每条 prompt 依次由 [tool-topics](extensions.zh-CN.md#tool-topics) 与 [system-prompt-replace](#system-prompt-replace) 改写，二者都把改写后的提示作为 `before_agent_start` 结果的 `systemPrompt` 返回，按加载顺序串联。OMP 在本轮发送该提示，并在之后把它保留为 agent 的提示：不经过 `before_agent_start` 的 agent 发起轮次（IRC 唤醒、异步结果、`triggerTurn` 消息）都沿用它，直到 OMP 重建基础提示（compaction、重启、换模型、memory 刷新、`/clear`、切换会话）。只要上一次请求的提示缓存可能还在，`system-prompt-replace` 就逐字节返回那次请求所带的 system prompt，不管基础提示已变成什么；改写后的提示与它不同的地方，以该扩展的增量消息送达。那份缓存没有了，才直接发送新提示：刚做完 compaction、缓存已过期，或换成这段对话没用过的模型。compaction 之后 OMP 启动重建却不等它完成，所以两个扩展都先等重建结束（`_shared/prompt-rebuild.ts`），compaction 后立即发送的消息就已带上重建好的提示。其余每项定制是 `_shared/omomp-shared/context-delta.ts` 的一条增量流：一条隐藏的 `<system-reminder source="omp-config/<扩展>">` 消息，`attribution: "agent"`，在 prompt 开始时作为 `before_agent_start` 结果的 `message`，或在工具批次之后作为 `tool_result` 的 `additionalContext` 投递。每次投递前以活动叶节点的上下文为准（增量流读取 `buildSessionContext` 定义的同一投影：沿叶节点的 parent 链按投影边界反走，而不物化投影）：其中该来源最新的增量已是同一文本时不投递；文本变了就追加一条新增量，声明它取代较早的同源增量；定制不再适用时，追加一条声明较早增量不再适用的增量。已投递的消息从不修改，被 compaction 移出上下文的增量在下一个投递点重新投递。因此之前的对话在相邻请求之间逐字不变；输入变化后、下一个投递点之前的请求沿用上一份增量。

### system-prompt-replace

源码：`agent/extensions-last/system-prompt-replace/`，登记在 `agent/config.yml` 与 `agent/config-light.yml` 的 `extensions` 列表最后一项。

`before_agent_start` 处理器按扩展加载顺序串行执行：native 发现（`~/.omp/agent/extensions/` 与 `settings.json` 模块）→ hooks → 插件扩展 → `-e` 路径 → `config.yml` `extensions` → OMP 内置 inline 扩展。把该扩展放在 `extensions/` 之外的 `extensions-last/` 并排在 `extensions` 列表末项，可使它在两种模式下都在所有按路径加载的扩展之后运行，它的增量在一条 prompt 的消息中排在这些扩展的增量之后（详见 [`agent/extensions-last/README.zh-CN.md`](../agent/extensions-last/README.zh-CN.md)）。

每条 prompt 时，以及工具调用后 system prompt 与上次匹配时不同时（主会话与每个子代理各按自身匹配），扩展用同目录下的全部 `REPLACE-SYSTEM-<label>.yml`（仓库自带与本机自建文件放在同一目录），以及从会话 cwd 向上至 git 根或家目录先到者（含）每层目录及其 `.omp/` 中的同名模式文件（向上未遇边界即达文件系统根时只扫 `cwd`）中的规则匹配；文件只在异步 `stat` 显示变化时重新读取解析，修改、新增或删除的文件从下一条 prompt 起生效；`config.yml` 的 `inlineToolDescriptors: "on"` 把工具说明内联渲染进 system prompt，规则才能匹配到其中的句子。一个文件是一个由规则组成的 YAML 序列：

```yaml
- literal: "原文"
  replace: "替换文字"
- regex: "JavaScript 正则源码"
  replace: "替换文字，可用 $1、$&"
  target: subagents          # 可选条件，取值为字符串
  model: "^claude-opus"
  exclude.target: "mentor:default"
```

不写条件键的规则对所有会话生效。条件键与 [append-system-model](#append-system-model) 相同（`target`、`cwd`、`model`、`provider`、`mode`、`delegation` 以及 `exclude.` 下的同名键），但这里的默认 target 是所有会话，而不是 `main`。在 `REPLACE-SYSTEM-*.yml` 中，`model` 与 `provider` 字符串以 YAML 解码后的原值作为正则源码，包括解码后字符串内部的引号字符，不会再去掉引号。文件按发现顺序生效，文件内规则按顺序生效，每条匹配前一条替换后的文本。未知键或取值错误时只跳过该文件，并按原因警告一次，其他文件照常生效。

每条 prompt 把规则套用到 `event.systemPrompt`（之前各扩展留下的提示）。结果与上一次请求的 system prompt 相同，或那次请求的提示缓存已经没有了，就作为 `before_agent_start` 结果的 `systemPrompt` 发出；否则再次发送上一次请求的 system prompt，并在该扩展的增量里逐项列出现在应当改读的段落。两种情况下，规则文件的修改与 `/model` 切换都从下一条 prompt 开始生效。

OMP 重建基础提示后，不经过 `before_agent_start` 的运行会发出 OMP 自己的原文。只有这种情况下，该运行第一次工具调用之后，修改才以 `<system-reminder source="omp-config/system-prompt-replace">` 增量（见[提示词文件](#提示词文件)）送达，逐项写出命中的原文及其替换后文本，`replace` 为空时写明这段原文不适用于本会话。下一条 prompt 沿用该运行发出的 system prompt，并在增量里列出修改好的提示与它的全部不同之处。

仓库自带的 `REPLACE-SYSTEM-default.yml` 当前包含的替换规则，每条都限定 `mode: full`（其中文件检索与编辑固定使用 `read` + hashline `edit` 并禁止在 `eval` 中查文件，以要求模型在读取目标行邻近上下文后再做修改，避免在缺少编译器与测试保护的脚本、配置或命令行操作中脱离上下文直接修改）：

| 目标 | 修改内容 |
|---|---|
| 子代理 Todo 说明（`target: subagents`） | 声明原生子代理提示词中的 `"No TODO tracking, no progress updates."` 不适用，避免与子代理自身遵循的验证要求冲突。task 侧的句子（按各 agent 的定义文本选择 agent、显式 `agent`、并发写入隔离、删掉的 “skip build/lint/tests”）改由 [tool-topics](extensions.zh-CN.md#tool-topics) 的 `SURFACE-task.md` 承载。 |
| `eval` 工具说明 | 禁止通过 `eval` 读取、列目录或搜索本地文件（统一使用 `read`、`glob`、`grep`）。 |
| `eval` 说明：批量分流 | 把 “For 2+ independent items, use a named `workpool()`” 改为按场景分流：代码需要模型逐条判断、抽取或改写时，用 `judgeBatch`，或逐条用带 schema 的 `completion`，并指向 `help://eval/workflow`；每条都需要子代理的工作指向 `help://flow/eval`。限定 `delegation: eager`，因为 OMP 只在当前模型的委派倾向为 `eager` 时才渲染原句。 |

[tool-topics](extensions.zh-CN.md#tool-topics) 按工具名而非原文措辞处理 OMP 自己的工具（`read`、`bash`、`task`）的整段说明，上游改写措辞后仍然生效。

当某条适用于主会话的规则找不到匹配文本时（例如升级 OMP 后上游改了内置措辞），增量中没有这一项，每个进程对每条规则记一次日志并弹一次 UI 警告（headless 模式写 stderr），不阻塞请求。子代理的 system prompt 本就不含 `task` 等工具，不做缺失检查；条件不匹配当前会话的规则直接跳过，不做检查。

更新器把本机 `omomp.yml` 中的 `system-prompt-replace` 段转换成 `REPLACE-SYSTEM-default.yml`，并删除已迁移的段；app-managed 源文件绝不导入或删除（见[文件归属与同步规则](operations.zh-CN.md#文件归属与同步规则)）。

### append-system-model

源码：`agent/extensions/append-system-model/`。

每条 prompt 开始时与每次工具调用之后（主会话与每个子代理各按自身匹配），扩展读取同目录下的全部 `APPEND-SYSTEM-<label>.md`（仓库自带与本机自建文件放在同一目录），以及从会话 cwd 向上至 git 根或家目录先到者（含）每层目录及其 `.omp/` 中的同名模式文件（向上未遇边界即达文件系统根时只扫 `cwd`）。所有命中的片段都会采用，不按名称覆盖；命中的正文按发现顺序拼成一条来源为 `omp-config/append-system-model` 的[增量消息](#提示词文件)，system prompt 保持不变。文件每次都重读，新增或修改片段、`/model` 切换都从下一条 prompt 或下一个工具批次起生效，无需重启，以取代先前增量的新增量送达；子代理被 IRC 唤醒的轮次沿用其对话中已有的增量。

片段由 `---` 包围的 frontmatter 与其后的提示词正文组成：

```markdown
---
target: main
mode: full
exclude.model: ^claude-opus-5-5$
---
# Mandatory decision support
…
```

注入条件键 `target`（默认 `main`；也可写 `subagents`、`*` 或代理名）、`cwd`、`model` 与 `provider` 沿用 `turn-judge` 与 `watchdog-agent` 的语法；`mode` 列出 `full` 和/或 `light`；`delegation` 列出 `eager`、`balanced`、`restrained` 和/或 `gated`。同一键内多项为“或”，不同键为“且”。`exclude.target`、`exclude.cwd`、`exclude.model`、`exclude.provider`、`exclude.mode` 与 `exclude.delegation` 描述何时不注入：片段设置的 `exclude.*` 键全部命中时跳过；未写 `exclude.target` 时排除覆盖所有会话。`model` 与 `provider` 是匹配会话当前模型 id 与 provider 的正则；`delegation` 匹配 OMP 为该模型解析出的委派倾向（`resolveDelegationBias`），OMP 按这个值渲染 `eval`、`glob`、`grep`、`ast_grep` 等工具说明里的委派措辞。OMP 另给 system prompt 模板传入 `delegationTier`，用于渲染委派段落；`task.eager` 开启时它可能与委派倾向不同：主会话中，`task.eager` 不是 `default` 且委派倾向不是 `gated` 时为 `eager`，其余情况等于委派倾向。因此在本仓库 `task.eager: preferred` 下，模型解析为 `balanced` 或 `restrained` 的主会话不会注入 `delegation: eager` 片段，尽管它的 system prompt 是 eager 档措辞。没有当前模型时，`model`、`provider` 与 `delegation` 在注入与排除两侧都不命中。`omp-light` 以 `OMOMP_MODE=light` 启动 omp，其余情况为 `full`。`enabled: false` 关闭该文件。未知键、正文为空或取值错误时只跳过该文件，并按原因警告一次，其他文件照常生效。

`APPEND-SYSTEM-*.md`、`WATCHDOG-*.md` 与 `TURN-JUDGE-*.md` 的 frontmatter 中，模型/provider 正则字段在编译前会去掉包围值的一对引号；这与 `REPLACE-SYSTEM-*.yml` 中已经过 YAML 解码的字符串不同。

命中的片段正文用 OMP 渲染 `SYSTEM_TEMPLATE.md` 的同一个提示词模板引擎渲染，变量 `tools` 是会话当时启用的工具名。因此可以写 `{% if "task" in tools %}…{% endif %}`，只给能照做的会话；渲染为空的正文不送达，模板错误时跳过该文件并警告一次。

旧的单文件格式 `APPEND_SYSTEM_MODEL.md` 由更新器按块拆成 `APPEND-SYSTEM-model-NN.md`，每个文件带 `target: *`，保持原来对主会话和子代理都生效的范围（见[文件归属与同步规则](operations.zh-CN.md#文件归属与同步规则)）。

### repo-rules

源码：`agent/extensions/repo-rules/`。

OMP 的 `agents-md` 与 `claude-md` provider 把独立的 `AGENTS.md` / `CLAUDE.md` 以绝对路径渲染进 system prompt 的 `<repo-rules>` 块，会话切进同一仓库的 worktree 时 system prompt 随之改变，提示缓存从该块起整段失效。OMP 默认扫描 `.omp/rules`、`.agent(s)/rules` 与插件的规则目录，但不扫描 `.claude/rules` 与 `.pi/rules`，会丢弃既无 `alwaysApply` 也无 `description` 的规则文件，也不处理 Claude Code 的 `paths` frontmatter。

- **上下文文件**：`agent/config.yml` 在 `disabledProviders` 中列出 `agents-md` 与 `claude-md`，由本扩展在 `<system-reminder source="omp-config/repo-rules">` 增量中投递同一组文件：从 `cwd` 向上至 git 根目录（仓库位于家目录之下时继续向上，直到家目录但不含家目录），每个目录取一个文件（`AGENTS.md` 先于 `CLAUDE.md`），OMP 仍加载的上下文文件（`.omp/AGENTS.md`、`.claude/CLAUDE.md`、`.agents/AGENTS.md` 等）已占据的目录层级跳过，展开 `@path` 引用，离 `cwd` 越远越靠前。每个文件标注相对 git 根的路径，家目录下的文件写 `~/…`，其余写绝对路径，因此主 checkout 与其 worktree 产生字节相同的增量，system prompt 不再随 checkout 路径变化。子代理与 OMP 的 task 子代理一样不收 `AGENTS.md`，同一目录两者都有时收到 `CLAUDE.md`。每个投递点都用异步 `stat` 核对当前 `cwd` 与受众对应的文件，以及上次读取时它们的 `@path` 引用指向的每个文件（无论当时是否存在），其中任一文件新增、消失或大小、修改时间变化时才从磁盘重新读取全部文件，因此上下文文件或其引用文件的修改都随下一条增量送达，而连续的工具结果既不重走目录，也不会阻塞在磁盘读取上。
- **无 `paths` 的规则**：从 `cwd` 向上至 git 根目录（不在 git 仓库内时只看 `cwd`）扫描 `.claude/rules`、`.agents/rules`、`.pi/rules` 下的非隐藏 `.md` 与 `.mdc`（离 `cwd` 越近越先，同级按 `.claude` → `.agents` → `.pi` 排序）。OMP 的用户级规则放在它的原生规则目录（`~/.omp/agent/rules`、扩展的 `rules/`），不扫描 Claude Code 的 `~/.claude/rules`。无 frontmatter、frontmatter 解析失败或 `alwaysApply: true` 的文件把全文写进[提示词文件](#提示词文件)所述的 `<system-reminder source="omp-config/repo-rules">` 增量；其余带 frontmatter 的文件在其中只列出名称、`description` 和路径。OMP 已经放进上下文的文件（alwaysApply、rulebook 条目或 TTSR）、正文空白归一后已在 OMP system prompt 中的文件，以及 `rule://<文件名>` 已在列表中的条目均跳过。
- **带 `paths` 的规则**：frontmatter 含 `paths`（YAML 列表或逗号分隔的 glob，支持 `{…}` 与 `[…]`）的规则，只在匹配文件被成功 `read`、`write`、`edit`，被 `bash` 或 `eval` 改动（经 OMP 原生 `details.changes` 与 `bash` `details.toolCommands`），或被 `bash` 中读取单文件的 `cat`/`head`/`tail` 触及时才加载，命令开头可以带 OMP 作为该命令工作目录执行的 `cd <dir> &&`（或 `cd <dir>;`）（含管道、其他命令串联或多文件的命令不计入单文件读取路径）。内部 URI（`local://`、`skill://`、`rule://` 等 `scheme://` 目标）不算会话触及的文件：直接读写、经 `bash` 内分发的工具读写，或由 `bash` 重定向、`eval` 单元写入会话的 `local://` 目录时，即使 OMP 把它们存放在 `~/.omp` 下，也不匹配任何规则。适用范围涵盖上述扫描目录和 OMP 原生发现的全部规则（项目/用户级 `.omp` 与 `.agent(s)`、插件或扩展根目录下的 `rules/`）。相对路径 glob 的基准目录：用户级规则为 `cwd`，项目规则为点目录所在父目录，插件或扩展 `rules/` 为该插件或扩展根目录。OMP 原生发现的带 `paths` 规则留在 OMP 放置它的 `<generic-rules>` 或 `<domain-rules>` 中；增量逐条引出在其中找到的规则及其 `paths`，写明它只在处理匹配文件时适用。这些规则继续遵守 `ttsr.disabledRules` 与 `agents` 作用域。TTSR 规则（`condition`、`astCondition`、`question`）和 OMP 内置规则仍由 OMP 处理。命中的规则通过 `tool_result` 的 `additionalContext`（`<path-scoped-rule path="…">`）每个上下文注入一次，与增量同时到期时排在增量之后；若 compaction、resume 或切分支使该标记离开当前上下文，再次触及匹配文件时会重新注入。
- **绝对路径 `paths` 模式**：以 `~/` 开头的模式与绝对路径模式（`/…`；Windows 上还有 `C:/…` 或 `C:\…`）直接匹配被触及文件的绝对路径（`~` 为家目录），可用于在 `~/.omp/agent/rules` 中按目录名匹配任意位置的仓库（如 `/**/{omp,.omp,omp-*,*-omp,*-omp-*}/**`）。Windows 上以 `/` 开头的模式没有盘符，不匹配任何文件，应写成 `C:/**/…`。

`repo-rules` 和条件专题注入共用 `_shared/context-delivery.ts`：是否已经投递由活动叶节点模型上下文中的持久 developer 标记决定；临时 turn 集合只覆盖宿主尚未持久化的工具批次窗口。`repo-rules` 同时向 `_shared/omomp-shared/compact-handoff.ts` 注册 `plugin-managed` 类型的 `StatefulHarnessHandoff`，声明压缩后会自动重注 `AGENTS.md`/`CLAUDE.md`、无 `paths` 规则与 `<path-scoped-rules>`，避免摘要重复抄写这些静态规则。

---

## 上下文与压缩

- **`task` 与 `fork_task`**：普通 `task` 新建空白子代理会话，只传入 `context` 与 `task` 文本，子代理的查找过程和工具输出留在其分支内，主会话只收最终 `yield` 结果。`fork_task` 由 [omp-subagent-ng](https://github.com/oh-my-omp/omp-subagent-ng#readme) 插件提供。
- **压缩顺序与触发时机**：`agent/config.yml` 将 `compaction.methodOrder` 设为 `[remote, soft, snapcompact, handoff, shake]`，并将 `compaction.asyncEnabled` 设为 `false`。开启 `asyncEnabled` 时，OMP 会在阈值前最多 32k token 提前在后台请求摘要，拿到后一直存到阈值才替换，且 Anthropic 的摘要不会重新生成，这期间每次请求仍发送完整历史；关闭后只在到达阈值时执行压缩。
- **共享压缩交接（`_shared/omomp-shared/compact-handoff.ts`）**：`repo-rules`、`tool-policy-nag`、`turn-judge`、`watchdog-agent` 与 `lang-nag`，连同 omp-subagent-ng 的 `isolation-nudge` 与 `task-completion-judge`（通过该插件自带的同一文件副本），统一向进程级共享压缩协调器（`Symbol.for("omomp.shared.compactRegistry")`）注册。在不修改 OMP 宿主代码且不改写压缩前历史消息（保全 KV Prompt Cache 命中）的前提下，协调器对 `session.compacting` 只回答一次，返回只记录切点前既成事实的摘要提示词（按 `User Intent & Session Rulings`、`Decisions & Domain Dead Ends`、`Code Anchors & Verified Invocations`、`Landed Milestones & Executed Verifications` 组织）、宿主与有状态插件在非空及空态（`inactiveClaim`）下的领域排除声明（摘要不再抄写由宿主或插件管理的状态）以及监督扩展的噪音归属防护指令；在压缩后首个 `before_agent_start` 实时向源头求值并投递 `delta-stream` 状态；并在 `session_before_compact` 原地裁剪 `preparation.fileOps` 为近端仓库核心文件，同时提供 `isCompacting` 屏障使在途监督钩子在压缩边界安全收敛。

### fork-task

`fork_task` 由插件 [omp-subagent-ng](https://github.com/oh-my-omp/omp-subagent-ng#readme) 的 `fork-task` 扩展入口提供。

### model-compaction

源码：`agent/extensions/model-compaction/`。

OMP 原生的 `compaction.modelThresholds` 只支持精确 `provider/id` 或 `*` 前缀。该扩展在主会话的 `session_start`、`session_switch` 以及每次 `before_agent_start` 时重新发现并读取 `model-compaction.json` 文件：扩展自己的目录（本机规则）加上会话 cwd 向上至 git 根或家目录先到者（含）的每一层目录及各自的 `.omp/`（向上未遇边界即达文件系统根时只扫 `cwd`；项目规则）。每个文件是一个 JSON 对象，`rules` 列表按顺序存放规则；一条规则含 `provider` 和/或 `model` 的 JavaScript 正则（不锚定；`"model": ".*"` 匹配全部模型）与正整数 `thresholdTokens`：

```json
{
  "rules": [
    { "provider": "^anthropic$", "model": "opus", "thresholdTokens": 150000 },
    { "model": "^claude-haiku-(?!4-)", "thresholdTokens": 200000 }
  ]
}
```

对 `ctx.models.list()` 中的每个模型，取第一条命中的有效规则——项目规则全部在前，扩展目录里的本机规则全部在后作回退；每层内部按发现顺序（从 cwd 向上，每个目录先于它的 `.omp/`，文件内按列表顺序）——把 `"<provider>/<id>": "f<thresholdTokens>"` 写入主会话的运行时设置层（不改磁盘上的 `config.yml`；`/model` 切换、重试回退以及读取主会话设置的子代理都会按各自模型使用对应阈值）。运行时设置层只存在于 omp 进程内，恢复的会话靠 `session_start` 重新写回条目；agent 自己发起的轮次（通知、续跑提醒、IRC 唤醒）不经过 `before_agent_start`，否则恢复后只由这类轮次推进的会话会按 OMP 默认阈值压缩。仓库不带规则文件。

由于原生 `f<N>` 条目可能改变模型的上下文窗口档位（standard vs extended），会让某个模型切换当前窗口档位、或不小于该模型最大窗口的规则，对该模型拒绝并记一条以 `<file> rules[<index>]` 写明规则的 warning；判断用的是从 OMP `planModelCompactionEntry` 复制并改写的窗口与上限规则，它是 `/model` 压缩点预览依据的计划，OMP 已不再导出。未知键是错误，写错的键不会悄悄放宽规则；无法读取或根不是 `{ "rules": [...] }` 的文件跳过并记 warning，无效的规则跳过并记一条写明序号的 warning，其余规则仍生效，没有任何有效规则时不应用规则。其他来源已写入的运行时条目会被保留，并在无规则命中或 `session_shutdown` 时恢复；若运行期间有其他代码修改了这张映射表，扩展会记一次 warning 并停止更新。
### ctx

[omp-todo-ng](plugins-and-modes.zh-CN.md#todo-ng) 插件拥有 `ctx` 与 `todo`，运行在原生 `todo` 之上，`agent/config.yml` 保持原生 `todo` 开启（`todo.enabled: true`）以便插件的 `todo` 工具接管内置工具。更新器在安装插件前预检待退役本地 Todo/ctx 文件的归属；只有 OMP 确认插件就绪后才删除列出的 Todo 文件，且只有该就绪插件带有 `src/ctx` 时才删除列出的 ctx 文件。

工具文档：`help://todo/lifecycle`（调用 `todo({})` 直接读取实时计划状态；`omp-sessions` 提供 `session://`）。
