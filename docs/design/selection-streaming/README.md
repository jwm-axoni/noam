# The selection box while its answer streams

Issue #266, left over from #263 (streaming Ask answers, `docs/design/streaming-answers/`). A selection's answer
already streamed and could be watched in the rail or the floating card, but the box under the selection said
"Thinking…" until the answer was done and had no Stop of its own. Whether an answer ends as text or as tracked
changes is only known at `done`, so the box cannot simply write the text in as it arrives.

## Options

| | While it reads and writes | Files |
|---|---|---|
| A. Status line only | The box keeps its one row: "Peekaboo · reading 3 pages", then "Peekaboo · writing", with Stop; no text until `done` | `option-a.png`, `option-a-dark.png` |
| B. The text writes into the box | The answer writes in under the row with the caret; an edit then gives way to the tracked changes, its first line kept as one quiet line | `option-b.png`, `option-b-dark.png` |
| **C. Status line and one line of the newest words** | "Peekaboo · reading 3 pages" with Stop, the pages named on a second line; then "Peekaboo · writing" with Stop and only the newest words on that one fixed line. At `done` the line goes and the box is today's answer or today's tracked changes | `option-c.html`, `option-c.png`, `option-c-dark.png` |

All three side by side: `overview.html`, `options-overview.png`.

## Picked: C, built (the owner's call, 2026-12-04)

Every decision is in the pure `app/apps/desktop/src/web/selectionAskModel.ts`: `selectionStreamView` (which
state the box is in, its status, Stop and what its line shows) and `selectionPreviewWords` (how the newest words
are cut to one plain line), with unit tests in `src/web/__tests__/selectionAskModel.test.ts`. The box is
`src/web/SelectionAsk.tsx` (`SelectionPreview`), the styles are `.sel-ask-status`, `.sel-ask-btn.is-stop` and
`.sel-ask-preview` in `src/web/web.css`. Browser proof: `app/apps/desktop/scripts/web-e2e-select-ask.mjs`.

### Two layouts, one design

The mockup draws the box's classic bar (the request on the left, the actions on the right) in Serenity's colours.
Since PR 3a (#265), Serenity, the default theme, draws this box in its quiet layout: the request as the drawer's
bubble on top, the actions after the content, the sources folded into "N sources". The finished states were already
that way before this PR and are unchanged. For the streaming states the built box keeps each theme's framing:

- **Any other preset (the classic bar):** exactly the mockup: request on the left, status and Stop on the right, the
  line under it (`built-reading-classic.png`, `built-writing-classic.png`, `side-by-side-*-classic.png`).
- **Serenity (the default):** the request bubble on top, then the status and Stop, right-aligned like the quiet
  box's other actions, then the same line (`built-<state>[-dark].png`, `side-by-side-<state>[-dark].png`).

### Parity list (every element of the option C mockup)

| Element in the mockup | Built? |
|---|---|
| **1 Reading** · the bar's sparkle and the request ("Rewrite clearer") on the left | Built in the classic bar. **Differs** in Serenity: the request is the quiet bubble on top (PR 3a's framing, kept) |
| "Peekaboo · reading 3 pages" with the three dots, right of the request | Built. It is the rail's `askLine` with the person's helper name (a renamed helper shows its name, proved with "Ziggy"); the count leaves the open page out, as the rail does. The dots are still under reduced motion |
| Stop: a ghost button with a small square, at the end of the line | Built. It is the conversation's own Stop (`AskThreadsApi.stop`), the same controller the rail's and the card's Stop end; no second one. The browser run counts one aborted request per Stop |
| The second line naming the pages ("Expense reimbursement · Travel policy · Equipment"), smaller and grey | Built. A list too long for the line ends in "…", and the whole list is its tooltip (my call; the mockup's fits) |
| No box to type in while it reads or writes | Built |
| Nothing drawn in the page but the selection mark | Built (checked: no tracked marks, the note's text unchanged) |
| **2 Writing** · "Peekaboo · writing" and Stop | Built |
| One line of the newest words, fixed height, fading in from the left, with the caret | Built: 21 px, the end of the answer so far, plain text (no `**`, no `[[` until it closes, then the page's name; no `#`, `-`, `>` or code tick of a line being started; never HTML). **Differs:** the fade shows only once the words are wider than the line, so the first words of an answer are not faded (my call). The last word can be half-written while the stream delivers it; the mockup ends on a whole word. The caret does not blink under reduced motion. Not drawn in the mockup, built after review: the cut never splits a character (an emoji, a family or flag emoji, a letter and its accent; `Intl.Segmenter` where the webview has it, a surrogate/mark/joiner rule on the Safari 13 webview), an answer of only emoji shows its emoji, and a right-to-left answer (Hebrew, Arabic) keeps ITS newest words in view, on the left, with the fade on the right (`dir="auto"` on the line; `built-writing-rtl.png`) |
| The box never grows while it writes | Built. The run reads the box's height while the words arrive: 126.5 px reading, writing and at every read until `done` (Serenity; same rule in the classic bar) |
| **3 Done, a plain answer** · the answer, a link, "Used" with the source chip, Try again and Done, the box to type in | Unchanged from today (the line goes); the screenshots show the whole box: the answer, its link, the sources, Try again, Done and the box to type in. **Differs** in Serenity as before this PR: the folded "2 sources" line instead of the "Used" chip (`built-answer.png` shows it opened, because the run opens it to read the names; `built-answer-dark.png` shows it folded) |
| **4 Done, tracked changes** · old text struck, new text underlined, Keep / Discard / Try again, "Used" | Unchanged from today (the line goes). Serenity folds the sources, as before |
| **5 Stopped** · "Stopped before Peekaboo finished. Nothing was changed." as a quiet grey line, Try again and Done, the box to type in | Built. **Changed** from today's red error line to the drawn quiet line (`selectionOutcome` now gives `stopped` its own kind). Stop in the rail or the card still leaves the box open with this message |
| Dark: the writing state | Built (`built-writing-dark.png`). The other dark states are built too; the mockup's dark sheet draws only Writing, so the other dark side-by-sides show the mockup's own frames rendered with its dark tokens |
| The window around the box (sidebar, top bar, the page, the mascot, the rail) | Not part of this change. The built screens run on the demo seed's "Remote work", which has a cover, an icon, a byline and its own text; the classic and dark runs come after earlier steps of the same run edited the verified page, so its byline reads "Changed since verified" there |

Not drawn in the mockup, built as my calls:

- **Before the pages are known** (the first moment, or a server that answers plain JSON and never streams): the
  status is the helper's name alone, with Stop, and the line says "Thinking…" at the same height, so the box does
  not grow when the pages arrive. A plain JSON answer then lands exactly as before.
- **Only the open page read:** "reading this page", and the line names the page.
- **The moment after `done`** while the box works out whether the answer is text or tracked changes: the line keeps
  the answer's last words with no Stop, instead of falling back to "Thinking…" for a frame.
- **An error mid-answer:** the line goes and today's failure line shows, with the helper's current name ("Ziggy
  couldn't be reached. Try again in a moment.", `built-error.png`).
- **This Mac's own route** (a local CLI) is unchanged: "Thinking…", no status, no Stop, no line.
- **Below 700 px** nothing changed: Ask opens the page card's bottom sheet, which already streams.

### Built screens

1280 px, 2x, light and dark: `built-reading`, `built-writing`, `built-answer`, `built-tracked`, `built-stopped`
(each also `-dark`), `built-error.png`, a right-to-left answer while it writes `built-writing-rtl.png`, and the classic bar `built-reading-classic.png`,
`built-writing-classic.png`. Beside the picked mockup, whole screens at 1x: `side-by-side-<reading|writing|answer|tracked|stopped>.png`,
`side-by-side-<reading|writing|tracked>-dark.png`, `side-by-side-<reading|writing>-classic.png`.
