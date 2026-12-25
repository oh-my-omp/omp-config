# omomp 需求

- REQ-1 全局审视按照讨论的lcf风格，omomp的重构方向
  - all: structure
- REQ-2 我不是很想在omp里重建一个eval，因为构建eval里的repl是一个非常脏的工程活，工程量极大。而很大程度上，omomp是在补编排层，和行为层这两个完全不同的东西，而现在我们说的是编排层的东西
  - "我不是很想在omp里重建一个eval": structure
  - "omomp是在补编排层，和行为层这两个完全不同的东西": unformalized
- REQ-3 omp config是omomp的基础仓，在这里写，本来现在lcf讨论的就是重构整个omomp，只不过重点在编排层。写了正好就知道会改动哪个部分
  - "omp config是omomp的基础仓，在这里写": code
  - "写了正好就知道会改动哪个部分": structure
- REQ-4 读懂现在的插件都在干什么，实际用法是在起什么作用，新的抽象层是被新机制替代吗
  - "读懂现在的插件都在干什么": structure
  - "新的抽象层是被新机制替代吗": structure
- REQ-5 架构上，主agent将被视作特殊agent。subagent运行在lcf架构之内，因为主agent无法被调度，所有的插件都需要考虑这一点，另外插件不应该耦合lcf。他们只消费lcf的副作用
  - "主agent将被视作特殊agent": code
  - "subagent运行在lcf架构之内，因为主agent无法被调度": structure
  - "所有的插件都需要考虑这一点": code
  - "插件不应该耦合lcf。他们只消费lcf的副作用": structure
- REQ-6 允许修改，无论什么模式必须人工确认执行，类似delete工具
  - all: unformalized
- REQ-7 跟随agent生命周期，任何终端只要agent死亡直接销毁。禁止继续运行。这个问题和worktree毫无关系。这体现remote build建模有很大问题。先写进ssot后续再改
  - "跟随agent生命周期，任何终端只要agent死亡直接销毁。禁止继续运行": structure
  - "这体现remote build建模有很大问题": unformalized
- REQ-8 我今天突然想通了这个插件的subagent编排，你必须读所有和workflow有关的代码。以及prompt。agent的正确理解应该是魔法函数。他的核心是我想
  要这样的结果，你给我这样的结果，这样的魔法函数，或者是我想要你这么做，所以你去这么做。flow的核心是把普通的函数调用和agent混在一起并在repl里运行，不需要预知未来。魔法函数的意思就是让agent本身尽可能贴近函数。所以flow的重点是造zip这种类似的编排符。而repl需要支持完全的background运行。subagentng本来就是加载到eval的repl
  - "你给我这样的结果，这样的魔法函数，或者是我想要你这么做，所以你去这么做": contract
  - "flow的核心是把普通的函数调用和agent混在一起并在repl里运行，不需要预知未来": structure
  - "所以flow的重点是造zip这种类似的编排符": code
  - "而repl需要支持完全的background运行": code
  - "subagentng本来就是加载到eval的repl": structure
- REQ-9 而编排本身不需要预知未来不代表不定义后续
  - all: contract
- REQ-10 不管eval前台阻塞等待，那完全无所谓。这个概念上和program synthesis、type-directed synthesis、typed holes、proof search比较有关但是又不一样
  - all: code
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
  - "data Spec = Passes Checker | Meets Text | Spec :/\ Spec": contract
  - "data Prop = Satisfies Snapshot Spec": contract
  - "data Thm                       -- 抽象类型，无 Schema 实例": contract
  - "oracles :: Thm -> [Oracle]     -- 依赖了哪些 judge、第几次尝试": contract
  - "act   :: MonadAct m  => Prompt -> Snapshot -> m Snapshot": contract
  - "check :: MonadRun m  => Checker -> Snapshot -> m Thm   -- ⊢ Satisfies h (Passes c)": contract
  - "judge :: MonadEval m => Spec -> Snapshot -> m Thm      -- ⊢ Satisfies h s，带 oracle": contract
  - "conj  :: MonadFail m => Thm -> Thm -> m Thm            -- 快照相同才能合并": contract
  - "data Goal = Goal Snapshot Spec   -- 从该快照出发，找到满足 Spec 的快照": contract
  - "prove :: MonadFail m => Goal -> Tactic m -> m Thm      -- 核对 concl 与 Goal 的 Spec": contract
  - "snapshot是运行时的副作用，捕获他等于捕获现场，而这是只有harness才能做到的事情": structure, contract
- REQ-12 开swarm去调查omp的其他插件，实际上我现在想通这一点以后，我突然发现我在omp里写的很多插件都是在东拼西凑这套东西
  - "我突然发现我在omp里写的很多插件都是在东拼西凑这套东西": structure
- REQ-13 snapshot你的理解有很大的问题。绝大多数人类，以及ai，都会把snapshot看作fs的快照，实际上这是一个非常错误的理解，snapshot实际上是tool call的快照，由谁接触fs乃至os，那都是tool call实现的，我反问你一个问题，影响llm推理的是context，context我爱咋写咋写，现在我在context里填充文件A被修改了，本机没被修改，这影响LLM认为文件A被修改了吗？不影响。而thm是哪个范围内的证明？thm证明的是ai的范围，不是现实世界，harness无法捕获整个现实世界，他只有自身圈地自萌的一小部分，tool call返回了A改了，实际A被其他人动了，harness既不能，也没办法捕获A的快照和A的值一致，thm可以对证明分级，系统内和系统外，系统外靠外挂另一个对账thm merge来拔高证明等级。
  - "snapshot实际上是tool call的快照": contract
  - "thm证明的是ai的范围，不是现实世界": contract
  - "thm可以对证明分级，系统内和系统外，系统外靠外挂另一个对账thm merge来拔高证明等级": contract
- REQ-14 Spec 原子：加入 Regressed
  - all: contract
- REQ-15 求值原语：一个原语加能力参数
  - all: contract, code
- REQ-16 goal 范围的生命周期：跨 cell 交互推进
  - all: code
- REQ-17 环境指纹：3，且不强制要求PATH采集，这不应该纳入观察范围，为什么要选一个很容易变化的值来做观察目标？这在没必要的时候是纯粹的噪音
  - all: code
- REQ-18 Goal/Thm 复杂度：保持极简加外层包装
  - all: contract
- REQ-19 Snapshot 锚点：会话条目即快照
  - all: contract
- REQ-20 与现有 flow 的关系：替代 define
  - all: code
- REQ-21 给我结果 / 去这么做 / 证明它：类型层区分
  - all: contract
- REQ-22 先红后绿的起点：从目标起点算
  - all: contract
- REQ-23 先红后绿的红：必须先写测试
  - all: contract
- REQ-24 证明分级的读法：不标记，对账本身就是拔高
  - all: contract
- REQ-25 系统内合取：快照永远不渗透context以外的部分，这是核心
  - all: contract
- REQ-26 先红后绿的标记：这个设计有问题，要求主代理预知未来。标记需要推翻重做。
  - all: contract
- REQ-27 系统外对账的 merge：有逻辑问题，根本不成立
  - all: contract
- REQ-28 ssot现在看图完全看不到契约内核和omp什么东西做了交互，等于没做
  - all: structure
- REQ-29 整个c4层都是错误，这是一个约等于dkms式的插件所以omp自己要以外部但是精细建模出来，否则等于没写
  - all: structure
- REQ-30 我需要subagent ng和todo ng有一定程度的联动，核心是子agent的todo 超时主动向上一层通知
  - "子agent的todo 超时主动向上一层通知": structure, code
- REQ-31 主动暴露自己直属的subagent的超时事件，不仅子代理自身有所反应，上层也有所反应，并且todo需要记录他所在的context的行数（context视作一条一行，这是比喻），所以想知道某一段todo发生了什么可以知道索引直接搜索对应范围的session记录，程序帮助agent提前知道索引。而这个索引需要能和session sql工具能对上。
  - "主动暴露自己直属的subagent的超时事件，不仅子代理自身有所反应，上层也有所反应": code
  - "想知道某一段todo发生了什么可以知道索引直接搜索对应范围的session记录，程序帮助agent提前知道索引": code
- REQ-32 只上报一层
  - all: code
- REQ-33 内部检查和外部检查类型分开：系统内定理与外部对账定理分属不同类型，各自只在同类内组合，了结目标时分别核对
  - all: contract
- REQ-34 judge 仅签发文字主张（Meets）
  - all: contract
- REQ-35 审视现在的lcf设计，我必须说一个全局约束，这可能需要进入ssot。lcf本身在系统内的验证不太暴露给外界
  - "lcf本身在系统内的验证不太暴露给外界": structure, contract
- REQ-36 这个应该要设计真实的实验来检查实际的边界和外溢到什么程度，还有本身类型和接口的设计也非常重要
  - "这个应该要设计真实的实验来检查实际的边界和外溢到什么程度": code
- REQ-37 这里还有一个真正忽略的不常见视角，当存在一定程度的可信时，不需要验证即可自动化，信息会自然通过类型和值传递
  - "当存在一定程度的可信时，不需要验证即可自动化": contract
  - "信息会自然通过类型和值传递": structure, contract
- REQ-38 而为什么采取外部验证信任等级提升，取决于，编排者本身怎么考虑是否有必要提升信任等级，他认为需要，就想办法提升，而提升派生的类型会补充更多信息，既能补充上下文，又能被动划分可信等级
  - "取决于，编排者本身怎么考虑是否有必要提升信任等级": structure
  - "他认为需要，就想办法提升": code
  - "提升派生的类型会补充更多信息，既能补充上下文，又能被动划分可信等级": contract
- REQ-39 而因为是类型系统保证，而omp存在一定程度的类型基础设施，所以，确实agent可以提出任意类型或者说最低等级的信任，但是程序应该可以自动的增加后验证行为，当某些任务编排者任务L1不够必须L3，那么先要求L3的定义，能自动验证就自动，不能自动就现场写，所以能混合编排函数非常重要，有的时候是固定的验证函数有的时候不是
  - "确实agent可以提出任意类型或者说最低等级的信任": code
  - "程序应该可以自动的增加后验证行为": structure
  - "当某些任务编排者任务L1不够必须L3，那么先要求L3的定义": contract
  - "能自动验证就自动，不能自动就现场写": contract
  - "能混合编排函数非常重要，有的时候是固定的验证函数有的时候不是": structure
- REQ-40 检查操作记录的脚本坏了：为什么要无限嵌套程序损坏不收敛成统一的异常类型……
  - all: contract
- REQ-41 检查脚本能读哪些文件：内核隔离检查脚本
  - all: code
- REQ-43 怎样发现漏掉的要求：编排者自己负责
  - all: code
- REQ-45 编排代码是否要先做类型检查：程序先做类型检查再运行
  - all: code
- REQ-46 子代理的最后回复：快照和回复一起交回
  - all: contract
- REQ-47 没有证明能否交回结果：不强制，有证明就一起交回
  - all: structure
- REQ-48 主会话两次记录状态：不再允许，后一次记录取代前一次
  - all: contract
