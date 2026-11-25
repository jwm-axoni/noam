# Note verification mockups

The approved design for how a page shows and sets up its verification: the byline badge, the shield's
setup window, and the Governance "By note type" table.

On 2026-11-25 the owner picked **Option A, shield + one setup window**, from three options. The note's
byline shows a "Verified" badge; a shield on the note rail opens one window with the inherited rule,
two modes (Recurring check, Approval steps), verifiers, the check interval and an "I've reviewed this
page" confirm. Governance gets a "By note type" table above the folder rules. On a phone the window is a
bottom sheet.

| Mockup | What it shows |
|---|---|
| [option-A.png](option-A.png) | Desktop: the setup window over a note, then Governance with the type table and Needs review. The yellow notes are annotations, not UI. |
| [phone-sheet.png](phone-sheet.png) | Phone, left half: the setup window as a bottom sheet and the badge. The right half is the "/" menu's phone sheet. |

## Built screenshots that match it

Saved by `app/apps/desktop/scripts/web-e2e-verify.mjs` from the real built app:

| Built screenshot | Matches |
|---|---|
| [built-window-desktop.png](built-window-desktop.png) | Option A: the setup window |
| [built-sheet-phone.png](built-sheet-phone.png) | Phone: the bottom sheet |
| [built-badge-desktop.png](built-badge-desktop.png) | Option A: the byline badge |
| [built-governance-types-desktop.png](built-governance-types-desktop.png) | Option A, admin side: the "By note type" table |

## Known differences

- No author name beside the badge: the web note loads no author data yet.
- No "new" pill on "By note type", and no "N pages have their own setting" link (no endpoint lists page rules).
- Needs review keeps its list + preview layout; items gain an In review pill and a rule line.
- On a phone, verifiers are a list, as on desktop, not chips.
