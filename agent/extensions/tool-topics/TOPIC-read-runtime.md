---
tool: read
name: runtime
title: Agents, jobs, logs and transcripts
when: before reading `agent://`, `history://`, `proc://` or `local://<id>.log`
upstream: pi-coding-agent@19.9.0 src/internal-urls/{agent,history,proc,local}-protocol.ts, src/async/job-output.ts, src/prompts/internal-urls/proc.md, omp://tools/read.md § Internal URLs
inject:
  - id: read-runtime
    tool: read
    parameter: path
    pattern: '^(?:(?:agent|history|proc)://|local://\d+\.log)'
---
# Agents, jobs, logs and transcripts

- `agent://<id>` — the agent's latest published output (line selectors apply); before anything is published it shows status and progress, and while a newer turn runs the previous output carries a superseded banner. Nested agents use dots: `agent://Parent.Child`. `agent://<id>/<key>/<index>` extracts a value from JSON output (strings as text, others as JSON, missing → `null`); it needs published valid JSON. `agent://all` cannot be read. With `task.crossInstance` on (the host default), `agent://peers` lists the other omp instances in this folder and `agent://peers?all` those in every folder; `agent://<pid>` is one instance's main agent and `agent://<pid>/<id>` its subagent, readable and writable (a write is a message) in any folder.
- `history://` lists registered and persisted subagents; `history://<id>` is the read-only transcript, numbered by user turn: user and agent text whole, one line per tool call, thinking and tool results left out. Query it like `archive.transcript`: `?detail=` takes one level for all kinds (`omit`, `brief`, `normal`, `full`, `auto`), per-kind levels (`user`, `assistant`, `thinking`, `call`, `result`) such as `result:full`, or both (`brief,user:full`); thinking comes back only through `thinking:<level>`, and not for every reading model; `?budget=4000` (at least 500 characters) compacts it to fit, `?turns=-1` or `?turns=3,5` narrows it to turns. With `compaction.experimentalContextManagement` enabled, `history://current/full` exposes the caller's complete current branch (original text, tool outputs, entry IDs, compaction boundaries; page with `:raw:1-200`), or a `history://<id>`-style transcript of it with `?detail=`, `?budget=` or `?turns=`; bare `history://current` reads the same unless an agent is named `current`. `history://current/archive` returns the tool calls and text results your own SnapCompact archive covers, without that setting; it fails when there is no such archive and takes no query.
- `proc://` lists your jobs, running agents and services; `proc://<id>` shows status and output without consuming delivery. `proc://<id>/streams` lists a job's own output and, for bash, its `|` pipe stages and redirected output files (`> log`), and `proc://<id>/streams/<n>` returns the complete lines stream n carried so far (line selectors apply, binary data is omitted), including data a `| tail` or `| grep` hid: never rerun the command for it. Reading `/kill` or `/mode` changes nothing.
- `local://<id>.log` — spilled full output (including `[raw output: local://<id>.log]`): an ordinary file at the session's `local://` root, readable via the filesystem pipeline at any size with `:N-M` or `:raw:N-M`.
- An unbounded `:raw` of a file-backed URL (`local://`, `agent://`, …) over 50 KiB is refused; bound it (`:raw:1-3000`).
