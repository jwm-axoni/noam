# Ask option B2: highlight text, then edit in place

The owner picked **Option B2: highlight text, then edit in place** ([mockup-B2.png](mockup-B2.png); phone:
the right screen of [mockup-phone.png](mockup-phone.png)). Selecting text in a note adds **Ask** to the
selection toolbar. Ask opens a small box right under the text, with quick edits as chips and an "Ask about
the selection…" box. An answer that proposes edits is drawn as tracked changes inside the page, with Keep,
Discard and Try again underneath. Nothing is written until Keep.

It is the same server Ask as the rail and the floating card: `POST /api/orgs/:orgId/ask` with the open
`docId` and, new on the web, `selection` (the exact selected text; the server already checks that it is in
the text the model may see of the note). There is no second Ask path. The selection asks join the one
conversation per (vault, page) that the card and the rail share, and each selection turn carries its quote.

Every decision is in the pure `app/apps/desktop/src/web/selectionAskModel.ts` (unit tests in
`src/web/__tests__/selectionAskModel.test.ts`). The editor side is `src/lib/editor/selectionAsk.ts` (a CM6
StateField: the box widget, the selection mark and the tracked-change decorations, all decoration only;
tests in `selectionAsk.test.ts`), the toolbar button is in `src/lib/editor/comments.ts`, the box is
`src/web/SelectionAsk.tsx`, and `LiveNote.tsx` / `WebApp.tsx` / `PageAsk.tsx` wire it up. Browser proof:
`app/apps/desktop/scripts/web-e2e-select-ask.mjs` (demo seed).

## How it works

- **Offered** only while the page's Ask is set up and its model allowed (`GET …/ask/status`;
  `selectionAskOffered`, which the web calls with the status alone each time the toolbar is drawn).
  The toolbar itself only shows for ONE non-blank selection range (`comments.ts`), so Ask never does
  either. Otherwise the toolbar is exactly what it was.
- **The box** is a CM6 block widget placed after the line where the selection ends. Its host element is
  created once per box and React is portalled into it, so a redraw never tears down what is typed. The
  selection collapses when the box opens (so the toolbar steps aside), and the text asked about is drawn with
  a mark instead.
- **Chips.** On a note you can edit: Rewrite clearer, Make shorter, Fix spelling and grammar, Turn into a
  list, Explain this. On a view-only note: Explain this, Summarize this. Each edit chip's prompt names the
  page, quotes the selection, and asks for ONE edit that replaces exactly the selected text and changes
  nothing else (`selectionChipPrompt`). The typed box sends the question as typed. A selection over the
  server's 4000-character cap is said to be too long instead of sent.
- **Tracked changes.** The server's suggestions are re-planned with `planAskEdits` against the editor's
  current text, then mapped back onto the ORIGINAL text through one composed ChangeSet (`trackedRanges`), so
  sequential edits and edits that rewrite an earlier insert still land on the right spans. Each range is a
  struck red mark over what goes and a green underlined `<ins>` widget of what comes. They are decorations:
  the Markdown, the Y.Text and every teammate see nothing until Keep.
- **While it is pending** the ranges follow edits by mapping. An edit that touches a tracked range drops the
  drawing (mapped spans over changed text would be wrong), and any edit at all makes Keep refuse.
- **Keep** is the rail's Apply (`applyAskTurn`): it re-checks the sha256 of the editor's text against every
  suggestion's `revision`, re-plans, and dispatches ALL the edits as ONE transaction through `editHandle`, so
  one undo takes it all back and live sync carries it. If the text moved, it is refused in plain words and
  nothing is written. A plan that no longer fits, or a revision that already moved when the answer lands, is
  never drawn: the box shows the refusal with Try again.
- **Discard** rejects the turn and removes the drawing. **Try again** rejects it and re-asks the same request
  about the selected range AS IT IS NOW (`retrySelectionRequest`): after a teammate's edit inside it, the edited
  text is sent (a chip's prompt is rebuilt around it), never the first text the server no longer finds; with
  the range deleted it asks for a new selection in plain words and sends nothing.
  **Esc** or a **click outside** closes the box; with a change pending that is a Discard. Apply and Reject on
  the same turn in the rail or the card are not "outside": they settle the turn, and the box closes after.
  The box going away any other way (another note opened, its view rebuilt) also discards a pending change and
  takes its marks out of the page.
- **No edits:** the answer is text in the box (the shared answer rendering: `[[wikilinks]]` open notes,
  `**bold**`), with the "Used" source chips.
- **Read-only:** Ask is offered (Comment and Ask, no Bold or Link), answers only, never Keep (nor Apply in
  the rail, the card or the sheet), with a plain line saying why.
- **The rail and the card** show each selection turn with its quote above the question; there the
  suggestions are the shared diff with Apply / Reject as before.
- **Phone, below 700 px:** the bar is Copy | Comment | Ask, kept 16 px in from the screen's edges. Ask collapses the selection and opens the PR 1
  bottom sheet with the selection pinned as a quote above the box (× unpins it), the selection chips in place
  of the page actions, and edits as the shared diff with Apply / Reject. Inline tracked changes are desktop
  only.

## Proof

- Unit: `src/web/__tests__/selectionAskModel.test.ts` and `src/lib/editor/selectionAsk.test.ts` (41 tests,
  with `pageAskModel.test.ts` 46).
- Browser: `scripts/web-e2e-select-ask.mjs`, 82 checks (demo seed; the browser answers the two Ask routes).
  It covers Keep, Discard, Esc, a click outside, Try again (also after a teammate's edit inside the
  selection, and with the selection deleted), the stale refusals, the rail's Apply on a pending change, the
  rail and the box on a view-only note, dark mode, and the phone bar's gutter, sheet and diff.

## Screenshots

| | Desktop 1280 | Phone 390 |
|---|---|---|
| Selection toolbar with Ask | [01-toolbar-ask-1280.png](01-toolbar-ask-1280.png) | |
| The box with chips | [02-box-chips-1280.png](02-box-chips-1280.png) | [07-phone-sheet-quote-390.png](07-phone-sheet-quote-390.png) (sheet, quote pinned) |
| Tracked change with the Keep bar | [03-tracked-keep-bar-1280.png](03-tracked-keep-bar-1280.png) | [phone-sheet-diff-390.png](phone-sheet-diff-390.png) (shared diff) |
| After Keep | [04-after-keep-1280.png](04-after-keep-1280.png) | |
| A plain answer in the box | [05-plain-answer-1280.png](05-plain-answer-1280.png) | |
| Read-only | [06-read-only-1280.png](06-read-only-1280.png) | |
| Dark | [08-dark-tracked-1280.png](08-dark-tracked-1280.png) | |

## Parity with the mockup

| # | Mockup element | Status |
|---|---|---|
| 1 | Ask (sparkle + "Ask") in the selection bar, next to Bold, Link and Comment | Built. It comes after Comment and carries the lit state Comment had, so the bar still has one lit tool |
| 2 | A box right under the selected text | Built, as a block in the page under the selection's last line (it pushes the text below down, as in the mockup) |
| 3 | Old text struck through in red | Built (`cm-ask-del`) |
| 4 | New text underlined in green, right after it | Built (`cm-ask-ins`, an inline widget) |
| 5 | Bar: sparkle + the request label | Built: the chip's label or the typed question |
| 6 | Keep (dark, with a check) | Built. It inverts in dark mode |
| 7 | Discard | Built |
| 8 | Try again (ghost) | Built |
| 9 | "Used" row with "Expense reimbursement · approved" | **Changed, per the brief.** The source chips are the shared citation chips: an approved source carries the shield and the tooltip "Approved version", not the words "· approved" |
| 10 | The page below moves down to make room | Built (the box is in the flow) |
| 11 | Quick-edit chips and "Ask about the selection…" (step 1, described in the brief) | Built: the four the brief names plus "Explain this", which answers without edits |
| 12 | "Ask about this page · Ctrl J" pill at the bottom right | **Changed, per the owner (PR 2).** It is the mascot alone, floating with no circle, at every width; its name says the words and a speech bubble on hover or focus says "Ask me anything" + the shortcut (see `docs/design/ask-b/`) |
| 13 | Phone: Ask beside Copy and Comment | Built |
| 14 | Phone: opens the same sheet with the selection pinned | Built |
| 15 | Phone: no horizontal scroll | Built (checked with the bar, the sheet and the diff) |
| 16 | Dark mode: toolbar button, box, tracked colours, bar | Built |

Not in the mockup, from the brief: read-only (built), the stale refusal on Keep (built), the shared
conversation with the quote in the rail (built), Esc and click outside (built).

## Deviations

- **Ask is hidden** from the toolbar when the page's Ask is not set up or its model is not allowed. Offering
  a button that can only say "not set up" seemed worse than the bar as it was.
- **"Explain this"** is a fifth chip on an editable note, and a view-only note gets Explain this and
  Summarize this instead of the quick edits.
- **One question at a time per page.** A selection ask while another question on the same page is still
  being answered says so instead of queueing it (the conversation is shared with the rail and the card).
- **Read-only in the rail, the card and the sheet:** suggestions on a view-only note show without Apply or
  Reject and with the read-only line.

## Known gaps

- The box is placed after the line where the selection ends. Inside a block the editor draws as a widget (a
  table, a columns fence), that line may be hidden by the widget, and so may the box.
- The tracked change is drawn once per answer. If a teammate's edit touches the change, the drawing is
  dropped and Keep refuses; there is no automatic re-plan against the new text (Try again does it).
- The web note's text scrolls inside the editor under the cover and title (existing layout, not changed
  here), which is why scrolled screenshots show the text passing under the title.
- Untested in a browser: the "still answering another question on this page" notice. The too-long
  selection and the touched-change paths are covered by unit tests only (`selectionAskModel.test.ts`,
  `selectionAsk.test.ts`); the browser run covers a teammate's edit inside the selection through Try again.
