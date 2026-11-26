# Ask option B1: the floating "Ask about this page" pill and card

The owner picked **Option B1: a floating Ask button on every page, like Notion**. The mascot alone floats
at the bottom right of every note, like Notion's floating head: no circle and no pill (it was a labelled
"Ask about this page" pill, then a round mascot button, until the owner asked during PR 2 for just the
mascot; see rows 2–4). Hovering it, or focusing it from the keyboard, shows a speech bubble beside it:
"Ask me anything" and the shortcut. Ctrl J (⌘J on a Mac) or a click opens a pop-up card above
it with the mascot, the page actions and an "Ask anything…" box. "Open in panel ↗" moves the chat to the
rail's Ask panel and keeps going there. Highlight-to-Ask (B2) is PR 2 and is not built here.

The card uses the same server Ask as the rail: `GET /api/orgs/:orgId/ask/status`, and
`POST /api/orgs/:orgId/ask` with the open `docId`. That means the same gates and the same approved-first
answers. The card and the rail share one conversation per (vault, page). Every decision the card makes
(prompts, labels, "N edits", visibility, shortcut, mascot mood) is in the pure
`app/apps/desktop/src/web/pageAskModel.ts`. The component is `src/web/PageAsk.tsx`, the shared pieces
are `src/web/AskShared.tsx`, and the mascot is `src/web/AskMascot.tsx` plus `src/web/mascotMotion.ts`.

"What changed since I last read it" is backed by new server read tracking:

- migration 045 adds `note_reads` and `note_read_texts`
- the route is `POST /api/notes/:id/reads`
- the Ask takes `since: "last_read"`

## How the screenshots were taken

The screenshots come from the real built web app (`pnpm --filter desktop build:web`, served by the real
server) against the demo seed (`scripts/demo/seed-demo-org.ts --reset`). They were taken signed in as the
demo owner on HR / Policies / Remote work, at 1280 × 860 and 390 × 844, with deviceScaleFactor 2. The script
is `app/apps/desktop/scripts/web-e2e-page-ask.mjs`. It makes **66 checks, all passing**. Every screenshot also
passed the shared layout check (`scripts/web-e2e-layout.mjs`).

- **Ask answers.** The preview server has no `ASK_ANTHROPIC_API_KEY`, so for the answered screens the
  browser answered the two Ask routes itself, citing real demo notes. The suggestions were planned
  against the note's real live revision, and the Apply is real.
- **Not set up.** These screens are the real server's own answer.
- **"3 edits".** This count is the real `POST /api/notes/:id/reads` route.
  1. The first visit records a read.
  2. The run then rewrites that read as two hours old, with an older text, and adds two saved versions.
  3. The next visit then counts 3.

## Built screenshots

The full set (more states, dark answered, phone answered and side-by-sides with the mockup) is produced by the
script; this folder keeps a compressed subset. Mockups: [mockup-B1.png](mockup-B1.png),
[mockup-phone.png](mockup-phone.png).

| State | 1280 px | 390 px |
|---|---|---|
| Pill idle | [pill-idle-1280.png](pill-idle-1280.png) (re-shot in PR 2: the floating mascot) | [phone-pill-390.png](phone-pill-390.png) (the floating mascot) |
| Hover: the speech bubble | [pill-hover-1280.png](pill-hover-1280.png) | |
| Card open, page actions with "3 edits" | [card-actions-1280.png](card-actions-1280.png) | [phone-sheet-390.png](phone-sheet-390.png) (bottom sheet) |
| Answered with links and citation chips (Find related pages) | [card-answered-1280.png](card-answered-1280.png) | |
| Checklist suggestions, before Apply | [card-checklist-1280.png](card-checklist-1280.png) | |
| Open in panel: the same conversation in the rail, pill hidden | [open-in-panel-1280.png](open-in-panel-1280.png) | |
| Not set up (the real server) | [not-set-up-1280.png](not-set-up-1280.png) | [not-set-up-390.png](not-set-up-390.png) |
| Dark mode | [dark-card-actions-1280.png](dark-card-actions-1280.png) | |
| The mascot across every theme preset, light and dark | [mascot-presets.png](mascot-presets.png) | |

## Parity list

Every element of `mockup-B1.png` (and of the sheet in `mockup-phone.png`), and whether it is built.

### Desktop (`mockup-B1.png`)

| # | Mockup element | Status |
|---|---|---|
| 1 | A pill at the bottom right of the note | Built. It shows only on a note, never on Home, settings or the inbox. It moves left of the rail panel when another rail tool is open |
| 2 | Sparkle icon in the pill | **Changed, per the brief and the owner.** The sparkle is replaced by the mascot, design 2 "Peekaboo" (see Mascot below). Since PR 2 the button is the mascot alone, floating with no circle, background or border (a soft shadow follows its shape): 56 px in a 60 px hit area, 48 px in 52 below 700 px, at least 16 px from the edges, with bottom room in the note so the last line scrolls clear of it |
| 3 | "Ask about this page" label | **Changed, per the owner (PR 2).** No visible text at rest: it is the button's `aria-label`. On hover or keyboard focus a speech bubble beside the mascot says "Ask me anything" (`PAGE_ASK_BUBBLE_TEXT`); it is gone while the card is open and appears without animation under reduced motion |
| 4 | `Ctrl J` key hint | **Changed, per the owner (PR 2).** In the bubble: ⌘J on Apple platforms, Ctrl J elsewhere (`pageAskShortcutHint`); `aria-keyshortcuts` names both chords. No `title`, so no native tooltip sits on top of the bubble |
| 5 | Ctrl J opens it from anywhere | Built. Ctrl/⌘ J toggles the card from anywhere on a note page, the editor and the card's own box included, because CodeMirror binds nothing to it. A dialog that owns the keyboard (Search, Share, Verification…) keeps it. With the rail's Ask open, it focuses the panel's box instead |
| 6 | Pop-up card above the pill, without opening the side panel | Built: a 350 px card, `role="dialog"` |
| 7 | Card header "✦ Ask about this page" | **Changed, per the brief.** The header shows the mascot (36 px) and the greeting "What can I help with on this page?" under it. "Ask about this page" is the dialog's accessible name |
| 8 | "Open in panel ↗" | Built. It opens the rail's Ask drawer with the same conversation: the turns, the Applied state and the history all carry over. A follow-up asked in the panel shows in the card again |
| 9 | Summarize this page | Built |
| 10 | What changed since I last read it, with "3 edits" | Built: a real per-person last-read on the server. The count is hidden when it is 0 or unknown. The answer is the server diffing the reader's previous visit against the text it already read (see Deviations) |
| 11 | Find related pages | Built. The prompt asks for `[[wikilinks]]`, and the answer's other pages are chips |
| 12 | Turn it into a checklist | Built. It comes back as numbered suggested changes with Apply / Reject, applied as one undoable editor transaction |
| 13 | Check it against approved pages | Built. Approved-first answers on the server; the prompt asks it to quote both sides and cite the approved page |
| 14 | Row icons (lines, history, related, checklist, shield) | Built |
| 15 | Hover highlight on a row | Built (`--bg-hover`) |
| 16 | "Ask anything…" box with a round send button | Built. Enter sends and Shift+Enter makes a new line. The button is disabled while the box is empty, while an answer is coming or when Ask is blocked |
| 17 | Yellow sticky note ("A second way into Ask…") | Not a product element (it is the mockup's annotation) |
| 18 | Top bar, sidebar and rail | Already built. They are unchanged by this PR. The share label reads "Everyone in the vault" from the server's summary where the mockup says "HR + 2 people" |

### Phone (`mockup-phone.png`, left screen)

| # | Mockup element | Status |
|---|---|---|
| 19 | A bottom sheet with a grip | Built: full width and up to 82 vh, over a dimmed backdrop. A tap outside or Esc closes it |
| 20 | Sheet title "✦ Ask about this page" | **Changed, as on desktop:** mascot header plus greeting |
| 21 | The five actions with "3 edits" | Built: 44 px rows |
| 22 | Box "Ask about this page…" | Built, with the placeholder "Ask anything…" so it matches the desktop card |
| 23 | Opened by "✦ in the top bar" | **Changed, per the brief.** It is opened by the floating mascot at the bottom right, at every width. There is no top-bar sparkle |
| 24 | Right screen: select text, then Ask beside Copy / Comment | **Deferred:** highlight-to-Ask is PR 2 |

### Beyond the mockup

- **Answers in the card.** The card draws the same answer as the rail, through the shared `AskTurnView`:
  - `[[wikilinks]]` open notes and `**bold**` is drawn bold
  - "Also looked at" chips list the other pages it read
  - suggested changes are a numbered word diff with Apply / Reject, plus the stale and refused messages
- **Start over.** Once a conversation exists, the card shows it instead of the actions. "Start over"
  clears that page's conversation (in the rail too) and brings the actions back.
- **Not set up / model not allowed / status failed.** The card shows the rail's own messages under the
  greeting, with no actions and a disabled box.
- **Dark mode.** The pill, card, sheet and mascot all follow the theme.
- **Mascot moods.** `think` while answering, with typing dots on the front card while the peeker darts and
  looks up. `happy` for 1.6 s when an answer lands, with both cards smiling. Then `idle`.

## Mascot

The default is design 2 **"Peekaboo"**, the owner's pick. The behaviour is ported from
the Peekaboo mascot prototype into the pure, clock-injected `mascotMotion.ts`:

- glances every 1.2–3.6 s
- blinks every 2.6–5.6 s, with a 25% double blink
- ducks and pops back up, or taps its hands, every 7–14 s
- follows a pointer within about 320 px, through ONE shared listener (rAF-batched) for every mascot on the page
- the front card wakes with the design-1 face every 15–30 s, on pill hover, or when the card opens; it trades a look, blinks, goes drowsy and dozes off

Timers are cleared on unmount, and nothing runs while the tab is hidden. With `prefers-reduced-motion`,
nothing is scheduled at all and the mascot holds still (checked in the browser and in the unit tests).
Designs 1 and 3 stay as still drawings, so the pick is the one-line `ASK_MASCOT_DESIGN`.

**Colours follow the theme preset**, in light and dark ([mascot-presets.png](mascot-presets.png)). They are
custom properties set ON the mascot, so a later "personalize" setting only has to override them:

- `--mascot-front` is `--accent`, which is ink on Paper & Ink and on the grey palettes (see Deviations)
- `--mascot-back` is a softer 45% mix of the front toward the surface, or the logo's pencil on Paper & Ink
- `--mascot-gap` is the surface behind it
- `--mascot-eye` and `--mascot-pupil` are the eye whites and the pupils

The run measures the contrast on all 16 preset/mode pairs:

| Pair | Lowest contrast |
|---|---|
| Pupils on the eye whites | 4.9:1 (Noam light) |
| Face and dots on the front card | 4.9:1 |
| Back card on the surface | 1.9:1 or more |

## Deviations from the brief

1. **Mascot.** The brief said design 3 ("Little bot"). The owner later picked
   design 2 "Peekaboo", alive, with colours from the theme preset. That is what is built. Design 3 is still
   there as a still drawing.
2. **Grey palettes.** On Graphite (the app's default palette), Minimal and Black, the accent is a utility blue
   or grey kept for send, focus and links. There the front card is the palette's ink (`--text-primary`), so
   the default matches the logo, unless the person chose an accent. Note that on the web shell, Graphite's
   accent is pinned by `web.css`, so a chosen accent does not reach it there today. That is existing behaviour.
3. **"Discard" in the brief.** The card keeps the rail's "Reject", because it is the same shared component.
4. **Ctrl J in fields.** It is taken in the editor and in the card's own box, because neither gives the chord a
   meaning. It is left to dialogs that own the keyboard. With the rail's Ask open, it focuses the rail's box
   rather than opening a second Ask.
5. **What "N edits" counts.** It counts edit sittings since the reader's previous visit: the saved versions
   (idle-captured, 10 minutes after editing stops) whose text differs from what they last saw, plus one for
   edits not saved as a version yet. The reader's own edits count too.
6. **How a visit is measured.** A visit is a run of views less than 30 minutes apart. "Since I last read it"
   means since the end of the previous visit, for the whole visit, so the count does not drop to 0 the
   moment the page loads. With no recorded read, the Ask falls back to the newest saved version that
   differs (`baseline: "previous_version"`). With neither, it says so.
7. **Reads are recorded for every note a person opens on the web**, whether Ask is set up or not, so the
   count is there once Ask is turned on. A copy of the text each read saw is kept server-side, once per
   (note, sha256), and dropped when no read points at it. It never leaves the server except into an Ask
   that has already passed `readNote` for that reader. A note served as its approved snapshot gets
   `withheld`, never a diff.

## Tests

- **Desktop unit tests.** `pnpm -C app/apps/desktop test`: 327 files, 3727 tests, all passing. The new suites
  are `pageAskModel.test.ts`, `askThreads.test.ts`, `mascotMotion.test.ts` and `noteReads.test.ts`.
- **Server.** `pnpm exec vitest run tests/ask.test.ts tests/reads-diff.test.ts` in `app/apps/server`:
  44 tests, all passing. The new describe is "what changed since I last read it".
- **Typecheck.** `pnpm -C app/apps/desktop exec tsc --noEmit` and the server's `tsc --noEmit` are both clean.
- **Browser, this PR.** `node scripts/web-e2e-page-ask.mjs`: 66 checks, all passing.
- **Browser, rail Ask** (refactored onto the shared pieces). `node scripts/web-e2e-ask.mjs`: 23 checks, all passing.

## Known gaps

- The browser run's answers are scripted (there is no model key). The server's change context, meaning the
  `<changes>` element, the fallback and the refusals, is proven by `tests/ask.test.ts` only.
- Read tracking is web-only. The desktop app does not record views.
- The conversation lives in memory for the signed-in tab, as the rail's did. A reload starts over.
- Texts over 256k characters are recorded as an unknown read, so they get no count.
- Saved read texts are cleaned up only when someone next reads that note. A deleted user's or a soft-deleted
  note's texts stay in `note_read_texts` until then (no route returns them). A periodic sweep would close it.
- For an open note whose live text differs from its approval, the change diff is of the live text. That text
  already goes to the model as the editing draft, so no gate is crossed.
- Reduced motion is read when the mascot mounts, and holding Ctrl/⌘ J repeats the toggle.
