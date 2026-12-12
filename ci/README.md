# Configuration check and CI

English | [简体中文](README.zh-CN.md)

This node designs omp-config's configuration check: in a throwaway environment it installs the latest omp, applies the config with the repository's own updater, runs real sessions whose model requests are answered by the check's own scripted model server (or, with `--live`, by the Kilo gateway's free model), and reports the faults and warnings that omp and the extensions print, deduplicated, one by one. The code checks — `bun install`, `bun run typecheck` (`tsc --noEmit`), `bun run lint` (Biome formatting and lint), `bun run test` (the unit tests in `ci/`, such as `ci/omp-config-update.test.ts`), the shared gate `deps.ts gate` and the shared-copy comparison — run in the `omomp-check` workflow; their rules are in the code conventions section of the repository's `AGENTS.md` and are not part of this node. That workflow, its gate and its tracking-issue feedback are described in the [omomp-check workflow](#omomp-check-workflow) section.

- **Owns**: the stages of a check run, the criteria and classification of diagnostics, how the model server, the free model and shadow models are wired in, and the triggers of the `omomp-check` workflow.
- **Does not own**: the rules of the config items themselves (`README.md` and `docs/*.md`, Chinese version `README.zh-CN.md` and `docs/*.zh-CN.md`); what the updater writes and deletes (`agent/extensions/omp-config-autoupdate/omp-config-update.ts`); the behavior of each extension (`docs/prompts-and-context.md`, `docs/agents.md`, and `docs/extensions.md`).
- **Non-goals**: having the model carry out tasks or call tools; verifying the verdicts of paid helpers (`task-split-check`, `task-completion-judge`); TUI-only behavior; running in CI.
- **Inputs**: the repository working tree (the thing checked), `@oh-my-pi/pi-coding-agent` on npm, the plugins declared in `install-plugins.sh`, and, in live mode only, the Kilo gateway's anonymous free model.

Implementation: `ci/check.ts`, a manual entry; it is not part of `bun test` or of any workflow. The [trace test](#trace-test), which runs real omp inside `bun run test`, is described after the workflow, followed by the [UI E2E suite](#ui-e2e-suite), a manual entry that drives the extensions' UI surfaces in omp's TUI and in headless Tern. Two separate manual nodes in this directory, the [delete-guard Windows acceptance](#delete-guard-windows-acceptance) and the [windows-accept entry](#windows-accept-entry), are described at the end.

## Problem

### Domain properties

The following properties come from measurements in an isolated HOME (omp 18.8.7, Linux amd64 and macOS arm64, 2026-10-10).

1. **omp does not report config faults through its exit code.** An extension import that throws, a `session_start` or `before_agent_start` that throws, or a system-prompt-replace rule that finds no target all exit the process with 0. Faults show up in stderr (such as `Failed to load extension …` or `system-prompt-replace: … found no target …`), RPC `extension_error` events, and `warn` / `error` records in `$HOME/.omp/logs/omp.<date>.<pid>.log`.
2. **Some faults appear only with a real model request.** `before_agent_start` runs only when a prompt is prepared, and omp checks model credentials before that; without a usable model, startup-only checks never reach these hooks.
3. **The config references models whose credentials the check does not have.** `task.agentModelOverrides` names anthropic and commandcode models. Translator preferences are plugin/machine-owned and are neither shipped nor read by this check. Extension model roles (`@input-polish`, `@task-completion-judge`, `@task-split-check`) live in machine-local `modelRoles`, which the check leaves unassigned, so those extensions continue to the host `default` role chain (bound to the free model) or report "no model" on their own.
4. **The Kilo gateway's `:free` models allow anonymous calls at no charge** (kilo.ai docs: 200 per IP per hour). `nvidia/nemotron-3-ultra-550b-a55b:free` handles the full config's system prompt (about 20k tokens). Measured at the same time: the free `bansos` Muse and Zen big-pickle returned 429 `FreeUsageLimitError`; `opencode-go` charges by its official price list; Kilo `cohere/north-mini-code:free` returned 422 for the full config's request.

### Requirements

- **R1**: run the check by hand with `bun ci/check.ts`.
- **R2**: when the config has any fault or warning the check is red, giving the original text and location of each distinct fault once; otherwise it is green.
- **R3**: in live mode, when the free model is unavailable the check is also red, but the report says "config not verified", kept apart from config faults.
- **R4**: no secret or API key is used.
- **R5**: by default the check needs no model network access: every model request omp sends is answered on the loopback by the check's model server.

## Definitions

- **Check run**: one execution of `bun ci/check.ts`. It creates HOME, `PI_CODING_AGENT_DIR=$HOME/.omp/agent`, `BUN_INSTALL` and `TMPDIR` inside a newly created temporary root and deletes the whole root at the end. It never reads or writes the real `~/.omp`, `~/.pi` or `~/.claude`.
- **Diagnostic**: one fault or warning collected by a check run. Every diagnostic has a stage and a category:
  - `config`: caused by the config or extensions, or cannot be ruled out as caused by them;
  - `environment`: omp itself cannot be installed, or the command line is invalid;
  - `provider`: live mode only: the free model service failed (HTTP 408, 429, 5xx, or connection or DNS errors). In local mode every such failure is `config`.
- **Finding**: one record combining all diagnostics with the same category and the same normalized text. Normalization replaces the HOME under the temporary root with `~`, other temporary paths with `<tmp>`, and removes the module cache parameter `?mtime=…`. A finding's id is the first 12 hex characters of the SHA-256 of "category + normalized text"; across runs and machines, the same category and normalized text give the same id, and the id changes when the fault text has other varying parts.
- **Free model**: the provider `ci-free` in `models.yml` with `auth: none`, the check's main model and every `modelRoles` entry. In local mode its base URL is the check's model server; in live mode (`--live` or `CI_LIVE_MODEL=1`) it is the Kilo gateway.
- **Shadow model**: the same-named entry the check run registers in `models.yml` for every `provider/model` the config references (`auth: none`, `api: openai-completions`). Its requests go to the check's model server on the local loopback: in local mode the server answers them with scripted replies; in live mode it swaps the model name for the free model and forwards the request to Kilo. The config can therefore resolve and call the models it references, unmodified, on a machine without paid credentials.
- **Model server**: the check's HTTP server on `127.0.0.1` (random port). It parses chat-completions requests with omp's own OpenAI chat codec (`@oh-my-pi/pi-ai/providers/openai-chat-server`) and, in local mode, answers streaming and non-streaming requests with omp's mock model (`@oh-my-pi/pi-ai/providers/mock`): a judgment question (omp's text-judge format) gets its first offered answer (a choice label, level `0`, `NO` for a yes/no question); the check prompt and every other request get `OK`. `GET /<provider>/v1/models` lists the models the check registered for that provider; other paths are answered 404 and only listed. The report lists every request under "Model server requests".
- **Host noise**: log `warn`s caused by the host machine's own situation or by the check's own model settings, unrelated to the repository's config; each is listed in `HOST_LOG_WARNINGS` in `ci/check.ts` with the fact it corresponds to.

## Architecture

### Stages of a check run

```mermaid
flowchart LR
  server["start the model server"] --> install["install latest omp"]
  install --> apply["updater apply (with plugins)"]
  apply --> models["write models.yml, modelRoles and skills off"]
  models --> full["full-mode session<br/>omp --mode rpc"]
  full --> light["light-mode session<br/>omp-light --mode rpc"]
  light --> logs["read omp logs"]
  logs --> report["report and exit code"]
```

|Stage|What it does|Diagnostics produced|
|---|---|---|
|install|`bun install -g @oh-my-pi/pi-coding-agent@${OMP_VERSION:-latest}`, `omp --version`|Failure is `environment`, and the check ends there|
|apply|`bun agent/extensions/omp-config-autoupdate/omp-config-update.ts apply --source <repository> --agent-dir … --json`|Every stderr line; the JSON report's `errors`; every `pluginsMissing` entry; a missing JSON report. A missing report or any `errors` entry ends the check there: preflight and plugin errors stop the updater before it writes anything, and a write error leaves a partial cutover, so neither leaves a complete config to run a session on|
|models|Writes `models.yml` (free model + shadow models), sets `config.yml`'s `modelRoles` to the free model and `skills.enabled` to `false`|None|
|full session, light session|Start in RPC mode, send one prompt after `ready`, keep stdin open until `prompt_result`, then close and wait for the process to exit|See the criteria below|
|omp logs|Read the `warn` and `error` records in `$HOME/.omp/logs/*.log`|Every record that is not host noise|

`modelRoles` and `skills` are machine-local fields the updater does not write (`LOCAL_CONFIG_FIELDS`). The check run sets them the way a machine would, so the managed config being checked is not changed. Skills are off because the throwaway HOME has no skill description cache: with skills on, omp would have the free model compress every installed plugin skill's description in the background on every run.

### Diagnostic criteria

Each of the following in a session stage is a diagnostic:

- every non-empty stderr line;
- stdout lines that are not JSON (an extension printing directly breaks the RPC protocol);
- every `extension_error` event;
- a rejected prompt (`response.success: false`), or a `prompt_result.status` other than `completed`;
- an assistant reply with `stopReason` `error` or `aborted`: recorded as `provider` when it meets R3's condition, otherwise as `config`;
- a reply from a provider or model other than the free model;
- no assistant reply at all, or not finished within 300 seconds;
- a non-zero process exit code.

In live mode a free model failure brings other diagnostics with it, and those are recorded as `provider` too: when every failed reply in a session meets R3's condition, that session's unfinished `prompt_result` and non-zero exit; when the `error` or `errorMessage` field of an omp log record is a free model service failure (connection, DNS, timeout, rate limit, 5xx), that record. When the model server cannot parse a chat-completions request, it records one `config` diagnostic; in live mode, when a forwarded request gets an upstream response of HTTP 400 or above, it records one `provider` diagnostic.

The same fault appears in several places: printed once each in full and light mode, and recorded once more in the omp log. The report does not list diagnostics one by one but by finding, each with its id, category, per-stage counts and normalized text. The following rules give different wordings of the same fault the same id:

- An omp log record whose context has only `path` and `error` is written in omp's stderr format, `<message> <path>: <error>`.
- omp truncates overlong stderr lines and ends them with `…`. When a truncated line, with `…` removed (and, when the cut falls inside an absolute path, with that path removed too), is exactly a prefix of one complete text, it merges into that finding; with several candidates it does not merge.

Host noise is merged by normalized text in the same way, with counts.

The check run's exit code follows the diagnostics' categories, unaffected by merging: 1 when there are `config` or `environment` diagnostics; 2 when there are only `provider` diagnostics, which happens only in live mode; 0 when there are none. An unknown command-line argument is an `environment` diagnostic and ends the check before installation. The report goes to stdout.

### Lifecycle

```mermaid
flowchart TB
  subgraph run["check run (temporary root)"]
    omp["omp install (BUN_INSTALL)"]
    agent["agent directory and plugins (HOME)"]
    server["model server (127.0.0.1, random port)"]
    full["full-mode omp process"]
    light["light-mode omp process"]
  end
```

|Part|Starts|Ends|
|---|---|---|
|Check run|`bun ci/check.ts` starts and creates the root with `mkdtemp`|The root is deleted after the report is written (kept when `CI_KEEP_ROOT=1`)|
|Model server|Started before installation begins|Stopped in the check run's `finally`|
|omp session process|Spawned when the stage starts|After `prompt_result`, stdin is closed and the process exits; SIGKILL when not finished within 300 seconds|

### Decisions

- **A manual entry, not a workflow.** The check runs real omp sessions, which makes it an end-to-end run; CI runs only the deterministic code checks of `omomp-check`. Run it by hand after a change to the config, an extension or the plugin list.
- **A scripted local model by default.** The check verifies that the configuration loads and its hooks run during one real prompt; the model's wording is not checked. Answering every model request on the loopback makes the check deterministic and independent of a third-party quota, and needs no API key; replies come from omp's own codec and mock model, so the wire format is the one omp itself serves. Cost: helpers whose prompts the script does not recognize get `OK`; a helper that then warns shows up as a finding, and the script is extended.
- **In live mode, the free model is Kilo `nvidia/nemotron-3-ultra-550b-a55b:free`.** Because of domain property 4, the other candidates had exhausted quotas, charged, or rejected the full config's request. Cost: a shared egress IP may have used up the 200-per-hour quota already, and the check then ends with exit code 2 (R3). Revisit when: the model is retired, or 429s become frequent. `CI_FREE_MODEL` and `CI_FREE_BASE_URL` switch models without code changes.
- **Shadow models rather than a config overlay.** An overlay changing `task.agentModelOverrides` to the free model would alter the configuration being checked. Instead shadow models change only machine-local `models.yml`. `ci/check.ts` derives the list from `config.yml`'s `task.agentModelOverrides`; plugin configuration is not read. Models named only in extension source are not in that list. Helpers called only through tools such as `task` are not exercised by the text-only prompt; their credential behavior is outside coverage.
- **Always install the latest omp.** Operator decision: machines follow the latest version through `omp update`, so the check does too. Cost: upstream changes can turn unrelated commits red; that red is a real compatibility problem, such as upstream deleting the target of a system-prompt-replace rule. `OMP_VERSION` checks a specific version.
- **Plugins are not pinned.** Consistent with `install-plugins.sh`: the check installs what a machine would install.
- **Every stderr line is a diagnostic; logs exclude only host noise.** Extension warnings have no allowlist, because an allowed warning is an accepted defect that should be fixed in the config or tracked in an issue. Host noise covers only facts unrelated to the config: no local model server; no D-Bus.

## Coverage boundary

The check covers: the repository config can be applied by the updater (structured files parse, plugins install); every local extension and plugin loads in full and light mode; hooks such as `session_start`, `before_agent_start` and `context` raise no errors during one real prompt; every system-prompt-replace rule that applies to that session (its main session and model, in each mode) finds its target, while rules limited to subagents, to other models or to other delegation biases (`delegation`) are not exercised; and the models the config references resolve under shadow models.

The check does not cover:

- tool calls and subagent dispatch paths (the behavior of tools such as `todo-ng`'s `todo` and its reminders, `isolation-nudge`, `task-split-check`, `task-completion-judge` and `ctx`);
- the model's wording and helper verdicts: in local mode every reply is scripted;
- the availability and credentials of the paid models themselves;
- TUI-only behavior (`input-polish`'s keys and preview picker, `omp-thinking-translator`'s rendering); the [UI E2E suite](#ui-e2e-suite) drives this repository's UI surfaces;
- the networked path of automatic update (`auto`, `/omp-config-autoupdate run`) and the maintenance commands (`/update-omp`, `/sync-omp-config`, `/migrate-omp-keys`);
- skills: the check runs with `skills.enabled: false`, so neither the skills plugins ship nor omp's skill description compression is exercised;
- `omp-light.exe` on Windows.

## Running the check

```bash
bun ci/check.ts                      # local mode: scripted model server, no model network or API key
bun ci/check.ts --live               # live mode: the Kilo free model (same as CI_LIVE_MODEL=1)
OMP_VERSION=18.8.7 bun ci/check.ts   # a specific omp version
CI_KEEP_ROOT=1 bun ci/check.ts       # keep the temporary root for debugging
```

Needs Bun, git, `bun install` in this repository (the model server uses omp's codec from `node_modules`), and access to npm and GitHub (to install omp and the plugins); live mode also needs the Kilo gateway.

## omomp-check workflow

`.github/workflows/omomp-check.yml` is one self-contained job that runs the deterministic code checks without model sessions; it calls no workflow of another repository.

- **Triggers**: `push` to `main`, `pull_request`, and `workflow_dispatch` with the boolean inputs `upgrade_host` and `report_issue`. It has no schedule: the daily run of this repository's check, with the host upgrade and the tracking issue, is `oh-my-omp/shared`'s `upstream-watch` workflow.
- **Permissions and concurrency**: `contents: read` and `issues: write`; both checkouts keep no credentials (`persist-credentials: false`). Runs share the group `omomp-check-<ref>`, and a pull request run cancels the superseded run of the same ref.
- **Steps**: it checks out this repository to `repository` and `oh-my-omp/shared` to `omomp-shared`, on the branch named like the pull request's base branch (the run's own branch outside pull requests) when shared has one, otherwise `main`; installs the latest Bun; runs `bun install --frozen-lockfile` in `omomp-shared`; then runs `bun omomp-shared/check.ts --root repository --logs "$RUNNER_TEMP/omomp-check" --scope repo`. A dispatch adds `--upgrade-host` when `upgrade_host` is set, and `--report-issue --issue-repo <this repository>` when `report_issue` is set, with `GH_TOKEN` set to the workflow token.
- **Stages** (shared's `check.ts`, each with its own log under `--logs`): `deps.ts check` (the dependency convention), `bun install --frozen-lockfile`, the `@oh-my-pi` upgrade (only with `--upgrade-host`), `bun run typecheck`, the gate, `bun run lint`, `bun run test`, and the shared-copy comparison `verify.ts`. Every stage after the install runs only when the install passed.

The gate is `deps.ts gate repository`: it derives this repository's `config-bundle` shape and checks production TypeScript under `agent/extensions/` and `agent/extensions-last/` against the installed host — the deterministic upstream-export checks, the cross-extension isolation and chained-cast `// SAFETY:` rules of the AST gates, and the test-file requirement, exactly as the [oh-my-omp/shared README](https://github.com/oh-my-omp/shared#readme) documents them. The same checks run locally from a checkout of `oh-my-omp/shared` whose own dependencies are installed: `bun check.ts --root <path to omp-config>` (add `--skip-install` after this repository's `bun install`), or the gate alone with `bun deps.ts gate <path to omp-config>`.

The failure feedback is split by event:

- On `push`, `pull_request` and a dispatch without `report_issue`, the result goes to the step summary only; no issue is touched.
- On a dispatch with `report_issue`, the reporter maintains this repository's single `repo`-scope tracking issue — found by the body marker `<!-- omomp-upstream-check:v1:repo -->` — using `${{ github.token }}` under the workflow's `issues: write` permission. The open/update/close lifecycle, and the issues that `oh-my-omp/shared`'s own daily check files in this repository, are documented in the shared README.

## Trace test

`ci/omp-config-trace.test.ts` runs within `bun run test`, so the `omomp-check` workflow runs it too. It starts the `omp` binary from `node_modules` in RPC mode in a throwaway HOME and working directory, loads only `append-system-model` and `system-prompt-replace` (`--no-extensions` plus `-e`), and points the model at a scripted chat-completions server on the loopback. Both come from `oh-my-omp/shared`'s `omp-trace.ts` (the copy `agent/extensions/_shared/omomp-shared/omp-trace.ts`): `startScriptedProvider`, `runOmpRpc`, `wireMessage` and the prefix oracle `prefixViolations`. The session sends two prompts and edits the working directory's `APPEND-SYSTEM-*.md` fragment between them; a `.omp/REPLACE-SYSTEM-*.yml` rule rewrites one line of OMP's system prompt.

- **Real**: omp's extension loading, hook order, session persistence, message conversion, OpenAI-compatible wire encoding, and one `read` tool call.
- **Substituted**: only the model provider, which answers from a fixed script and records every request body.
- **Oracles** over the recorded requests: prefix (every request repeats the previous one's tools and messages byte for byte and only appends); delivery (the fragment reaches the model as a hidden block outside the system message, once per change, and the edit arrives as a superseding block); replace (every system message carries the rule's rewrite exactly once).
- **Counterexamples**: the same run with one fixture extension from `ci/fixtures/` added. `trace-tamper-history.ts` rewrites the delivered block on every request, `trace-tamper-drop.ts` drops it from the context, and `trace-tamper-system.ts` changes the system prompt at every prompt; the tests assert the exact violations each one causes, naming the request and message.
- **Blind spots**: real model replies; the machine's applied configuration (`SYSTEM_TEMPLATE.md`, the other extensions, plugins) and its shipped `REPLACE-SYSTEM-default.yml` rules, whose targets are not in OMP's stock prompt; TUI mode. `ci/check.ts` and the sandbox runs of `sandbox/README.md` cover them.
- **Upstream drift the substituted provider hides**: the trace stays green through these changes of OMP or of a provider; they show in sandbox runs with the machine's real models (`sandbox/README.md`).
  - Other wire APIs: the trace sees only OMP's `openai-completions` encoding. Drift in its Anthropic Messages, OpenAI Responses or Google encoders (cache breakpoints, where a hidden block lands, how the system prompt is split) does not reach it, although the machine's main models use those wires.
  - Provider caching and acceptance: whether a byte-identical prefix actually hits a provider's cache (cache keys, lifetime, breakpoint limits), and whether a provider starts rejecting or rewriting a request the scripted server accepts.
  - Model capability paths: the scripted models declare no reasoning, a 200k context window and the `openai` thinking dialect, so OMP's reasoning and thinking handling, capability probes and compaction thresholds for real models are not exercised.
  - Provider failures: the scripted server never fails, so OMP's retry, rate-limit and error handling is not exercised.
  - Stream decoding: replies use the harness's fixed SSE shape, so a provider changing its stream format in a way OMP misreads is not seen.

## UI E2E suite

`tests/ui-e2e.suite.ts` drives every UI surface that `oh-my-omp/shared`'s surface gate finds under `agent/extensions/` (message renderers, tool cards, widgets, slash commands) in a real omp, once in omp's TUI and once in headless Tern, and checks what each one renders. It is a manual entry: neither `bun run test` nor the `omomp-check` workflow runs it.

- **Command**: after `bun install` here, from this repository's root, `bun ../shared/e2e.ts . --require-tern`, where `../shared` is a checkout of `oh-my-omp/shared` with its dependencies installed. `--gate-only` runs only the surface gate, `--backend tui|tern` one backend, `--filter <text>` the scenarios whose id holds the text. It needs `omp` and `tern` on `PATH` and writes its logs, screens and Tern screenshots under `/tmp/omomp-ui-e2e-logs/` (`--log-dir`).
- **Gate**: each surface the gate finds is covered by a scenario in both backends, and each cover names a surface that exists; a new or renamed surface fails the run until a scenario covers it. This repository has no `omp.extensions` manifest, so each scenario lists the extension it loads in `extensions`.
- **Isolation**: every run has its own temporary home, agent directory, `XDG_*` directories and working directory, `auth.encrypt: false`, `--offline` and a scripted model on the loopback; it never reads or writes `~/.omp`. A scenario's fixture prepares what it needs before omp starts: a `WATCHDOG-*.md` file, a git repository or a linked worktree, an omomp member plugin with its changelog and a `seen.json` marker under the run's home, or a session file the run resumes.
- **Environment**: the TUI backend passes the calling shell's environment on apart from Tern's socket variables. Run it outside a Tern pane, or with `TERM_PROGRAM` and the `TERN_*` variables unset: otherwise omp also writes Tern's native frames into the TUI backend's terminal, and the screen holds their text.

|Scenario|Surfaces|Drives and checks|
|---|---|---|
|`watchdog-command`|`/watchdog`|List, `off <name> session`, list again: the notices in order and in notice style; no model request; the watchdog file is unchanged|
|`omp-config-autoupdate-command`|`/omp-config-autoupdate`|Status, `on`, status: the notices in order; no model request; the switch lands in the run's plugin settings. `run` is not driven, because it fetches GitHub|
|`input-polish-preview-tui`, `input-polish-preview-tern`|`input-polish` widget|The key on a draft opens the preview with the polished draft, Enter sends the polished draft as the prompt, the key on a second draft opens the preview again with the draft dimmed under it. Tern uses `alt+enter`, because headless Tern sends an Option+letter chord as the plain letter|
|`omomp-changelog-start-and-command`|`omomp-changelog-start` message, `/omomp-changelog`|An upgraded member shows the summary start message and advances the marker; `/omomp-changelog last` shows only the latest release day|
|`omomp-changelog-start-expanded`|`omomp-changelog-start` message|`startup.changelogMode: expanded` shows the release days with their categories and entries|
|`turn-judge-replayed-prompt`|`turn-judge` message|A resumed session holding a prompt with two judgments renders both heads and their markdown; the next request carries both prompts|
|`wt-create`|`wt` tool card, `wt-tool` message|`wt` queues `/wt`, the session moves into a new worktree under the run's home, and the created report renders|
|`wt-remove`|`wt_remove` tool card, `wt-tool` message|The check card (SAFE and its confirm value), the confirmed call with that value, the removal report; the worktree directory is gone and its branch kept|

- **Blind spots**: real model replies and the role models' wording; the networked `/omp-config-autoupdate run` and startup auto-update; the default `alt+s` key in Tern; `turn-judge`'s judging itself, whose prompt the suite replays.

## delete-guard Windows acceptance

This node checks `delete-guard` on Windows (issue #69) in real omp sessions: the nested PowerShell and cmd dialects, eval's cmd handoffs, the Recycle Bin backend and the Windows refusal set. Its Windows behavior cannot be observed locally, because OrbStack has no Windows containers.

- **Implementation**: `ci/windows-guard.ts` (setup and sessions), `ci/windows-guard-steps.ts` (the steps and their checks), `ci/windows-env.ts` (the model binding). It is a manual entry; no workflow runs it.
- **Setup**: `bun install -g @oh-my-pi/pi-coding-agent@latest`, the repository's updater `apply` into the account's `~/.omp/agent` (or `PI_CODING_AGENT_DIR`), and every `modelRoles` role bound to `opencode-go/deepseek-v4.1-flash` with `skills.enabled: false`. It uses the account's real home and Recycle Bin, so it runs only on a throwaway Windows machine or account.
- **Steps**: one RPC session per step (`--mode rpc --no-session`, cwd `omp-dg-work` under `%RUNNER_TEMP%`, or under the home directory when that is unset; `--no-ui` except for the permanent steps that answer a confirmation), each asking the model for exactly one tool call. The cases are defined in `ci/windows-guard-steps.ts`. In the UI steps the script answers every `confirm` `extension_ui_request` with the step's value and cancels any other dialog. The prompt says the run is an acceptance test of a deletion guard on disposable probes, so the model has no reason to decline or rewrite the call. Before each step the probe (`C:\omp-dg\d\f`, `C:\omp-dg\p\f` or `C:\omp-dg\keep\f`) is created.
- **Pass criteria per step**: the first call of the requested tool exists (otherwise "model did not call <tool>"), carries the requested input unchanged, and has the expected result — a `delete-guard:` error for `bash`/`eval`, success for `delete`, an error naming the dangerous path for refusals, and for the refused permanent calls an error saying nothing was deleted and to leave `mode` unset — and the probe is as expected afterwards: `C:\omp-dg\d\f`, `C:\omp-dg\p\f` or `C:\omp-dg\keep` still exists; after `trash` the directory is gone and the Recycle Bin (`Shell.Application` `NameSpace(10)`) lists it; after the accepted `permanent` it is gone and not listed. The UI permanent steps also require a confirmation that names the path; the headless one requires none. An account without a Recycle Bin fails with "no recycle bin on runner". The log prints every confirmation, tool call, its result text, `Test-Path` and the Recycle Bin listing, and the model's last reply when a step fails.
- **Exit code**: 0 when every step passes, 1 otherwise, including setup failures.
- **Credential**: `OPENCODE_API_KEY` in the environment, the operator's opencode-go key; the run fails at once without it. Operator decision, 2026-10-30: the same model the other delete-guard checks use, so a failure is the guard's and not a weaker model's. Cost: every run is billed to that key.
- **Not covered**: `bash` (`pty: true`) falling back to PowerShell; WSL; the model matrix of other low-tier models.

Run it on a throwaway Windows machine with Bun and Git for Windows, from a checkout of this repository: `bun ci/windows-guard.ts` with `OPENCODE_API_KEY` set.

## windows-accept entry

This node runs a given Bun script on Windows for an acceptance check (issue #311): the accept scripts of the oh-my-omp Windows tree (#310) are fixed texts in their issues, and their defects show only on a Windows machine without a POSIX userland, which this repository cannot provide locally.

- **Implementation**: `ci/windows-accept.ts`, and `ci/windows-env.ts` (the model binding shared with the delete-guard node). It is a manual entry; no workflow runs it.
- **Command**: on Windows, from a checkout of this repository, `bun ci/windows-accept.ts` with `WA_CHECKOUTS` set to one `owner/repo@<40-hex sha>` per line and `WA_SCRIPT` set to the script text. Without `WA_SCRIPT` it prepares the environment, prints the setup readings and exits 0. It exits with the script's exit code, and 1 off Windows, on an invalid `WA_CHECKOUTS` line, or when setup failed before the script ran.
- **Environment**: `bun install -g @oh-my-pi/pi-coding-agent@latest`; every `modelRoles` role bound to `opencode-go/deepseek-v4.1-flash` with `skills.enabled: false` in the account's `~/.omp/agent/config.yml` (or `PI_CODING_AGENT_DIR`; no repository config is applied), so it runs on a throwaway Windows machine or account. Each checkout is cloned to `src\<repo>` under `%RUNNER_TEMP%` (the home directory when that is unset) and detached at its commit; one with a `package.json` gets `bun install`. The script is written to `windows-accept\script.ts` under the same directory and run as `bun <script>` with cwd and `SRC` set to that `src`, the caller's environment (a script that runs omp sessions needs `OPENCODE_API_KEY`), and a PATH from which every Git for Windows entry except `Git\cmd` is removed — what a default Git install puts on a user's PATH. Setup fails, without running the script, when that PATH still provides `sh`, `env` or `ps`, or `git` does not resolve to `Git\cmd\git.exe`.
- **Output**: setup readings (omp version, checkouts, the programs the reduced PATH resolves), then the script's output between `windows-accept: script begin` and `windows-accept: script exit <n>`.
- **Not covered**: anything a script does not check itself.
