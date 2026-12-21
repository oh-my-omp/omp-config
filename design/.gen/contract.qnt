// 由 ssot gen 从 contract/*.vdmsl 生成；只读，不要手改。
module Vdm {
  type Opt[a] = | Nil | Some(a)
}
module Lcf {
  type SessionFile = str
  type EntryId = str
  type Snapshot = { session: SessionFile, entry: EntryId }
  type Arg = str
  type RelPath = str
  type EnvName = str
  type EnvValue = str
  type Checker = { argv: List[Arg], relCwd: RelPath, envOverrides: EnvName -> EnvValue }
  type Fails = { checker: Checker }
  type Claim = str
  type Meets = { claim: Claim }
  type Passes = { checker: Checker }
  type Regressed = { checker: Checker, tests: Set[RelPath], prod: Set[RelPath] }
  type Atom = | Atom_Fails(Fails) | Atom_Meets(Meets) | Atom_Passes(Passes) | Atom_Regressed(Regressed)
  type Spec = Set[Atom]
  type Prop = { subject: Snapshot, spec: Spec }
  type Oracle = str
  type Thm = { concl: Prop, oracles: Set[Oracle] }
  type TreeOid = str
  type Advance = { origin: Snapshot, wrote: Set[RelPath] }
  type Goal = { start: Snapshot, spec: Spec }
  type Reconciled = { tree: TreeOid, spec: Spec, oracles: Set[Oracle] }
  type Model_checkThm = (Checker, Snapshot) -> Thm
  type Model_refuteThm = (Checker, Snapshot) -> Thm
  type Model_judgeThm = (Prop, Oracle) -> Thm
  type Model_conjThm = (Thm, Thm) -> Thm
  type RegressedCase = { claim: Regressed, start: Snapshot, red: Thm, green: Thm, log: Snapshot -> Advance }
  type Model_regressedHolds = RegressedCase -> bool
  type Model_regressedThm = RegressedCase -> Thm
  type Model_discharges = (Snapshot -> Advance, Goal, Thm) -> bool
  type Model_reconcileOf = (Thm, TreeOid) -> Reconciled
  type Model_mergeOf = (Reconciled, Reconciled) -> Reconciled
  pure def checkThm(c: Checker, s: Snapshot): Thm = { concl: { subject: s, spec: Set(Atom_Passes({ checker: c })) }, oracles: Set() }
  pure def refuteThm(c: Checker, s: Snapshot): Thm = { concl: { subject: s, spec: Set(Atom_Fails({ checker: c })) }, oracles: Set() }
  pure def judgeThm(p: Prop, o: Oracle): Thm = { concl: p, oracles: Set(o) }
  pure def conjThm(a: Thm, b: Thm): Thm = { concl: { subject: (a.concl).subject, spec: ((a.concl).spec).union((b.concl).spec) }, oracles: (a.oracles).union(b.oracles) }
  pure def regressedThm(k: RegressedCase): Thm = { concl: { subject: ((k.green).concl).subject, spec: Set(Atom_Regressed(k.claim)) }, oracles: Set() }
  pure def reconcileOf(t: Thm, tree: TreeOid): Reconciled = { tree: tree, spec: (t.concl).spec, oracles: t.oracles }
  pure def mergeOf(a: Reconciled, b: Reconciled): Reconciled = { tree: a.tree, spec: (a.spec).union(b.spec), oracles: (a.oracles).union(b.oracles) }
}
module omomp_extensions_proofKernel {
  import Lcf as Lcf
  type ThmId = str
  type ScopeId = str
  type RecId = str
  type Prompt = str
  type Answer = str
  type WorkspaceRead = { at: Lcf::Snapshot }
  type Caps = | Caps_NoTools | Caps_WorkspaceRead(WorkspaceRead)
  type Kernel = { theorems: ThmId -> Lcf::Thm, ranOn: ThmId -> Lcf::TreeOid, advances: Lcf::Snapshot -> Lcf::Advance, known: Set[Lcf::Snapshot], goals: ScopeId -> Lcf::Goal, reconciled: RecId -> Lcf::Reconciled }
  pure val initial: Kernel = { theorems: Map(), ranOn: Map(), advances: Map(), known: Set(), goals: Map(), reconciled: Map() }
  type Act_Result = | Act_Result_ActFailed | Act_Result_Snapshot(Lcf::Snapshot)
  type Check_Result = | Check_Result_CheckFailed | Check_Result_ThmId(ThmId)
  type Refute_Result = | Refute_Result_CheckPassed | Refute_Result_ThmId(ThmId)
  type Judge_Result = | Judge_Result_Unjudged | Judge_Result_ThmId(ThmId)
  type CloseGoal_Result = | CloseGoal_Result_Closed | CloseGoal_Result_NotDischarged
  type Call =
    | openGoal({ g: Lcf::Goal, result: ScopeId })
    | act({ p: Prompt, s: Lcf::Snapshot, result: Act_Result })
    | eval({ p: Prompt, caps: Caps, result: Answer })
    | check({ c: Lcf::Checker, s: Lcf::Snapshot, result: Check_Result })
    | refute({ c: Lcf::Checker, s: Lcf::Snapshot, result: Refute_Result })
    | judge({ p: Lcf::Prop, result: Judge_Result })
    | conj({ a: ThmId, b: ThmId, result: ThmId })
    | regressed({ claim: Lcf::Regressed, sc: ScopeId, red: ThmId, green: ThmId, result: ThmId })
    | closeGoal({ sc: ScopeId, t: ThmId, result: CloseGoal_Result })
    | reconcile({ t: ThmId, result: RecId })
    | mergeRec({ a: RecId, b: RecId, result: RecId })
}
module contract {
  import omomp_extensions_proofKernel as omomp_extensions_proofKernel
  type Call =
    | NoCall
    | omomp_extensions_proofKernel(omomp_extensions_proofKernel::Call)
}
