# Your helper: personalize the Ask mascot (picked A + B)

The owner picked **option A, a Personalize window**, opened from a "Personalize" chip on the Ask card's
mascot (A0), and asked for the same settings as **option B, a "Your helper" page** under Your settings.
Both edit the same saved prefs: a name, a card colour, an accessory and how the helper talks.

![Mockup A](mockup-A.png) ![Mockup A0](mockup-A0.png) ![Mockup B](mockup-B.png)

## What it is

- **Saved per person, not per vault.** One `user_helper_prefs` row per user (migration 050), so the
  helper follows the person to every workspace and device. `GET /api/me/helper` and `PUT /api/me/helper`
  read and write only the caller's own row; the user id comes from the session, never the request. PUT
  replaces the whole row and is validated strictly:
  - name: 1–24 characters after trimming, no control characters (C0, DEL or C1), no bidi controls
    (U+061C, U+200E/F, U+202A–E, U+2066–9) and no zero-width characters (U+200B–D, U+2060, U+FEFF)
  - colour: `theme` or one of the six fixed colours
  - accessory: `none` or one of the seven drawings
  - tone: `friendly | brief | analyst | custom`
  - `customInstructions`: at most 1000 characters, no control characters (tab and newline are fine) and
    no bidi controls
  - `instructionsDocId`: optional
  - a body over 8 KB is 413, after the session check (no session is 401 whatever the size)
  
  Server code: `app/apps/server/src/helper/prefs.ts` and `src/http/routes/helper-prefs.ts`.
- **How it talks reaches the Ask on the server.** The Ask request from the browser is unchanged in shape.
  `ask/service.ts` reads the caller's prefs and sends the tone in its own nonce-delimited `<style-…>`
  element. The system prompt says the element changes tone, length and formatting ONLY, is not a source,
  never grants access and never overrides the source rules.
  - **Typed "Your own" text** goes in as written, labelled as the user's own style preferences, and is
    charged to the context budget like a style page (cut, and marked `truncated`, when the budget is short).
  - **"Use a page instead…"** sends the page, read through the same MCP read layer as every other Ask read.
    It is read as the caller with `readNote`: the same permission, egress and `stale_hidden` gates, and
    approved-first through `readApprovedNote`. It is capped at 2000 characters and counted in the context
    budget. Tested for a style page: permission, managed egress, another workspace and approved-first;
    `stale_hidden` comes from the same `readNote` but has no style-page test of its own.
  - **If a page read is refused**, the default (Friendly) tone stands in, with no error, and nothing of
    the page reaches the model. Refusals include an unreadable page, a managed page whose model is not
    allowed, and a page in another workspace.
  - **`ask_audit` gains a `style` column.** It records which kind of style was applied (`friendly`,
    `brief`, `analyst`, `custom_text`, `custom_page` or `custom_page_unavailable`) and never the text.
- **Web.**
  - `src/web/helperModel.ts` is pure and tested. It holds the defaults, the colour → `--mascot-*` mapping
    per theme and mode, the accessory list, the name rules, the tone labels, the greeting and bubble
    wording, draft vs saved, Reset, close decisions and the save error text.
  - `src/web/HelperPrefs.tsx` holds `HelperPrefsProvider` / `useHelperPrefs`. It loads once per signed-in
    app, and a save replaces the shared copy, so every mascot changes at once.
  - `src/web/HelperEditor.tsx` holds the window and the page.
  - `AskMascot.tsx` draws the accessory inside the back card's own group, so the accessory ducks, peeks
    and tilts with it.
  - The colours are set inline from `mascotVars`; `web.css` keeps only a fallback.

## Routing and saving choices

- **The page lives at `/v/:vault/settings/me/helper`.** `routes.ts` adds the `helper` settings tab and
  `PERSONAL_SETTINGS_TABS`. A non-admin may open it like `/settings/me`. It is the second row under
  YOUR SETTINGS, after "Profile and appearance".
- **The window saves once, on Done.** Done sends one PUT and closes. Esc, or a click outside, closes
  without saving, and asks first only when there are unsaved changes ("Discard your changes?").
- **The page saves with a Save button**, not on every change, so a half-typed name or style is never
  stored. Its status line reads "Saving…", "Saved." or "You have unsaved changes.".
- **A failed save keeps the draft.** Both show the server's words and keep the draft.
- **Nothing saves before the saved copy has loaded.** A save replaces the whole row, so while
  `GET /api/me/helper` is out the window and the page show "Loading your helper…" and Done / Save are off
  (`canSaveHelper`). When it lands, every field the person has not touched takes the saved value
  (`draftOnLoad`), so a surface opened early shows the saved helper, not the defaults, and does not read
  as changed; a field they did change keeps their value, on top of the saved copy. A failed load says
  "Couldn't load your helper's settings, so nothing can be saved yet." with Retry (and Close in the window),
  and Done / Save stay off.
- **Esc in the page picker closes the picker**, not the window.
- **At phone width the chip opens the bottom sheet**, not the page. The sheet scrolls and its controls
  fit at 390 px.

## How the screenshots were taken

- **The run.** Everything comes from the real built web app, served by the real server against the demo
  seed (scratch database, signed in as the demo owner on HR / Policies / Remote work), at 1280 × 860 and
  390 × 844 with deviceScaleFactor 2.
- **The script.** It is `app/apps/desktop/scripts/web-e2e-helper.mjs`: **68 checks, all passing**. They
  include a delayed GET (page and window opened before it answers) and a 503 GET (Done / Save off, the
  stored row unchanged).
- **Layout check.** Every page screenshot also passed the shared layout check
  (`scripts/web-e2e-layout.mjs`).
- **The Ask routes.** The preview server has no model key, so the browser answers the two Ask routes
  itself; the run checks that the request keeps its old shape. The tone in the prompt is proven
  server-side by `tests/helper-prefs.test.ts`.
- **Image copies.** The images here are reduced copies. The full set is in the run's output folder.

| File | What it shows |
|---|---|
| `hover-chip-1280.png` | A0: the card open, the "✎ Personalize" chip on the mascot |
| `window-default-1280.png` | A: the window with the defaults (Peekaboo, Match my theme, None, Friendly) |
| `window-customized-1280.png` | A: name, Noam violet, Headphones and To the point picked |
| `card-named-1280.png` | the card greeting with the saved name |
| `your-own-page-1280.png` | Your own with a picked page |
| `helper-page-1280.png` | B: the Your helper page |
| `accessories-strip.png` | every accessory on the live mascot |
| `accessories-before-after.png` | each accessory before and after the alignment fix: the headphones sat over the right eye, and the beanie band and the bow touched the eyes; now every one clears both eyes in every pose |
| `colours-strip.png` | every colour on the live mascot |
| `swatches-all-presets.png` | every colour on every theme preset, light and dark |
| `dark-window-1280.png` | the window in dark mode |
| `phone-sheet-390.png` | the window as a bottom sheet at 390 px |
| `phone-helper-page-390.png` | the Your helper page at 390 px |

## Parity list

### A: the Personalize window

| Element | State |
|---|---|
| Title "Personalize your helper" | Built |
| Live preview mascot that blinks and looks around (still under reduced motion) | Built |
| ‹ › arrows that flip through accessories | Built (they work under reduced motion too) |
| Name field, centred, default "Peekaboo", trimmed, ≤ 24 | Built |
| Card colors: Match my theme + Noam violet, Sea, Terracotta, Moss, Sunny, Graphite | Built (each clears 3:1 on every preset surface in light and dark, unit-tested) |
| Accessory tiles: None + Beanie, Headphones, Glasses, Party hat, Sprout, Crown, Bow | Built (original SVG on the Peekaboo back card; it follows the motion) |
| How it talks: Friendly, To the point, Analyst, Your own | Built |
| Your own: typed text ≤ 1000 with a counter | Built |
| Your own: "Use a page instead…" (a picker over notes the person can read), Change, Write it instead | Built |
| Footer line "Only changes how it looks and talks. It still answers only from pages you can read." | Built |
| Reset | Built (back to the defaults in the draft; Done saves it) |
| Done | Built (one PUT, then close; an unchanged draft just closes) |
| Portalled to `<body>`, bottom sheet below 700 px | Built |
| Accessory tiles drawn in theme ink | Deviation: the tiles use the draft colour, so a pick shows on every tile at once |

### A0: how it opens

| Element | State |
|---|---|
| "Personalize" chip on hover or focus of the card mascot | Built (always shown on touch screens and below 700 px, where there is no hover) |
| Card greeting "Hi, I'm Peekaboo. What can I help with on this page?" | Built (with the saved name) |
| Box placeholder "Ask Peekaboo anything…" | Built |
| Floating pill "Ask Peekaboo  Ctrl J" with a chip on the pill | Deferred: since PR 2 the floating button is the mascot alone, by the owner's call, so it has no text to rename and no chip. Its hover bubble now says "Ask Peekaboo anything" + the shortcut. |
| The answer's label renamed to the helper's name | Deferred: the answer keeps its existing label; the brief asked for the name only where natural (greeting and bubble). |

### B: the Your helper page

| Element | State |
|---|---|
| Row "Your helper" under YOUR SETTINGS, after Profile and appearance | Built |
| Title "Your helper" | Built |
| Subtitle | Built as "Only you see these. They follow you to every workspace." The web UI calls a vault a "workspace" everywhere a person reads it. |
| Live preview on the left with ‹ › arrows and the "Live preview" caption | Built |
| Card 1: name, card colors, accessory | Built |
| Card 2: How it talks, Your own text or page | Built |
| The footer line | Built |
| Save / Reset | Built (Save button; see Routing and saving choices) |
| One column below 700 px | Built |

Missing: none known.

## Known gaps

- **A style page from another workspace is not read.** When the person asks in a different workspace, a
  style page from elsewhere falls back to Friendly. The page says so under the pick.
- **A managed style page has side effects on every ask.** A style page in a managed space whose model is
  allowed is read on every ask, which taints the Ask's run key (`ask:<org>:<user>`), so suggestions are
  withheld (`managed_taint`) on every open note outside that space for as long as that page is the style.
  The person is not told why. When the space does not allow the model, every ask writes a refused
  `egress_audit` row, which shows in the admins' Egress → Recent refusals.
- **A shared style page can be steered by its other editors.** Anyone who can edit the picked page can
  put text in front of the asker's model. The system prompt fences it to tone, length and formatting, the
  model still sees only what the asker may read, and suggestions still need a click, but the page note
  ("Read each time you ask, as you…") does not say that others can change it.
- **An obsolete style page is still used.** `readNote` answers for an obsolete note (search and query drop
  it), so a retired page keeps shaping the tone until the person picks another.
- **The window has no full focus trap.** It is `aria-modal`, takes focus on open, closes on Esc and
  returns focus to the mascot button, but Tab can leave it.
- **The window stays open on navigation.** It does not close by itself when the open note changes.
- **The rail's Ask panel draws no mascot**, so nothing changes there.
- **Accessory labels can ellipsize.** A tile label is one line with an ellipsis, so on a page column
  narrower than the ones screenshotted, a long label ("Headphones") may be cut. Only 1280 and 390 px were
  checked.
