---
tool: find
name: coverage
title: What a find search covers
when: before concluding behavior is absent, when hits look thin, or before searching a large tree or hidden files
upstream: pi-coding-agent@19.9.0 src/tools/jfind/{index,cascade,tree,keywords}.ts, omp://tools/find.md § Outputs, § Flow, § Limits & Caps, § Errors
hiddenFromIndex: true
inject:
  - id: find-coverage-error
    tool: find
    onError: true
  - id: find-coverage-partial
    tool: find
    resultPattern: '(?:partial:|no hits for|truncated|unavailable|before any passage was verified|no eligible files|find is disabled)'
---
# What a find search covers

- Skipped entirely: hidden files, gitignored paths, build-output directories, lockfiles, binaries, credential files (committed templates `.env.example`, `.env.sample`, `.env.template`, `.env.dist` are NOT excluded), and empty files. To search a hidden file, pass it alone as `path`.
- One file as `path`: every passage is verified, or the call fails with `find cannot judge the whole explicit file` (over 320 KB or 40 passages, or a line over 8 KB); use `grep` or `read` then.
- Directory funnel: every eligible file is pre-ranked by keywords (from `query` plus `grep_keywords`; quoted phrases count as one term); the judge ranks the top 128 by filename; at most 20 files are read (4 MB each), cut into up to 24 windows/file @ 8 KB, sketched and filtered at 0.45 cutoff (up to 40 passages verified). With Spotlight ranking on, small scopes (up to 48 files and 260 KB) are verified directly; larger ones have their filenames ranked by Spotlight and up to 48 passages (240 KB) verified without sketches. Only verified passages scoring ≥ `find.hitThreshold` (default `τ = 0.20`; scores below ~0.4 are weak evidence) are returned. Good `grep_keywords` (identifiers, error strings) decide which files get read.
- The whole call has `find.timeoutMs` (default 20 s), and concurrent `find` calls in a session share 16 judge request slots:
  - Deadline during verification with passages verified (`timeout.verified > 0`): returns verified hits and appends `partial: timed out after 20.0s with V of P passages verified; unverified files may still match` (plus `lexicalFallback` literal keyword matches when `hits.length === 0`). Narrow `path` or use `grep` before concluding absence.
  - Deadline before any passage was verified (`timeout.verified === 0`): returns a non-error notice `find timed out after 20.0s at "<phase>", before any passage was verified. This is not evidence of absence; narrow path, or use grep` along with `unranked literal keyword matches` (`lexicalFallback`) when available.
  - Deadline before any file was judged: throws `find timed out after 20.0s at "<phase>", before any file was judged`.
- Coverage: `complete`; `partial` (`F of R` judge requests failed or ran out of time, the keyword scan was cut short, or the deadline cut verification short — unjudged/unverified files may still match); `unavailable` (every judge request failed, or some failed and the rest ran out of time — returns an error notice plus `lexicalFallback` literal matches when available; use `grep`, never read it as absence).
- `no hits for "…" (τ 0.20)` only means no verified passage reached the threshold; `not exhaustive: passages were verified in V of L eligible files` says how much was left unchecked. Rephrase, widen `path`, or `grep` before concluding absence.
- Each hit shows up to three `path:start-end p snippet` ranges; `N lines judged, partial` means not every line of that file was judged. Read the ranges to confirm.
- `path` is one file or directory (host or internal URL such as `omp://`, `skill://<name>`, `local://`); `ssh://` needs exec approval. `http(s)://` URLs, `;`-delimited path lists, and line selectors (`:start-end`) are rejected.
