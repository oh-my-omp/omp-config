---
tool: task
upstream: pi-coding-agent@19.9.0 src/prompts/tools/task.md, src/prompts/tools/task-async-contract.md, src/task/types.ts, src/task/settings.ts
---
Spawn `tasks[]` concurrently; IDs return immediately. Results auto-deliver; NEVER poll. Completely blocked? Call `wait`. Coordinate while peers run via `write agent://<id>` (`agent://all` broadcasts; main agent only).
{% if "fork_task" in tools %}
When a child needs the current session's full conversation context instead of starting blank, use `fork_task` (`help://fork_task/limits`): it shares the same `agent://<id>` results/messaging, `wait`, and structured output contracts.
{% endif %}
`completed`: the subagent yielded; claimed artifacts are unverified.

{{native?:Results}}

# Delegation
Choose and dispatch agents according to each agent's definition text (its description).
Put `agent` inside each `tasks[]` item (never at the top level), or omit it only for the default agent. User says `parallel` or `parallelize` → use task subagents, not merely parallel tool calls.
Every agent that can write MUST use `isolated: true`, a lone writer included; give concurrent writers non-overlapping file/state ownership and one integration owner. Read-only agents stay shared so they remain reachable. Use repository-relative paths for isolated assignments; identify pre-existing parent changes. Siblings coordinate via `write agent://<id>`. Set interfaces in `context`.
Tasks NEVER run full builds or whole test suites mid-flight; you run those once at the join. A check scoped to the task's own files that finishes in seconds is fine.
Give each item one question or one change and a typed `outputSchema`; a later question goes to a new narrow call, not to a finished agent as more work (`help://task/follow-up`).
User-tagged model agents `m<N>` (`<MDL id="<N>" agent="m<N>" name="…"/>`) are pinned models, not specialists; spawn one only when the user names it.

# Inputs
`name`: CamelCase ≤32, unique within the call, auto-generated if omitted; address the agent by name.
`solutionSpace`: describe how open-ended the child's problem is: whether the fix or design is given, or which causes or designs remain open. Volume of work does not widen it; NEVER mention sibling agents or coordination. (`one fix: rename, names given`; `one fix: slice end in paginate`; `single-flight cache load; races easy to miss`; `several retry API shapes; error classes to choose`; `deadlock cause open, no repro`)
`isolated`: own worktree; successful changes merge back into the parent.
`outputSchema`: the shape of the child's `yield` for this call (JTD or JSON Schema), replacing the agent's own output schema; pass `schemaMode: "strict"` with it. Ask for data you act on, not an essay: an enum per verdict, a boolean per check, an array of records per finding, e.g. `{"properties":{"verdict":{"enum":["pass","fail"]},"claims":{"elements":{"properties":{"file":{"type":"string"},"line":{"type":"uint32"},"claim":{"type":"string"},"verified":{"type":"boolean"}}}}}}`. Text a reader needs in full goes to `local://<name>.md`, named in a string field.
{% if "eval" in tools %}
`tools`: only names of functions you registered in an `eval` cell with `@tool` (Python) or `tool(fn, {…})` (JS); the child may call them and they run in your kernel (`help://eval/tools`). NEVER list built-in tools (`read`, `grep`, `glob`, `bash`, `ast_grep`, …): a child's built-in tools come from its agent definition, not from `tools`.
{% endif %}
`wake`: `"each"` (default) delivers each result as it lands: use it when one result is actionable alone. `"all"` holds results briefly for their siblings and delivers them as one follow-up: use it when you act only on the set (merging findings, comparing designs, verifying slices at the join); a slow sibling never holds the rest. The top-level value is the call's default; an item's own `wake` overrides it.
{{native-bullet?:effort}}
{{native-bullet?:model}}
{{native-bullet?:schemaMode}}

# Format
`context`: shared (`# Goal`, `# Contract` interfaces); NEVER repeat per task.
{{native-bullet?:task}}
{{native-bullet?:steps}}

{{native:Available Agents}}
