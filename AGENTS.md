# Agent instructions

Project context, architecture and conventions live in [CLAUDE.md](CLAUDE.md). Read it first.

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
