---
tool: github
name: pull-requests
title: Creating, updating, checking out and pushing PRs
when: before `pr_create`, `pr_update`, `pr_checkout` or `pr_push`
upstream: pi-coding-agent@19.9.0 src/tools/gh-pr-checkout.ts, src/prompts/tools/github.md, omp://tools/github.md § Modes / Variants
---
# Creating, updating, checking out and pushing PRs

- `pr_create`: give `title` (or `fill: true`, which excludes `title` and `body`). `body` is Markdown; omitted or empty means no body (never opens an editor). `base`/`head` pick branches (`head` defaults to the current one; for a branch pushed to a user-owned fork pass `<fork-owner>:<branch>`); `draft`, and `reviewer`/`assignee`/`label` as string arrays. The result has the URL, state, base/head and labels but not the body: read `pr://<N>` to see it.
- `pr_update`: one `pr` (number, URL or branch) and at least one change: `title`, `body`, `base`, `draft`, `state` (`open`/`closed`), or `reviewer`/`assignee`/`label`, which only add. Blank text fields are ignored, so it cannot clear a body. Steps run in order (reopen, edit, draft/ready, close); a failure names those already applied.
- `pr_checkout`: `pr` is a number, branch name or PR URL, or an array of them for a batch; omitted = the PR of the current branch. Each PR gets its own git worktree (under `~/.omp/wt` unless configured) on branch `pr-<number>`; your working tree is untouched. New worktrees follow `worktree.clone` (default `true`, copy-on-write clone falling back to plain checkout with a warning; reported as `clonedWith`) and `isolation.backend` (default `auto`). An existing matching worktree is reused (`reused`); a stale `pr-<number>` branch without a worktree needs `force: true`. Cross-repository PRs get a `fork-<owner>` remote. Batches report failures per PR.
- `pr_push`: only for a branch made by `pr_checkout` (it records where the PR head lives). Pushes `branch`, or the `pr-<number>` branch resolved from `pr` (number, `#N` or PR URL), or the current branch to the PR's head ref with git directly; `forceWithLease: true` after a rebase. `repo` is ignored.
- Use these for the remote and git side; read PRs with `pr://<N>`, `pr://<N>/diff`, `pr://<N>/diff/<i>`.
