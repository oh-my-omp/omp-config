# omomp 需求

- REQ-1 全局审视按照讨论的lcf风格，omomp的重构方向
  - 全部：结构
- REQ-2 我不是很想在omp里重建一个eval，因为构建eval里的repl是一个非常脏的工程活，工程量极大。而很大程度上，omomp是在补编排层，和行为层这两个完全不同的东西，而现在我们说的是编排层的东西
  - 「我不是很想在omp里重建一个eval」：结构
  - 「omomp是在补编排层，和行为层这两个完全不同的东西」：尚未形式化
- REQ-3 omp config是omomp的基础仓，在这里写，本来现在lcf讨论的就是重构整个omomp，只不过重点在编排层。写了正好就知道会改动哪个部分
  - 「omp config是omomp的基础仓，在这里写」：代码
  - 「写了正好就知道会改动哪个部分」：结构
- REQ-4 读懂现在的插件都在干什么，实际用法是在起什么作用，新的抽象层是被新机制替代吗
  - 「读懂现在的插件都在干什么」：结构
  - 「新的抽象层是被新机制替代吗」：结构
- REQ-5 架构上，主agent将被视作特殊agent。subagent运行在lcf架构之内，因为主agent无法被调度，所有的插件都需要考虑这一点，另外插件不应该耦合lcf。他们只消费lcf的副作用
  - 「主agent将被视作特殊agent」：代码
  - 「subagent运行在lcf架构之内，因为主agent无法被调度」：结构
  - 「所有的插件都需要考虑这一点」：代码
  - 「插件不应该耦合lcf。他们只消费lcf的副作用」：结构
- REQ-6 允许修改，无论什么模式必须人工确认执行，类似delete工具
  - 全部：尚未形式化
- REQ-7 跟随agent生命周期，任何终端只要agent死亡直接销毁。禁止继续运行。这个问题和worktree毫无关系。这体现remote build建模有很大问题。先写进ssot后续再改
  - 「跟随agent生命周期，任何终端只要agent死亡直接销毁。禁止继续运行」：结构
  - 「这体现remote build建模有很大问题」：尚未形式化
- REQ-8 我今天突然想通了这个插件的subagent编排，你必须读所有和workflow有关的代码。以及prompt。agent的正确理解应该是魔法函数。他的核心是我想
  要这样的结果，你给我这样的结果，这样的魔法函数，或者是我想要你这么做，所以你去这么做。flow的核心是把普通的函数调用和agent混在一起并在repl里运行，不需要预知未来。魔法函数的意思就是让agent本身尽可能贴近函数。所以flow的重点是造zip这种类似的编排符。而repl需要支持完全的background运行。subagentng本来就是加载到eval的repl
  - 「你给我这样的结果，这样的魔法函数，或者是我想要你这么做，所以你去这么做」：契约
  - 「flow的核心是把普通的函数调用和agent混在一起并在repl里运行，不需要预知未来」：结构
  - 「所以flow的重点是造zip这种类似的编排符」：代码
  - 「而repl需要支持完全的background运行」：代码
  - 「subagentng本来就是加载到eval的repl」：结构
- REQ-9 而编排本身不需要预知未来不代表不定义后续
  - 全部：契约
- REQ-10 不管eval前台阻塞等待，那完全无所谓。这个概念上和program synthesis、type-directed synthesis、typed holes、proof search比较有关但是又不一样
  - 全部：代码
- REQ-11 我想了一下，最简单的模式应该是
  data Spec = Passes Checker | Meets Text | Spec :/\ Spec
  data Prop = Satisfies Snapshot Spec
  data Thm                       -- 抽象类型，无 Schema 实例
  concl   :: Thm -> Prop         -- 这条定理证明了什么
  oracles :: Thm -> [Oracle]     -- 依赖了哪些 judge、第几次尝试
  act   :: MonadAct m  => Prompt -> Snapshot -> m Snapshot
  check :: MonadRun m  => Checker -> Snapshot -> m Thm   -- ⊢ Satisfies h (Passes c)
  judge :: MonadEval m => Spec -> Snapshot -> m Thm      -- ⊢ Satisfies h s，带 oracle
  conj  :: MonadFail m => Thm -> Thm -> m Thm            -- 快照相同才能合并
  data Goal = Goal Snapshot Spec   -- 从该快照出发，找到满足 Spec 的快照
  type Tactic m = Goal -> m ([Goal], [Thm] -> m Thm)
  prove :: MonadFail m => Goal -> Tactic m -> m Thm      -- 核对 concl 与 Goal 的 Spec
  这非常LCF，而这里有一个非常巧妙的巧合，实际上snapshot是运行时的副作用，捕获他等于捕获现场，而这是只有harness才能做到的事情
  - 「data Spec = Passes Checker | Meets Text | Spec :/\ Spec」：契约
  - 「data Prop = Satisfies Snapshot Spec」：契约
  - 「data Thm                       -- 抽象类型，无 Schema 实例」：契约
  - 「oracles :: Thm -> [Oracle]     -- 依赖了哪些 judge、第几次尝试」：契约
  - 「act   :: MonadAct m  => Prompt -> Snapshot -> m Snapshot」：契约
  - 「check :: MonadRun m  => Checker -> Snapshot -> m Thm   -- ⊢ Satisfies h (Passes c)」：契约
  - 「judge :: MonadEval m => Spec -> Snapshot -> m Thm      -- ⊢ Satisfies h s，带 oracle」：契约
  - 「conj  :: MonadFail m => Thm -> Thm -> m Thm            -- 快照相同才能合并」：契约
  - 「data Goal = Goal Snapshot Spec   -- 从该快照出发，找到满足 Spec 的快照」：契约
  - 「prove :: MonadFail m => Goal -> Tactic m -> m Thm      -- 核对 concl 与 Goal 的 Spec」：契约
  - 「snapshot是运行时的副作用，捕获他等于捕获现场，而这是只有harness才能做到的事情」：结构、契约
- REQ-12 开swarm去调查omp的其他插件，实际上我现在想通这一点以后，我突然发现我在omp里写的很多插件都是在东拼西凑这套东西
  - 「我突然发现我在omp里写的很多插件都是在东拼西凑这套东西」：结构
- REQ-13 snapshot你的理解有很大的问题。绝大多数人类，以及ai，都会把snapshot看作fs的快照，实际上这是一个非常错误的理解，snapshot实际上是tool call的快照，由谁接触fs乃至os，那都是tool call实现的，我反问你一个问题，影响llm推理的是context，context我爱咋写咋写，现在我在context里填充文件A被修改了，本机没被修改，这影响LLM认为文件A被修改了吗？不影响。而thm是哪个范围内的证明？thm证明的是ai的范围，不是现实世界，harness无法捕获整个现实世界，他只有自身圈地自萌的一小部分，tool call返回了A改了，实际A被其他人动了，harness既不能，也没办法捕获A的快照和A的值一致，thm可以对证明分级，系统内和系统外，系统外靠外挂另一个对账thm merge来拔高证明等级。
  - 「snapshot实际上是tool call的快照」：契约
  - 「thm证明的是ai的范围，不是现实世界」：契约
  - 「thm可以对证明分级，系统内和系统外，系统外靠外挂另一个对账thm merge来拔高证明等级」：契约
- REQ-14 Spec 原子：加入 Regressed
  - 全部：契约
- REQ-15 求值原语：一个原语加能力参数
  - 全部：契约
- REQ-16 goal 范围的生命周期：跨 cell 交互推进
  - 全部：代码
- REQ-17 环境指纹：3，且不强制要求PATH采集，这不应该纳入观察范围，为什么要选一个很容易变化的值来做观察目标？这在没必要的时候是纯粹的噪音
  - 「不强制要求PATH采集，这不应该纳入观察范围」：契约
- REQ-18 Goal/Thm 复杂度：保持极简加外层包装
  - 全部：契约
- REQ-19 Snapshot 锚点：会话条目即快照
  - 全部：契约
- REQ-20 与现有 flow 的关系：替代 define
  - 全部：代码
- REQ-21 给我结果 / 去这么做 / 证明它：类型层区分
  - 全部：契约
- REQ-22 先红后绿的起点：从目标起点算
  - 全部：契约
- REQ-23 先红后绿的红：必须先写测试
  - 全部：契约
- REQ-24 证明分级的读法：不标记，对账本身就是拔高
  - 全部：契约
- REQ-25 系统内合取：快照永远不渗透context以外的部分，这是核心
  - 全部：契约
- REQ-26 先红后绿的标记：这个设计有问题，要求主代理预知未来。标记需要推翻重做。
  - 全部：契约
- REQ-27 系统外对账的 merge：有逻辑问题，根本不成立
  - 全部：契约
- REQ-28 ssot现在看图完全看不到契约内核和omp什么东西做了交互，等于没做
  - 全部：结构
- REQ-29 整个c4层都是错误，这是一个约等于dkms式的插件所以omp自己要以外部但是精细建模出来，否则等于没写
  - 全部：结构
