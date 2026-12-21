// 由 ssot gen 从 contract/*.vdmsl 生成；只读，不要手改。
module Vdm {
  type Opt[a] = | Nil | Some(a)
}
module omomp_extensions_proofKernel {
  import Vdm as Vdm
  type Snapshot = str
  type Checker = str
  type Claim = str
  type Oracle = str
  type ThmId = str
  type ScopeId = str
  type Prompt = str
  type Answer = str
  type Caps = str
  type Passes = { checker: Checker }
  type Fails = { checker: Checker }
  type Meets = { claim: Claim }
  type Regressed = { checker: Checker, since: Snapshot }
  type Atom = | Atom_Fails(Fails) | Atom_Meets(Meets) | Atom_Passes(Passes) | Atom_Regressed(Regressed)
  type Spec = Set[Atom]
  type Prop = { subject: Snapshot, spec: Spec }
  type Goal = { start: Snapshot, spec: Spec }
  type Thm = { concl: Prop, oracles: Set[Oracle] }
  type Kernel = { trail: Snapshot -> Vdm::Opt[Snapshot], theorems: ThmId -> Thm, goals: ScopeId -> Goal }
  pure val initial: Kernel = { trail: Map(), theorems: Map(), goals: Map() }
  type Act_Result = | Act_Result_ActFailed | Act_Result_Snapshot(Snapshot)
  type Check_Result = | Check_Result_CheckFailed | Check_Result_ThmId(ThmId)
  type Refute_Result = | Refute_Result_CheckPassed | Refute_Result_ThmId(ThmId)
  type Judge_Result = | Judge_Result_Unjudged | Judge_Result_ThmId(ThmId)
  type CloseGoal_Result = | CloseGoal_Result_Closed | CloseGoal_Result_NotDischarged
  type Call =
    | capture({ result: Snapshot })
    | act({ p: Prompt, s: Snapshot, result: Act_Result })
    | eval({ p: Prompt, caps: Caps, result: Answer })
    | concl({ t: ThmId, result: Prop })
    | oracles({ t: ThmId, result: Set[Oracle] })
    | openGoal({ g: Goal, result: ScopeId })
    | check({ c: Checker, s: Snapshot, result: Check_Result })
    | refute({ c: Checker, s: Snapshot, result: Refute_Result })
    | judge({ p: Prop, result: Judge_Result })
    | conj({ a: ThmId, b: ThmId, result: ThmId })
    | regressed({ since: Snapshot, red: ThmId, green: ThmId, result: ThmId })
    | closeGoal({ sc: ScopeId, t: ThmId, result: CloseGoal_Result })
}
module contract {
  import omomp_extensions_proofKernel as omomp_extensions_proofKernel
  type Call =
    | NoCall
    | omomp_extensions_proofKernel(omomp_extensions_proofKernel::Call)
}
