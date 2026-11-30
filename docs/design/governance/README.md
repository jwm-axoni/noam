# Workspace settings → Verification (route `governance`, picked option A, "One full page")

On screen this page is **Verification** (the nav row, breadcrumb and heading). John picked that name on 2026-11-30 to replace "Governance"; `governance` stays in code.

- `picked-optA.png`: the mockup that was picked.
- `built-desktop-1440.png`: the real web build on the demo seed (`pnpm run seed:demo:reset`).

The demo seed sets a vault default (every 90 days, note owner), folder rules (HR / Policies and Legal reviewed
by their team, Sales / Playbook every 90 days, Meetings exempt), type rules (policies use approval steps
verified by HR, decisions a 90-day recurring check), HR and Legal as managed spaces, and "serve approved
text, flag stale" for AI reads. The sweep then gives 5 stale, 1 overdue and 1 due note.

Known gaps against the mockup:

- No "It links to a note that was deleted" stale criterion and no "Also email a digest" row: the server has
  neither yet.
- Feed recipients are checkboxes (Note owner, Admins), not removable chips with stewards; the server refuses
  `stewards` as a recipient because folders have no owning department yet.
- No "Saved · changes apply on the next nightly check" note in the top bar.
- The never-approved flag is off on the demo: every note sits under the vault's review rule, so it would
  flag the whole bulk vault.
- The Managed badge shows only on the managed folder itself (Legal), not on a rule for a folder inside one
  (HR / Policies sits inside the managed HR space).
