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

## Picked: B, built

The owner picked **B, a quiet status line**. It is built in the rail's Ask panel, the floating page card and
its phone sheet (all draw `AskTurnView`), Home's Ask box, and under the hood for Ask on a selection. Every
decision is in the pure `app/apps/desktop/src/web/askStreamModel.ts`; the stream is read by
`app/apps/desktop/src/lib/askStream.ts` (`ApiClient.askStreamed`). Browser proof: `web-e2e-ask.mjs` (rail),
`web-e2e-page-ask.mjs` (card), `web-e2e-home-ask.mjs` (Home), `web-e2e-select-ask.mjs` (selection), whose
stand-in (`web-e2e-ask-stream.mjs`) answers as an event stream with a visible delay.

### Parity list (every element of the option B mockup)

The owner's call in PR #263, on top of option B: **the line and the panel header name the person's helper.**
Where the mockup says "Claude", the built line says the helper's name ("Peekaboo" unless the person renamed it in
Your helper; the default while their prefs load), and the rail panel's header draws their mascot where the sparkle
was. Every message that names the answerer on the server route uses the same name, put in when it is drawn, so a
turn never shows two names (a name that loads late renames its error too). The model line under the box
("claude-sonnet-5-5 · runs through …") is unchanged, and so is the Mac's local route ("Claude Code").

| Element in the mockup | Built? |
|---|---|
| Before the first word: "Claude · reading 4 pages" in the answerer's line, with "•••" | Built, as "Peekaboo · reading 4 pages" (owner's call above). The count is the pages sent other than the open one (the chips leave it out too); with only the open page it reads "reading this page" (not drawn, my call). The dots fade gently; still under reduced motion |
| The pages' names in the line's tooltip | Built (`title` on the line) |
| "Stop" with a small square at the end of the line | Built, in reading and writing, and before the sources arrive. Not on a turn answered by this Mac's own tool (the local route cannot be stopped and does not stream; it looks as it did before) |
| Nothing else while waiting: no spinner, no skeleton, no banner | Built. Before the `sources` event arrives, today's "Thinking…" line stays under the line (that moment is not drawn) |
| Writing: "Claude · writing", Stop, the text as it is written with a soft caret | Built, as "Peekaboo · writing". The caret blinks softly; it does not blink under reduced motion |
| Markdown drawn as it arrives; a `[[wikilink]]` becomes a link once its `]]` arrives | Built. An unfinished `[[…` is not drawn until it closes and an unclosed `**` shows its words plain (`draftText`) |
| Done: the line reads "Claude" again; today's "Also looked at" chips under the answer, cited pages only | Built, as plain "Peekaboo", so the line keeps one name in every state. The finished turn is drawn from `done` only; the rail's browser run proves its markup equals the JSON path's turn |
| Stop: the turn keeps what was written under a quiet "Stopped"; no changes offered | Built. A stopped turn has no chips and no changes and is never sent as history. Whichever of Stop and `done` lands first wins (`landStream`) |
| Errors: an `error` event replaces the partial text with today's error line | Built (a broken stream too: today's "Couldn't reach the server") |
| The panel header: sparkle, "Ask · on this page", × | Built, with the person's mascot (still, 18 px, in the title's line box) in place of the sparkle (owner's call above) |
| The composer and the model line under it | Unchanged |
| The text the mockup shows sits under the line, the rest of the list empty | Built. A long answer keeps its newest text in view while the reader is at its end; a reader who scrolled up is left where they are, also when the answer is done (the chips and changes come into view only for a reader at the end). Not drawn either way |
| Floating card: mascot, Start over, Open in panel ↗ | Unchanged, except that Start over can now be pressed while a server answer is written: it stops it and clears the conversation. While this Mac's own tool answers it stays off, as before (its run cannot be stopped) |
| Phone sheet: grip, mascot, Start over, Open in panel, box | Built. On touch the card's mascot also shows today's "✎ Personalize" chip, which the mockup leaves out (unchanged by this PR) |
| Phone sheet height while writing (about two thirds of the screen in the mockup) | **Not built: taller sheet while writing.** The sheet sizes to its content up to 82% of the screen (`.web-page-ask-card` `max-height: 82vh`), as it does today with a finished answer of that length; this PR does not touch that rule. The mockup draws it taller, with empty space under the text. A long answer grows the sheet as it writes |
| Home: plain links while writing; source cards only once done | Built. Home's own byline line carries the status and Stop ("Peekaboo · reading 4 pages"); Home has no source numbers since its earlier redesign, so there are none to hold back. Home is not drawn in the mockup |
| Section popovers only once done | Built (chips exist only once done) |

What stops a request: Stop, Start over (in the card or sheet, also while it writes) and signing out (a full page
load); on Home also closing the answer, a new question and leaving Home. Closing the card or the rail, leaving the
note or switching workspace does not: the page's conversation lives as long as the signed-in app, and the answer is
there when the reader comes back, as it was before streaming.

Not built, and why:

- **The Ask box under a selection keeps its look.** Its answer streams like any other (the same turn shows
  writing in the rail and the card), but the box itself keeps today's "Thinking…" until `done` and has no Stop:
  the mockup does not draw the box, and whether an answer ends as text or as tracked changes is only known at
  `done`. A turn stopped from the rail or the card leaves the box open with "Stopped before Peekaboo finished.
  Nothing was changed.", Try again and Done (Stop is not an outside click for the box).
- **A taller phone sheet while writing** (see the table).

### Built screens

Whole screens, 2x: `built-rail-<1280|390>[-dark]-<reading|writing|done>.png` and
`built-card-<1280|390>[-dark]-<reading|writing|done>.png`. Beside the picked mockup:
`side-by-side-rail-1280.png`, `side-by-side-rail-1280-dark.png`, `side-by-side-rail-390.png`,
`side-by-side-card-1280.png`, `side-by-side-card-1280-dark.png`, `side-by-side-card-390.png`,
`side-by-side-card-390-dark.png`, and the three states, `side-by-side-states.png` and `side-by-side-states-dark.png`.
The built rail runs on the review seed ("On-call rota") and the card on the demo seed ("Remote work"), so
their text differs from the mockup's scenario.
