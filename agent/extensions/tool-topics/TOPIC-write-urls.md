---
tool: write
name: urls
title: Writing to internal URLs
when: before writing to `agent://`, `peer://`, `proc://`, `term://`, `cfg://`, `local://`, `vault://` or `ssh://`
upstream: pi-coding-agent@19.9.0 src/tools/write.ts, src/internal-urls/{agent,proc,cfg,local,ssh,vault}-protocol.ts, omp://tools/write.md § Writable internal resources
---
# Writing to internal URLs

- `agent://<id>`: sends `content` (non-empty) as a message to that agent; `agent://<id>?progress` sends an acknowledgement/progress update without releasing the peer's `wait` or waking a relay turn (`agent://all?progress` is rejected). `agent://all` broadcasts to visible live peers (main agent only; a subagent's broadcast fails). With `task.crossInstance` enabled, `agent://<pid>` messages another omp instance's main agent and `agent://<pid>/<id>` messages its subagent. No `/<json-path>` suffix. The receipt confirms delivery; it does not wait for a reply.
- `agent://<id>/model` (a permitted task agent kind, optionally `:<effort>`) and `agent://<id>/effort` (a level): change the model or effort of yourself or a live direct child, in that session only. Refused in plan mode and for other omp instances.
- `peer://<name>` (when `omp-peers` is active): sends `content` to a live peer session by name across sessions (see `read peer://` to list peers).
- `proc://<id>/kill`: cancels a background job or owned agent; `content` is required like on every write and ignored on this target, so send `content: ""`. Service stdin (`proc://<name>`) and `proc://<name>/mode` need named services, which are disabled here (`launch.enabled: false`). `proc://<id>/streams` is read-only.
- `term://`: belongs to the `omp-actual-terminal` plugin; read `help://bash/terminal` before using it.
- `cfg://<setting>`: sets one setting leaf for this session (value parsed by the setting's type); `cfg://<setting>/save` persists it. A record setting takes a JSON object naming only the entries to change, `null` removing one; removing an entry that comes from configuration needs `/save`. Needs an interactive top-level session and user approval; refused in subagents and headless sessions. A higher-precedence layer or environment variable can shadow the value: check the result.
- `local://<path>`: a file in the session's shared scratch area (also visible to subagents); writes stay inside it.
- `vault://<path>`: a file under the vault root, when the vault is enabled.
- `ssh://<host>/<path>`: writes a remote text file over SSH (exec approval).
- Read-only schemes (`skill://`, `history://`, `session://`, `git://`, `omp://`, `help://`, `issue://`, `security://` …) are refused. A line selector on a write target is refused (`:raw` and `:conflicts` are the only peeled selectors).
