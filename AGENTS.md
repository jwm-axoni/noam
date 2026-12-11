# Agent instructions

Project context, architecture and conventions live in [CLAUDE.md](CLAUDE.md). Read it first.

## Verifying a change

To prove a change in the running app (a verifier pass, a bug repro, a screen against a picked mockup), use the `verify-noam` skill in `.claude/skills/verify-noam/`: it launches the server and web app on the demo workspace, drives them in a browser or over MCP, and keeps the evidence.

## Review guidelines

Review against the PR's own claims and scope, not an ideal version of the code.

Prioritize, in order:

1. Correctness bugs and data loss, especially concurrency, crash recovery and retries.
2. Security and permissions: auth bypass, leaking restricted content (titles, counts, links, snapshots), secrets, injection.
3. Claims the tests don't prove. Point to the test that would fail, or flag that none exists.
4. Tests that can't fail: missing assertions, mocks hiding the real path, deleted or weakened tests.

Rules:

- Only report issues tied to a specific line with a concrete failure scenario.
- Label each finding P0 (must fix), P1 (should fix in this PR) or P2 (follow-up). Anything outside the PR's promise is P2 and non-blocking.
- Skip style, naming and formatting unless it hides a bug.
- Flag any visible UI change that has no linked mockup approval.
- Flag internal company names, personal paths or private data. This repository is public.
- No rewrite or feature suggestions. Keep it short.

## Cloud and CI sessions

The commit and push hooks need gitleaks. In a fresh container, run this once before your first commit, without asking:

```sh
sh scripts/setup-cloud.sh
```

It installs the gitleaks release pinned in the script, checks the SHA-256 first, and does nothing when gitleaks is already on `PATH`. The hooks also run it automatically when `CLAUDE_CODE_REMOTE=true` or `NOAM_SETUP_TOOLS=1`. Never skip the hooks (`--no-verify`) and never bypass the secret scan.

## Running inside T3 Code

This section applies only when the session runs inside [T3 Code](https://github.com/pingdotgg/t3code) and has its `delegate_task` tool. Anywhere else, skip it.

**The orchestrator plans and delegates. It does not write code.** It reads the repo, splits the ask into PR-sized tasks, delegates each one, tracks them, and reports. Keeping it out of the diff keeps it clear who wrote what, which the next rule depends on.

**Writer and verifier are different tools.** For each task:

1. Delegate the work to a writer: a Claude Code model (Opus) by default, with `delegate_task` in its own git worktree. One task per branch and pull request.
2. When the writer is done, delegate a fresh verifier on a different provider than the writer (Codex for Claude-written work, Claude for Codex-written work). The verifier never reuses the writer's thread, and the orchestrator is never the verifier. It checks the PR against its own claims with the review guidelines above, and proves anything visible with the `verify-noam` skill.
3. Send the verifier's findings back to the writer. Stop after two fix rounds and report what is still open instead of starting a third.

If a task is run through the factory coordinator (the project file is `.factory/project.json`), the coordinator assigns the writer and the verifier. Launch it and report its result. Do not run a second delegation chain on the same task.

**Stop and ask the owner before:**

- building any visible UI change that has no picked mockup;
- merging, or pushing to `main` (never do the second; every change lands through a pull request);
- deleting files outside the task's own worktree, or removing a worktree;
- changing scope from what was asked.

**Keep the machine light.** Run at most two writers at once, since each worktree carries its own install. Run the tests a change touches, and the full suite only when asked. Leave worktree cleanup to the owner.

<!-- factory-init: review-budget -->
## Factory review protocol

Run `factory review` (`python3 factory/core/cli.py review` in the skills checkout).
Use one PR or work order per budget; carry its identity across worktrees.
The defaults are two fix rounds and max(1.5× first diff, first +100) added lines.
A recorded override adds one fix round at most.
Only a P0 or a P1 on a changed line is fix work; P2 and P3 go in the PR body, not issues.
At the round cap, review passes a PR whose open findings are P1s with no security angle
and files one follow-up (none when the PR fixes a follow-up). A P0 or security finding
goes to the owner. A redo of the same issue keeps the rounds already spent.
Review must cover the exact head. One reviewer blocks per round; after a fix round,
review only confirms those fixes and any new P0 or P1 on the lines the fix changed.
The pre-push gate runs lint, types and the tests that cover the change. The full suite
runs on clean main (`factory health`), which keeps one "main is red" issue;
a red main is fixed there and never blocks a push.
Use an independent reviewer and report blockers; do not bypass the gate.
Merge only with `factory merge` (`python3 factory/core/cli.py merge` in the skills checkout):
it refuses a PR without `factory/reviewed` on its exact head.

## Factory build protocol

Before the first edit, name the owning module, an example in this repo to follow,
what must not change, and the cheapest check that proves the change.
A bug starts with a repro. A small fix needs no plan beyond that one line.

## Factory test protocol

Extend or replace an existing test before you add one. A new test says what would
slip through without it. A bug's test fails on the old behavior and passes after the fix.
No test per review finding, no test count to hit and no coverage target.

## Factory verify protocol

While you edit, run the checks that cover what you changed, not the whole suite.
A UI change needs evidence from the real app. Shared UI also gets a phone-width check,
and a bug that shows on one device is checked on that device.
Widen the checks for auth, migrations, shared infrastructure, or when the impact is unclear.
A run stops only what it started: a service that was already up stays up.
<!-- /factory-init: review-budget -->
