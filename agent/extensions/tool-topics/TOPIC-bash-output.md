---
tool: bash
name: output
title: Output, exit codes and truncation
when: when output was truncated or minimized, or before handling a non-zero exit, timeout or cancellation
upstream: pi-coding-agent@19.4.0 src/tools/bash.ts, src/exec/bash-executor.ts, omp://tools/bash.md § Outputs, § Limits & Caps, § Notes
hiddenFromIndex: true
inject:
  - id: bash-output-error
    tool: bash
    onError: true
  - id: bash-output-truncated
    tool: bash
    resultPattern: '(?:local://\d+\.log|\[raw output: local://|Showing (?:lines \d+-\d+ and \d+-\d+ of \d+|head and tail bytes of |line \d+ \(partial|(?:lines \d+-\d+ of \d+|\d+ of \d+ lines) \()|middle elided|Some lines truncated to|\(output truncated\)|Full output was not saved completely)'
---
# Output, exit codes and truncation

- stdout and stderr are merged. A command that printed nothing returns `(no output, exit code 0)` on success or `(no output)` otherwise.
- About 50 KiB is kept inline: past that, the result keeps the first and last ~20 KiB and links the full stream as `local://<id>.log`. Read the spill file (`read local://<id>.log`, line selectors apply) instead of re-running with `head`/`tail`. If the spill could not be saved, the result says the capture is incomplete.
- Output may be minimized for known noisy programs; the footer `[raw output: local://<id>.log]` points to the lossless original.
- Lines longer than 768 characters are cut in streaming previews only.
- Results end with short bracketed notices: `[exit code <n>]` on a non-zero exit (an error result; `details.exitCode` holds it), `[took <n>s]` for a long run, `[timeout clamped: <a>s → <b>s]` when the requested `timeout` was out of range, `[ended by exit/errexit]` when `exit` or `set -e` ended the call, and `[next call: cwd → <dir>, set -e off]` naming what the next call starts without.
- Timeout: an error result carrying a `[timed out after <n>s]` notice (other notices such as `[took <n>s]` may follow it) with `details.timedOut: true`, not a success. Reconsider the deadline rather than retrying unchanged; open-ended work is outside this tool's host-policy boundary.
- For PTY sessions and interactive/open-ended commands, read `help://bash/terminal`.
- Cancellation surfaces as an abort error marked `[cancelled]` (at the start of the embedded shell's output) or `[aborted]` (appended after other output); `[missing exit status]` means the backend lost the process.
