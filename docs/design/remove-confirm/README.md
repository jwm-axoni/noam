# Removing a review rule asks first

Settings › Verification (governance): the × on a folder or type rule used to remove it at once.
Three ways to ask first, drawn on the review seed:

- `A-inline-buttons.png`: Remove and Keep in the row's last cell (they stack in that narrow column).
- `B-row-question.png`: the row turns into the question, "Remove the rule for HR? Its notes …", with
  Remove and Keep. **Recommended.**
- `C-confirm-window.png`: a small confirm window over the page.

Pick: pending the owner's choice (the branch builds B).

## Parity list for B (`built-B.png`)

- The whole row is replaced by one cell across every column, on the subtle background.
- Bold "Remove the rule for <name>?" then a muted line saying what happens: a folder rule's notes
  "follow the next rule up again", a type rule's pages "follow their folder's rule again".
- Remove (danger, soft) and Keep on the right, the same `web-btn is-sm` buttons other settings use.
- Focus lands on Keep; Escape keeps the rule; only Remove sends the PUT.
