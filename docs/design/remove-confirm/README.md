# Removing a review rule asks first

Settings › Verification (governance): the × on a folder or type rule used to remove it at once.
Three ways to ask first, drawn on the review seed:

- `A-inline-buttons.png`: Remove and Keep in the row's last cell (they stack in that narrow column).
- `B-row-question.png`: the row turns into the question, "Remove the rule for HR? Its notes …", with
  Remove and Keep.
- `C-confirm-window.png`: a small confirm window over the page.

Pick: **C** (the owner's call, 2026-11-30, on the decision card).

## Parity list for C (`built-C.png`, `built-C-phone.png`)

- A white window 380 px wide, rounded, centred over a dim scrim (`AdminBits.tsx ConfirmWindow`,
  portalled to `<body>`); below 700 px it is a bottom sheet with full-width buttons.
- Title "Remove the rule for <name>?", then a muted line saying what happens: a folder rule's notes
  "follow the next rule up again", a type rule's pages "follow their folder's rule again".
- Keep and "Remove rule" (danger, soft) on the right, the ordinary `web-btn` buttons.
- Focus lands on Keep and Tab stays inside; Escape or a click on the scrim keeps the rule and puts
  focus back on the ×; only "Remove rule" sends the PUT, and the window closes after it.

Same change (the owner, 2026-11-30): the boxes in each Governance table column line up and are one
size whatever their words (the "how often" box 140 px, the other pickers 168 px, a long name cut with
an ellipsis). `web-e2e-governance.mjs` checks both edges and widths.
