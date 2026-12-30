---
tool: bash
name: background
title: Background jobs and deadlines
when: before running a command that may take over a minute, or after one moved to a background job
upstream: pi-coding-agent@19.9.0 src/tools/bash.ts, src/async/auto-background.ts, src/async/job-manager.ts, src/async/notify.ts, src/exec/shell-job-controller.ts, src/internal-urls/proc-protocol.ts, src/prompts/tools/wait.md, omp://tools/bash.md § Inputs, § Outputs, § Limits & Caps; agent/extensions/tool-policy-nag (pty lane)
---
# Background jobs and deadlines

- A non-PTY call still running after 60 s (a fixed window, not a setting) returns a preview and the job's id; the command keeps running until its `timeout`. When a deadline exists, the foreground wait ends 1 s before it at the latest; an incoming message or a tool command's approval prompt ends it early. At the job cap the call stays in the foreground instead.
- `cmd &` returns the foreground at once; the result lists each surviving shell job under `Still running:` with its own `proc://` id and deadline, also after `nohup` or `disown`. While `kill_session` is active, a non-PTY command with `&`, `nohup` or `setsid` is refused: open it with `pty: true`, where `async: true` returns the terminal's `job_id` at once. Without `pty: true`, `async` has no effect.
- An omitted `timeout` (300 s) limits only the foreground command, not the `&` children it leaves; a positive `timeout` is one deadline for both; `timeout: 0` removes it. A positive `tools.maxTimeout` caps every form, `0` included. In a subagent with strict job scope, `timeout: 0` without that cap is refused and children of an omitted `timeout` get the 300 s default.
- `notify` (regex, no lookaround) reports matching lines only once the command is in the background; it does not background the call. A job can send 30 notices in quick succession and regains one every 20 s; spending the last one ends its notices, not the job.
- The job's result arrives once, as a follow-up message to the session that started it; an `&` child without a `timeout` or `notify` that succeeds within 1 s stays in `proc://` without one. Do not wait for it with more calls (`sleep`, `ps`, `pgrep`, `kill -0`, `tail`, repeated `read proc://<id>`): continue other work; with nothing left, end your turn in `endTurn` sessions (each result starts your next turn) or call `wait` otherwise, or when you need the result before you can answer.
- `wait` watches only jobs you started, `&` children included. For a process outside them, run `pidwait -p <pid>` once with a finite `timeout`. A build lock needs no wait of its own: run the build and let it wait on the lock.
- With the id the call returned, `read proc://<id>` shows status/output for one-off diagnosis without consuming delivery; `read proc://<id>/streams` lists a bash job's own output, `|` pipe stages and redirected files (`proc://<id>/streams/<n>` reads one stream); `write proc://<id>/kill` cancels (`content: ""`, ignored on this target).
- A non-zero exit or a reached timeout marks the job `failed`; progress updates carry `details.async.state` `running` / `completed` / `failed` / `cancelled`.
- A requested timeout outside 1–3600 is clamped and the result says so (`details.requestedTimeoutSeconds` vs `timeoutSeconds`).
- Service mode (`name`/`ready`) is disabled in this setup (`launch.enabled: false`).
- For PTY sessions and interactive/open-ended commands, read `help://bash/terminal`.
