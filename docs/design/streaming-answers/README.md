# Streaming answers: how the Ask looks while it writes

Issue #204, the visible part of "stream the answer as it is written, with sources sent first". The server
already streams (PR "Ask: stream answers, sources first"): with `Accept: text/event-stream` the Ask sends a
`sources` event (every page it sent to the model, in the citation shape), then `delta` pieces of the answer's
text, then one `done` event that is exactly today's JSON answer. Nothing in the web app uses it yet. These are
the options for what a person sees in the meantime. **No UI code is written until one is picked.**

Every option keeps the finished turn's contents as they are today: the answer, then the cited pages as
chips with the picked section popovers (`docs/design/ask-citations/`, option B). The same scenario runs
through all of them: "Can I work from another country?" on Remote work. Claude reads four other pages, and
the answer cites three of them (Travel policy is read but not used).

## Options

| | What you see before the first word | While it writes | Stop | When it is done | Trade-off |
|---|---|---|---|---|---|
| **A. Sources on top** | The four pages as chips above the answer, "Reading 4 pages", and a quiet "Writing…" | Text under the chips; a chip's sections open on hover | The send button turns into a square | The row stays on top, renamed "Used", uncited pages gone | Sources are usable at once and never move, but the finished turn changes shape: chips above the answer, not under it |
| **B. A quiet status line** | "Claude · reading 4 pages" in the Claude line that is already there | "Claude · writing", text with a soft caret | "Stop" at the end of the Claude line | The line reads "Claude" again; today's "Also looked at" chips appear under the answer | The calmest, nothing jumps and the finished turn is exactly today's, but the pages can't be opened until it is done (their names are in the line's tooltip) |
| **C. Chips where they land** | Dashed chips under an empty line, "Looking at" | Text above the chips pushes them down; sections open on hover | A small "Stop" pill above the box | Uncited pages drop; the rest turn solid, "Also looked at" | Usable early and the finished turn is today's, but the chips slide down with each new line, away from a pointer resting on one |

The same rules hold in every option:

- **Waiting state:** nothing but the line or chips described above. No spinner, no skeleton, no banner.
- **Text:** arrives in place with a thin caret at the end. Markdown is drawn as it arrives. A `[[wikilink]]` becomes a link once its closing `]]` arrives.
- **Stop:** ends the request. The client closes the stream, the server aborts the model call, and the turn keeps what was written under a quiet "Stopped" note. No changes are offered from a stopped turn.
- **Errors:** an `error` event replaces the partial text with today's error line.
- **Source numbers:** Home's Ask numbers its source cards and puts that number beside each link. In every option those numbers appear only with `done`, because they follow the cited order, which is known only then. While writing, Home shows plain links.
- **Citation popovers:** in A and C a chip opens during writing and lists the sections that were sent. In B there is nothing to open until the answer is done. In all three, only cited pages remain at the end, so a chip never stays for a page the answer did not use.
- **Floating card and phone sheet:** they draw the same turn the rail does (`AskTurnView`), so each option applies to them unchanged.

## Recommendation: B

B adds nothing to the screen: the status lives in the Claude line every turn already has, and the finished
turn is exactly what people know now, so nothing jumps when the answer completes. The sources still show up
first, as "reading 4 pages", which is what tells a person the answer is grounded. A trades that calm for
clickable chips that change the finished layout. C keeps the layout but moves chips under the pointer while
text arrives. B is also drawn in dark.

## Files

| File | What it shows |
|---|---|
| [options.html](options.html) | Every frame, self-contained; the hash picks one (`#b-states`, `#a-rail-1280`, `#c-card-390`, add `-dark`) |
| `option-<a\|b\|c>-states.png` | The rail in three moments: before the first word, writing, done |
| `option-<a\|b\|c>-rail-1280.png` | The whole window at 1280 px, the rail mid-answer |
| `option-<a\|b\|c>-card-1280.png` | The floating page card mid-answer at 1280 px |
| `option-<a\|b\|c>-rail-390.png` | The rail at 390 px (full screen) |
| `option-<a\|b\|c>-card-390.png` | The page card's bottom sheet at 390 px |
| `option-b-states-dark.png`, `option-b-rail-1280-dark.png`, `option-b-card-1280-dark.png`, `option-b-card-390-dark.png` | The recommended option in dark |

Rendered at 2x (Chromium, `deviceScaleFactor: 2`) from `options.html`, with tokens copied from
`app/apps/desktop/src/web/web.css` and the bundled Inter font.
