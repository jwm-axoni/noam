# Serenity & Trustworthy Source

The owner picked the **Serenity & Trustworthy Source** refresh, and picked it as the **new default palette**
(option B: default from the first PR, not opt-in). It pairs a light mode, **Morning Paper**, with a dark mode,
**Obsidian Studio**. Graphite and every other palette stay in Appearance and work as before.

## The look

- **Frosted chrome, opaque paper.** The peripheral chrome (sidebar, top bar, right rail and drawer, menus, the
  search palette, popovers and dialogs) is translucent "glass": `--glass-tint` at `--glass-alpha` with a
  `blur(--glass-blur) saturate(--glass-saturate)` backdrop and a light specular rim (`--glass-border`). How
  much glass is each person's own choice (see Glass setting below); the default is exactly this. The writing
  canvas, the editor, cards, tables and diff surfaces stay **100% opaque**, so long reading stays calm and crisp.
- **Morning Paper** (light): a warm alabaster app background (`#f5f2ec`) around an opaque paper sheet
  (`#fcfbf8`), obsidian ink (`#19171c`), whisper hairlines.
- **Obsidian Studio** (dark): an obsidian shell (`#141317`) around a soft charcoal sheet (`#1c1b20`), warm
  off-white ink (`#f3f0ea`).
- **Verified is sapphire, always.** `--verified-ink` is `#1f63d6` light / `#7fa9f2` dark, never green.
- **Noam Violet is for Ask and links.** `#6542a2` light / `#a78bfa` dark marks Ask, Peekaboo, wikilinks and
  quiet highlights; it never floods the chrome. The active sidebar row is an elevated ink pill
  (`--bg-active` + `--shadow-pill`), not a violet fill.
- Unchanged: the 8-colour colourblind-safe presence palette, focus rings, every shortcut,
  and the editor's `--editor-pad-x` on `.cm-line`.

## Mockups

Light, Workspace Home (*Morning Paper*):

![Morning Paper: Workspace Home](./noam-app-home-morning-paper.png)

Dark, a verified page with the Ask rail (*Obsidian Studio*):

![Obsidian Studio: verified page and Ask rail](./noam-app-verified-obsidian.png)

## Rollout (three small PRs)

1. **Palette and glass chrome** (this folder's first PR). The `serenity` preset with every token for both
   modes (`app/apps/desktop/src/styles/theme-presets.css`), registered and made the default
   (`src/lib/theme.ts`, the pre-paint script in `index.html`), and `src/styles/serenity-chrome.css`, the glass
   layer scoped to `[data-theme-preset="serenity"]`, plus the Glass setting under Your settings › Appearance
   (below). No other layout or behaviour changes.
2. **Workspace Home**: the welcome card with the Ask bar, elevated Featured cards with a Verified pill, the
   News list and the Find your way tiles.
3. **Verified page, Ask rail and Inbox**: the Verified byline, property pills, the frosted drawer and rail,
   and the Inbox list and cards (the owner's picks are under "Picked for later PRs": no banner).

## Parity list for PR 1

Built:

- `serenity` in Appearance (first in the list, selected for anyone who never picked a palette); Graphite and
  the others still selectable; an independent accent and Plain headings still win over it.
- Every token of the handoff for both modes, and all 46 world tokens, with document text, links, headings
  and accent labels at AA (4.5:1) or better.
- Glass on the top bar, rail, drawer, menus, the search palette, the share and verification windows, and the
  classic menus and modals; the sidebar gets the glass tint and rim. The note canvas stays opaque.
- Opaque fallbacks: outside `@supports (backdrop-filter)`, under `prefers-reduced-transparency: reduce`, and
  below 700 px for the full-screen sidebar sheet and drawer.

Not in PR 1 (PRs 2 and 3): the Home welcome card, Ask bar and Featured card styling, the Verified lock banner
and revision hash, property pills, the Inbox restyle.

How the glass is built: the top bar, rail and drawer carry their blur on a `::before` layer, not on the
element, because a `backdrop-filter` on the element would make it the containing block for `position:
fixed` children and the backdrop root for a menu opened from it. In-flow sidebars have nothing behind them
to blur, and the classic tree opens a fixed context menu inside `.sidebar`, so they get the tint and rim
without a filter.

## Proof for PR 1 (built, demo workspace)

Side by side with the picked mockups, whole screen, 1280 px:

![Morning Paper: mockup beside the built Home](./sxs-home-1280-light.png)

![Obsidian Studio: mockup beside the built verified page](./sxs-verified-1280-dark.png)

What matches: the warm paper canvas and app background, the hairlines, the ink pill for the active row,
the frosted top bar and rail, the blue Verified shield. What differs, by plan (PRs 2 and 3): the Home
welcome card with the Ask bar, the Featured "Verified" pills, the Find your way tiles, the Verified lock
banner with its revision, the property pills, the rail's Ask card and the Relationships card. On the
verified page the mockup's byline also has "Verified Nov 18, 2026", "Next check May 18, 2027" and
"Managed Space: HR", and the page ends in a provenance footer (file path, "Plain Markdown · Yjs synced · 248
words"); the built page shows only "By <owner> · Verified" and no footer. All four are left to PR 3 and
will be decided by its option mockups.

390 px, Home (light) and the verified page (dark):

![Home at 390, light](./built-home-390-light.png) ![Verified page at 390, dark](./built-verified-390-dark.png)

The Comments bottom sheet at 390 keeps its grab handle and the shadow that dims the page (same as
Graphite):

![Comments sheet at 390, light](./built-comments-sheet-390-light.png) ![Comments sheet at 390, dark](./built-comments-sheet-390-dark.png)

## Glass setting (picked option 2, slider)

The owner picked option 2 of three: a slider from Solid to Clear under Your settings › Appearance, between
Colour theme and Page width. Paper tone is not part of it; it follows the colour theme.

![Glass options, light (option 2 picked)](./glass-options-light.png)

![Glass options, dark (option 2 picked)](./glass-options-dark.png)

How it works: one device-local level from 0 to 100 (`localStorage["noam.glass"]`, `app/apps/desktop/src/lib/glass.ts`),
interpolated between four stops. The pre-paint script in `index.html` writes it as three custom properties on
`<html>` (`--glass-filter`, `--glass-alpha-fixed`, `--glass-alpha-share`), so there is no flash, and
`serenity-chrome.css` reads them. With nothing stored, nothing is written and the chrome is exactly what PR 1
shipped.

| Stop | Level | Blur | Saturation | Opacity |
|---|---|---|---|---|
| Solid | 0 | none (no backdrop filter) | none | 100% |
| Subtle | 30 | 8px | 140% | 93% |
| Medium, the default | 65 | 24px | 185% | the palette's own: 72% light, 76% dark |
| Clear | 100 | 40px | 210% | 56% light, 70% dark |

Readability sets three limits. Clear stops at 56% in light and 70% in dark (`--glass-alpha-floor`), because a page's cover scrolls behind the top bar and menus: over a black cover in light, or a bright one in dark, text fell under 4.5:1 below those. Every word and icon on the frosted top bar is the primary text colour for the same reason. Windows people read (Share, Verification, dialogs) are never less than 97% solid at any level (at 90% two small grey lines in Share still measured under 4.5:1); menus keep the whole range. The owner's call (2026-12-02): the slider keeps its whole range and each person sets it as they like, so at Clear over an extreme cover a coloured on-state icon (the yellow star, a pressed thumb) may be faint, and the top bar is dim while a window dims the page. The star's yellow and the input placeholder grey are faint with glass off too and are a follow-up, not part of this PR. And the light `--text-tertiary` is `#6a6470`, darker than the handoff's `#827b88`, which measured 3.8:1 on the paper for small labels. Between 700 and 960 px the preview sits under the slider, as on a phone, because the card beside the settings list is too narrow for both.

The opacity is a blend: a fixed part from the stops plus a share of the palette's `--glass-alpha`, all of it at
Medium. That keeps the default each mode's own value instead of one number for both. Reduce transparency
(`prefers-reduced-transparency: reduce`) still makes every glass surface solid, whatever the level.

Parity with the mockup:

| Element | State |
|---|---|
| "Glass" label with "Reset to default" (icon + text) on the right | Built. Reset is off at the default and while glass is off. |
| One line of help | Built, without "the desktop": in a browser nothing of the desktop shows through. It reads "Drag to choose how much shows through the sidebar, top bar and menus. Pages and cards always stay solid." |
| Readout: the level's name large, its hint beside it ("Soft frost · the default") | Built. Between stops it names the nearest one; Solid only at 0. |
| Native slider, accent fill, white thumb, thin tick at Subtle, ◆ at the default | Built. Arrow keys, Page Up/Down, Home and End work; `aria-valuetext` names the level ("Medium, the default", "Medium, 66 of 100"). In dark the thumb is the near-white ink token. |
| Labels under the track: Solid, Subtle, Medium (accent), Clear | Built, placed on the thumb's travel. |
| Footnote "The ◆ on the track marks the default. Paper colour comes from your Colour theme above." | Built. |
| Live preview: a small window over a wallpaper, its sidebar and top bar frosted at the slider's level, "Preview · Medium (default)" | Built. The wallpaper, sky and hills are tokens in `theme-presets.css`; the sun and mountains are drawn with gradients and a clip path, not the mockup's SVG, so the shapes differ slightly. |
| Reduce transparency: amber note with an eye icon, slider and Reset greyed at Solid, "Solid · Reduce transparency is on", "Preview · Solid" | Built. The note names "System Settings › Accessibility › Display" on Apple systems only; elsewhere it ends at "when you turn it off". |
| 390 px: slider, then the preview under it | Built (option 1's phone board was the stacking reference). |
| Under another colour theme | Not drawn in the mockup. The row stays, off at Solid like Reduce transparency, with one plain line: "Glass comes with the Serenity colour theme. Choose Serenity above to use it." Hiding it would make the page jump as people try palettes. |
| The rest of the mockup's Appearance card (mode cards, round palette pills, "+3", Page width without previews) | Not built: those are today's controls, out of this change. |
| The classic desktop Settings dialog | Not built. It has its own Appearance rows and no picked design for a slider there; the level is shared on a device, so a choice made here also applies on the classic screens. Follow-up. |

Proof (demo workspace, headless Chromium, `app/apps/desktop/scripts/web-e2e-glass.mjs`: 43 checks, the layout check
clean on every screenshot):

Side by side with the mockup, Medium and Reduce transparency:

![Mockup beside the built Glass row](./proof/sxs-glass-card-1280-light.png)

![Mockup beside the built Reduce transparency state](./proof/sxs-glass-reduced-transparency-1280-light.png)

A note's ⋯ menu over the cover and the text at the three levels (Solid has no backdrop filter at all):

![Note menu at Solid, Medium and Clear, light](./proof/glass-note-menu-levels-1280-light.png)

![Note menu at Solid, Medium and Clear, dark](./proof/glass-note-menu-levels-1280-dark.png)

Your settings at 1280, the Appearance card scrolled under the frosted top bar:

| | Solid | Medium | Clear |
|---|---|---|---|
| Light | ![](./proof/glass-solid-settings-1280-light.png) | ![](./proof/glass-medium-settings-1280-light.png) | ![](./proof/glass-clear-settings-1280-light.png) |
| Dark | ![](./proof/glass-solid-settings-1280-dark.png) | ![](./proof/glass-medium-settings-1280-dark.png) | ![](./proof/glass-clear-settings-1280-dark.png) |

At 390:

| | Solid | Medium | Clear |
|---|---|---|---|
| Light | ![](./proof/glass-solid-settings-390-light.png) | ![](./proof/glass-medium-settings-390-light.png) | ![](./proof/glass-clear-settings-390-light.png) |
| Dark | ![](./proof/glass-solid-settings-390-dark.png) | ![](./proof/glass-medium-settings-390-dark.png) | ![](./proof/glass-clear-settings-390-dark.png) |

Reduce transparency (emulated), another colour theme, and a whole note page at Clear:

![Reduce transparency on](./proof/glass-reduced-transparency-settings-1280-light.png)

![Graphite: the row is off](./proof/glass-other-theme-settings-1280-light.png)

![A note at Clear with its menu open](./proof/glass-clear-note-1280-light.png)

## Sidebar and font (owner's picks, 2026-12-02)

Shown as rendered options on the real Home screen before any code, and picked: "match the mockup".

| In the mockup | Built |
|---|---|
| An Inter-style typeface | Built. Serenity sets `--font-body` and `--font-display` to Inter (`@fontsource-variable/inter`, served from the app's own files, never from another site), so the whole app and the text inside notes use it under Serenity. Every other colour theme keeps Radio Canada Big. |
| No line above a sidebar group, space instead | Built for Serenity above 700 px (`serenity-chrome.css`). This replaces the "divider bands" pick for this theme only. |
| Smaller rows set further in, small icons | Built: 12.5 px text, 27 px rows, 14 px icons. The mockup's text is nearer 11.5 px; 12.5 px was kept for reading comfort. Rows are unchanged at phone width and on the collapsed 56 px bar. |
| Group headings with no fold arrow | Built: the arrow shows only while a group is folded, hovered or focused, after the word, so the heading lines up with the icons. The settings list's headings line up the same way. |
| Icons in one grey | Built as a choice: Your settings › Appearance › Sidebar icons, Plain (default) or Colour, kept on the device (`web/sidebarIcons.ts`). Plain draws a type's icon in its row's own text colour, like Home and Inbox, so it is as readable as the row under every colour theme; the collapsed bar's menu follows too. Colour gives each type's icon the colour its type carries. Lists, cards and page headings always keep the colour. |
| Only Types, Filters and Folders under the top rows | Not built in this PR. Automations, Agents and Sources leaving the web sidebar is its own PR, since it changes what the sidebar does under every theme. Starred stays, hidden when empty. |
| A floating, rounded sidebar panel and a card around the workspace name | Not built. |

Inter is wider than Radio Canada Big, so the Share button in a note's top bar now gives way (its words shorten) before the buttons after it are pushed under the rail. With the page list open the bar fits down to about 1200 px wide; narrower than that it still overflows, as it did before this PR (follow-up).

Known gap: an agent's row in the Agents group keeps its own colour under Plain (it is set inline); that group is leaving the sidebar.

## Home (PR 2)

The owner picked **option A "Morning Briefing"** for the desktop (701 px and up) and **option B "Reading Room"**
below 700 px (both under "Picked for later PRs" below). The layout is Home's under every colour theme; only the
welcome card's wash and the cards' elevation belong to Serenity (`--home-wash`, `--home-card-bg` and
`--home-answer-bg` in `theme-presets.css`, the shadows under `[data-theme-preset="serenity"]` in `web.css`). Every
other palette draws the same layout on its own surface colour.

The picked mockups, cropped from the option boards:

| Option A, 1280 (desktop) | Option B, 390 (phone) |
|---|---|
| ![Option A crop](./proof/home-mockup-a-1280-light.png) | ![Option B crop](./proof/home-mockup-b-390-light.png) |

### Decisions on gaps (the coordinator's calls, recorded here)

- **The line under the greeting** is the admin's banner message when there is one, else the default welcome
  line. The banner's **title is no longer drawn on Home**; it stays in the Edit home panel and the API.
- **"Shown to everyone · edited by …"** stays as a quiet footnote at the card's foot (it steps aside while an
  answer is open). **"Set up Home"** for an admin on a Home nobody set up is the top bar's button, in Edit
  home's place.
- **Featured cards** drop the "Featured" chip on the cover and the owner avatar (neither is in option A). The
  heading reads "Featured" with "See all ›". The /featured page draws the same cards.
- **The top bar** reads "Home · Company space"; in a team's space or My notes, that space's name.
- **On the phone** the admin's own message still shows under the date line; the default welcome does not
  (option B has no line there).
- **The News megaphones on Home** are neutral grey, as drawn; the All news page keeps its tinted ones.

### Parity list

Option A (desktop):

| Element of the mockup | State |
|---|---|
| Top bar "Home · Company space" | Built. The words after "Home" are the primary colour on the frosted bar, as every word there is (readable at Clear). |
| "Edit home" on the top bar's right | Built, owners/admins only, as before. `HomePage` portals it into a slot the top bar gives it, so the panel, its 409 handling and focus return are unchanged. |
| Large rounded welcome card with a soft radial wash | Built: 20 px radius, a violet wash top right and a warm one bottom left at under 9%, tokens only. |
| "Good morning, Elena." | Built, by the reader's local clock: morning 5 to 11, afternoon 12 to 17, evening otherwise. With no usable name it reads "Good morning." |
| The one line under it ("Your team's verified handbook, …") | Built differently: the admin's banner message, else the default welcome (see Decisions). |
| "34 of 35 policies verified" pill | **Not built.** It needs a new server count over the pages each reader can read; no server changes in this PR. |
| Pill Ask bar: sparkle, the question, filled "Ask →" | Built. Same routes, the not-set-up notice, suggestions only on an empty usable box, follow-ups with history, Escape closes. The suggested questions stay under the bar (not in the mockup, kept as existing behaviour). A close × shows while an answer is open. |
| Answer card: "✦ Peekaboo from 1 approved page" | Built as "<helper name> · from N approved pages", or "from N pages, M approved" for a mix. The name is the reader's own helper name (Your helper). |
| Answer text with a "1" after it | Built **without the number**, per the owner's standing pick. `[[wikilinks]]` still open notes. |
| Source row: number badge, title, "HR › Policies · rev a4f9c2", "Approved text used" pill | Built differently: no number badge and **no revision id** (owner's picks). The title is in the link colour, its folders "HR · Policies" under it, and the pill is Approved, Not approved or Approved text used. The whole row opens the page. |
| "Ask a follow-up…" | Built, as the card's last line under a hairline. |
| "Open source ›" | **Not built**: each source row already opens its page, so a second "open" link would repeat it. |
| "FEATURED · VERIFIED SOURCES" heading, "See all ›" | Built differently: the heading is "Featured" (the brief's call). Not every featured page is verified. |
| Three elevated Featured cards: cover, title, excerpt, team bottom left, "✓ Verified" pill bottom right | Built. The pill is the app's blue verified shield, shown only when the server says `verified`. On a card narrower than 150 px the word hides and the shield stays. The excerpt is two lines. |
| News card: megaphone tile, title, one line of body, "team · date", chevron, hairlines | Built. A chevron and a whole-row link only on a post that opens something. "All news ›" in the heading. |
| Find your way: grouped tiles, two per row, about 320 px | Built. Restricted links are not drawn and only https links are followed, as before. |
| Find your way drops under the left column on narrower screens | Built at a Home width under 900 px. That is a container query, so the page list beside Home counts too. At 1024 px with the sidebar, Home is about 780 px wide and stacks. |
| The sidebar | Unchanged (PR 1). |
| (Not in the mockup) the Recent changes line | Kept under News, as before. |

With the page list open beside Home, a Home narrower than 520 px tightens its gutters and the Ask button is its arrow alone, and under 900 px wide Edit home is its pencil. Between 701 and about 800 px wide with the list open, Home is a sliver about 125 px wide, as it was before this PR: nothing leaves the screen, but it is not usable there (follow-up, with the note top bar's narrow-width overflow).

Option B (below 700 px):

| Element of the mockup | State |
|---|---|
| Top bar: menu, "Home", round pencil | Built. The pencil is Edit home, whose name stays for screen readers. |
| "Good morning, Elena" without a card | Built (with the full stop, same as desktop). |
| "Northstar Studio · Monday, December 1" | Built: "<workspace> · <weekday, month day>". |
| "34 of 35 verified" | **Not built** (same reason as the desktop pill). |
| Ask as one line with a small arrow button | Built. The arrow is 40 px in a 52 px bar, and the box's text is 16 px. |
| The answer as plain text with a left accent rule, then the source | Built. Sources by name as above, with no number and no revision id; a source's approval pill sits under its name and place, as drawn. |
| A hairline under the Featured, News and Find your way headings | Built. |
| Featured as a list: thumbnail, title, excerpt, "HR · Priya Nair", Verified pill | Built. The excerpt is clamped to two lines. |
| News by date: "Nov 29", title, body, team | Built. There's no megaphone and no chevron here; the whole row is still the link when the post opens something. |
| Find your way as link lists with small icons in two columns | Built. Groups flow into two columns, rows are 44 px. |
| The Ask button, off | Built differently: an outlined arrow in the secondary text colour instead of a faded one, so it still reads. On, the phone's arrow is a quiet grey fill under every colour theme (the desktop button is ink on paper, and the accent under Serenity). |
| Touch targets | Rows (Featured, News, links, sources) are at least 44 px tall, checked in the browser run. Inputs are 16 px. |

### Contrast

Text is checked at 4.5:1 against its own composited background in the browser (`web-e2e-home-serenity.mjs`).
That covers the whole of Home in Serenity light and dark at 1280 and 390, the open answer included. The wash is
measured by its base colour. Its tints stay under 9%, and at the strongest point the line under the greeting is
still about 7.7:1 in light and 7.8:1 in dark. Quiet words on the welcome card and inside the answer use the
secondary colour, never the tertiary, so they hold on the wash and the answer's fill under every theme. In
Serenity dark the cards stay on the surface colour, not `--bg-elevated`, because the tertiary grey is 4.3:1 on
`#242229` and 4.7:1 on `#1c1b20`. The glass levels change only the chrome; the top bar's words are the primary
colour at Clear (checked).

Known gap, not Home's: Graphite on the web sets `--text-tertiary` to `#a3a19c`, which is 2.6:1 on its white.
That hits every tertiary label in the app (section headings, card meta, the Recent changes line). The run reports
those runs as a note and passes every other text run. Fixing it is a Graphite palette change, a follow-up.

### Proof (built, demo workspace, headless Chromium at 2x)

`app/apps/desktop/scripts/web-e2e-home-serenity.mjs` (56 checks). It covers the greeting, the top bar, two
columns at 1280 and one at 768, the Verified pill exactly where the server says verified, the News chevrons, the
phone's date line, Featured list, dated News and two-column links, the answer's sources by name with no badge or
revision id, nothing past the right edge at 390, 701, 768, 1024 and 1280, and contrast. `web-e2e-home.mjs` and
`web-e2e-home-ask.mjs` cover behaviour on the review seed.

Side by side with the picked mockups, whole screen:

![Option A beside the built Home at 1280, light](./proof/sxs-home-pr2-1280-light.png)

![Option B beside the built Home at 390, light](./proof/sxs-home-pr2-390-light.png)

| | Light | Dark |
|---|---|---|
| 1280 | ![](./proof/home-1280-light.png) | ![](./proof/home-1280-dark.png) |
| 390 | ![](./proof/home-390-light.png) | ![](./proof/home-390-dark.png) |
| Answer, 1280 | ![](./proof/home-answer-1280-light.png) | ![](./proof/home-answer-1280-dark.png) |
| Answer, 390 | ![](./proof/home-answer-390-light.png) | |

At 768 (stacked) and under Graphite:

![768, light](./proof/home-768-light.png)

| Graphite light | Graphite dark |
|---|---|
| ![](./proof/home-graphite-1280-light.png) | ![](./proof/home-graphite-1280-dark.png) |

What differs from the mockups, besides the rows above: the demo workspace's own words, covers and tiles, and the
suggested questions under the bar. In dark, Find your way's icon tiles keep their light tints (`TILE_TINTS`,
unchanged by this PR).

## Verified page and Ask (PR 3a)

The owner picked **option C** for the byline and **option B's drawer** for the Ask, on one board
([pr3-r2-verified-light.png](./pr3-r2-verified-light.png), filed under "Picked for later PRs" below). Both are
Serenity only. Every other colour theme draws the page and the Ask as on `main`: the old byline sizes, the dark
tooltip, the 336 px drawer and the source chips.

Where it lives: the look is CSS scoped to `[data-theme-preset="serenity"]` in `web.css`, with the chip colours as
`--state-*` tokens in `theme-presets.css`. The decisions are pure and tested: `askModel.ts` (`quietAsk`,
`answerSources`, `askPlaceholder`, `askWhoShown`) and `askCitationsModel.ts` (the `"name"` source shape). The
drawing is `AskShared.tsx` (`AnswerSourcesView`, `FoldedSources`), shared by the rail's drawer, the floating card,
its phone sheet and the box under a selection.

### Decisions on gaps (the builder's calls, recorded here)

- **The open page in the sources.** The board lists the open page as a link like the others. It is built as the
  first row in plain text, "Remote work · this page": a link to the page you are on would go nowhere, and the
  server sends that page whole, so it has no sections to show. Every other page is a link.
- **Nothing else under the title.** Option C's note says the properties stay in the rail's Properties panel. On a
  verified page that opens read-only, the properties row under the title steps aside and a hairline closes the
  head, as drawn. Edit brings the row back, and pages in any other state keep it.
- **No "Claude" label over an answer.** The board has none. A CLI answering on this Mac ("Claude Code", "Codex") is
  still named, because who answered matters there.
- **The header is "Ask" alone**, as drawn; the box says it is about this page.
- **The placeholder is "Ask about this page…"**, as drawn, so the pill stays one line; the note above an empty
  drawer still says you can ask for an edit.
- **The send button, off**, is an outline with the arrow in the secondary colour, as Home's Ask is (PR 2); it is
  violet once there is a question. The board draws it violet while the box is empty.
- **The foot line stays** ("claude-sonnet-5-5 · runs through <workspace>'s server"): it says where a question goes.
  The board has none.
- **The selection box takes the quiet look too.** The brief says the "Used" chips row goes in Serenity, and that is
  the selection box's label, so its sources are the same folded line. Its request is the drawer's bubble on the
  right and its box the same pill (review round 1). One part had to move: the request used to share a row with
  Keep / Discard / Try again / Done at the top of the box, and a bubble on the right leaves that row no room, so in
  Serenity the actions follow what came back (the sources, an answer or an error), in the DOM as on screen. The
  sparkle beside the box you type in is dropped there, as the drawer's pill has none.
- **`[[wikilinks]]` in the answer stay links**: they are the answer's own words (the plan's default). Only numbers
  and revision ids are gone.
- **The drawer is 280 px**, for the Ask tab only. The board's is about 272 px beside a 49 px rail; ours keeps the
  44 px rail. The other tabs (Comments, Properties, History, …) keep 336 px.
- **The other states' chips** use the palette's own colours: In review and Not approved a quiet ink chip; Overdue a
  muted rose; Needs a check, Check due and "Changed since verified" Serenity's ochre. Obsolete is unchanged.

### Parity list

| Element of the board | State |
|---|---|
| C: title "Field Travel & Expense Policy" | Not changed: the title is 30 px, the board's about 32 px. Not part of this PR. |
| C: avatar with initials | Built: 22 px (was 28), the owner's registry colour (the board's orange is its sample person's). |
| C: "By" in grey, the owner's name in ink | Built: the name at weight 500. |
| C: "·" | Built. |
| C: blue shield and "Verified" | Built: 13 px at weight 600, no box at rest; the soft blue fill and ring on hover or focus, as drawn in C's hover state. |
| C: tooltip "Verified Nov 18, 2026 / by Marcus Reed · next check May 18, 2027 / Click for details" | Built as a light card (it was dark). A line drops what the page lacks: the demo's "Remote work" has no next check, so it reads "by Priya Nair". |
| C: nothing else under the title | Built on a verified page that opens read-only (see Decisions). |
| C: a hairline under the byline | Built, on the same pages. |
| No lock banner, no revision hash | Built: there are none. |
| C: numbered headings and a `[[Travel Guide]]` chip in the body | The page's own text; the demo's pages differ. Not changed. |
| Top bar: path, star, avatars, Share, Edit, ⋯ | Unchanged (PR 1). Edit is the verified lock's. |
| The sidebar and the rail | Unchanged (PR 1). |
| B: a narrow drawer | Built: 280 px for Ask (see Decisions). |
| B: "✦ Ask" and × | Built: the " · on this page" after it is hidden in Serenity. |
| B: the question as a soft bubble on the right | Built: 14 px radius, a lavender grey (`--accent` at 9% over `--bg-subtle`), at most 86% wide. |
| B: the answer as plain text, bold drawn | Built: no card, no rule, no "Claude" label. |
| B: "› 2 sources" under each answer, folded | Built: "1 source" or "N sources", folded when the answer lands. Each answer folds on its own. |
| B: a hairline between turns | Built. |
| B: opened, the page names as violet links | Built: names are the file name stems, as everywhere. Changed: the open page is first, in plain text (see Decisions). |
| (#254, after the board) each source's sections | Built: hovering or focusing a name shows "Sections used" with the page beside it, to the left of the name, so the list stays in view; ArrowDown or Enter opens it with focus inside, Escape closes it and returns focus; a section opens the page there. It never reaches the box you type in: low in the drawer it is pulled up, and in a short window it is shortened and its sections scroll (review round 1). On touch and below 700 px a tap shows the sections under the name. |
| B: no number badges, no revision ids | Built: none in the drawer, the card or the sheet (checked). |
| B: the pill box "Ask about this page..." with a round violet send button | Built: 40 px tall, 20 px radius, one line where the engine sizes a box to its text (Chromium); a WebKit without `field-sizing` keeps the box's two rows, rounded. The placeholder is a grey between the secondary and tertiary text colours, so it reads at 4.5:1 or more on the pill (the browser's own grey was 3.4:1 on the dark pill). The button is off as an outline (see Decisions). |
| B: no foot line | Changed: the foot line stays (see Decisions). |
| (Not on the board) suggested changes | Kept: the numbered diff, the reasons and Apply / Reject, readable in the narrow drawer; the "Not applied yet" pill wraps under the heading there. |
| (Not on the board) the floating card and its phone sheet | Built with the same bubble, plain answer, folded sources and pill. |
| (Not on the board) the box under a selection | Built with the same bubble, folded sources and 40 px pill. Changed: its actions follow what came back instead of sharing the request's row, and the pill has no sparkle (see Decisions). Keep, Discard, Try again and the tracked changes work as before. |
| (Not on the board) the phone drawer | The drawer covers the screen below 700 px, as before, with the same pieces and 40 px source rows. |

### Contrast

Every text run, and an empty box's placeholder, is checked at 4.5:1 against what is really drawn behind it: each
ancestor's background composited down, the frosted drawer's own glass layer included (behind the drawer is only the
page's opaque paper, since the note reflows beside it). The lowest ratios the browser run measured
(`web-e2e-verified-serenity.mjs`):

| Where | Light | Dark |
|---|---|---|
| The pill's placeholder (rail, floating card, phone sheet, selection box) | 6.76:1 | 5.70:1 |
| …the browser's own grey it replaces (review round 1) | 4.61:1 | 3.41:1, failed |
| The drawer, an answer with its sources open, at the default glass | 5.34:1 | 4.98:1 (with the byline) |
| The drawer at Clear (glass at 56% light, 70% dark) | 5.38:1 | 4.96:1 |
| The drawer at 390, with a source's sections open under it | 5.53:1 | 4.69:1 |
| The floating card at 1280 | 5.53:1 | 4.69:1 |
| The floating card's phone sheet | 5.53:1 | |
| The box under a selection, answered | 5.53:1 | 4.69:1 |
| The "Sections used" popover | 5.53:1 | 4.69:1 |
| The title, byline and tooltip | 4.63:1 | 4.69:1 (tooltip) |
| In review / Overdue / Needs a check chips | 7.46 / 6.15 / 5.62:1 | 7.32 / 6.77 / 7.19:1 |
| "Changed since verified" | 5.62:1 | |
| The send button, on: arrow on its fill, fill on the pill | 7.36:1 / 7.36:1 | |

The dark tooltip sits on `--bg-surface`, not `--bg-elevated`, because the tertiary grey of "Click for details" is
4.3:1 on `#242229` and 4.7:1 on `#1c1b20` (the same reason as Home's dark cards).

### Proof (built, demo workspace, headless Chromium at 2x)

`app/apps/desktop/scripts/web-e2e-verified-serenity.mjs` (101 checks, the layout check clean before every
screenshot). The existing Ask, citations, page Ask, selection Ask, verified lock and Home Ask runs pass too.
`web-e2e-ask-citations.mjs` now runs in Graphite, since it proves #254's chips, which every theme but Serenity
draws.

Side by side with the picked board, whole screen (the board's two picked frames on the left):

![The picked board beside the built verified page with the Ask drawer, 1280 light](./proof/sxs-verified-pr3a-1280-light.png)

The verified page with the drawer open, the first answer folded and the second open:

| | Light | Dark |
|---|---|---|
| 1280 | ![](./proof/verified-ask-1280-light.png) | ![](./proof/verified-ask-1280-dark.png) |
| 390, the drawer | ![](./proof/verified-ask-390-light.png) | ![](./proof/verified-ask-390-dark.png) |
| 390, the page | ![](./proof/verified-page-390-light.png) | ![](./proof/verified-page-390-dark.png) |

The tooltip, the floating card with a source's sections, the phone sheet, and suggested changes in the drawer:

![The byline's tooltip, 1280 light](./proof/verified-byline-tooltip-1280-light.png)

![The floating card, 1280 light](./proof/verified-card-1280-light.png)

![The phone sheet, 390 light](./proof/verified-sheet-390-light.png)

![Suggested changes in the narrow drawer, 1280 light](./proof/verified-ask-changes-1280-light.png)

A source with eight sections low in the drawer: its popover ends above the box you type in (review round 1):

![Eight sections low in the drawer, 1280 light](./proof/verified-sections-low-1280-light.png)

The box under a selection, answered:

| Light | Dark |
|---|---|
| ![](./proof/verified-selection-1280-light.png) | ![](./proof/verified-selection-1280-dark.png) |

The other states' chips:

| In review | Overdue | Needs a check | Changed since verified |
|---|---|---|---|
| ![](./proof/verified-chip-in-review-1280-light.png) | ![](./proof/verified-chip-overdue-1280-light.png) | ![](./proof/verified-chip-stale-1280-light.png) | ![](./proof/verified-chip-changed-1280-light.png) |
| ![](./proof/verified-chip-in-review-1280-dark.png) | ![](./proof/verified-chip-overdue-1280-dark.png) | ![](./proof/verified-chip-stale-1280-dark.png) | |

What differs from the board, besides the rows above: the demo's own page (a cover, other headings, other people)
and the sidebar's demo sections.

## Quiet list (PR 3b)

The owner picked **option 2 "Quiet column"** for the desktop, keeping the row icons, and **option 3 "Peek sheet"**
below 700 px (both boards under "Picked for later PRs" below). Serenity only: every other colour theme draws the
Inbox and the page lists exactly as on `main`, which the browser run proves element by element (computed styles
and boxes) for Graphite and Paper & Ink against a build of `main`: the Inbox and All notes, each at 1280 and 390.

Where it lives: the decisions are pure and tested, in `inboxModel.ts` (`quietReason`, `quietRowTitle`, `daysAgo`,
`inboxTabStep`, `inboxOpensAsSheet`) and `listViewModel.ts` (`quietList`, `QUIET_LIST_VIEW`, `rowMeta`, and
`longTitle`'s quiet threshold). `Inbox.tsx` draws the quiet row, the tabs and the sheet; `NoteListColumn.tsx` the
quiet page row; `WebApp.tsx` opens the sheet. The look is CSS scoped to `[data-theme-preset="serenity"]` at the end
of `web.css`.

### Decisions on gaps (the builder's calls, recorded here)

- **What they said goes on the reason line.** The board shows "Priya Shah sent this for approval" in the row and the
  message only in the banner above the page, which is not built. So the message follows the sentence on the same
  line ("…sent this for approval: “Raised the meal limit…”"), cut with an ellipsis, rather than vanish.
- **A page waiting on someone else says so.** "Waiting on you" and its dot are gone, as drawn: a row whose request
  waits on you names who sent it, and one waiting on someone else reads "**In review** · Priya Nair sent this for
  approval", with Open as its only action.
- **What the old row said is in its tooltip**: a page to sort's first words, and a page due a check's reasons, team
  and rule ("HR · Approval steps").
- **Tags, status and owner start off** in Serenity's page lists, so a row is name, preview and time as drawn. View
  turns each on, and a list whose view was ever changed (on this device) keeps what it saved. The knowledge base
  list already started this way. One line to change back: `QUIET_LIST_VIEW` in `listViewModel.ts`.
- **The tabs are real tabs**: a tablist, one Tab stop, the arrow keys, Home and End move between them and show that
  tab (the chips were toggle buttons, and still are in every other theme).
- **Actions show on the row in hand, and nothing moves under the pointer** (review round 1). The selected row draws
  them under its line, as the board does; it is taller for as long as its page is open. A hovered row, or one holding
  keyboard focus (Tab from its name goes into them) or confirming, draws them over the right end of its reason line,
  on its own opaque fill with a short fade, at its own height. The first build grew a hovered row as the board draws
  it, and the row collapsing as the pointer left it slid another row's File it under the pointer: a click meant to
  open a page filed one. The fade lets clicks through to the row; only the words take them. On touch (`hover: none`
  or a coarse pointer) every row shows them, under its line.
- **A hovered row shows its main action and a "⋯"** (review round 2). Drawn over the reason line, both words cut a
  304 px approval line to 99 px ("Marcus Reed sent thi…"). Now the overlay is the blue action alone plus a "⋯" that
  stands for the action beside it (Change's menu, Snooze's menu), and "Open" is left out, since the whole row opens
  the page. The widest overlay, "Approve and publish", leaves **194 px** of a 341 px reason line clear in the Inbox's
  380 px column and **154 px** of 301 in a 340 px one (the run fails under 190 and 150). The selected row and touch
  still draw every word.
- **The phone sheet opens from the sidebar's Inbox while a page is open** (the board does not say how). There is no
  bar left at the bottom to pull it up again: Inbox in the sidebar opens it. Picking a row, Escape, its handle or a
  tap on the page closes it. It is modal (review round 1): the page under it is `inert`, Tab and Shift+Tab go round
  inside it (the phone drawer's own trap, `drawer.ts trapTabTarget`), and Escape closes it wherever focus is, unless
  a menu inside it takes the key first. On `/review` with no page open the Inbox fills the screen, as before.
- **The sheet is the board's height**: about 72% of the screen, so the page's name and byline stay in view above it.
- **The time words are the app's own** ("12m ago", "yesterday", "Nov 2"), not the board's "12m".
- **A narrower title fits**: Serenity's Inter is wider, and in the 340 px column "All notes" was cut to "All no…" on
  `main`. A list name of 9 characters or more now gives the sort its icon alone in a narrow column (12 in the other
  themes), and below 700 px the sort is always its icon and a long name's count gives way, since the header's six
  buttons are 40 px there. The sort's name stays in its label and tooltip.
- **A row's menus open into the column** (Change, Choose type, Snooze): leftwards from a hovered row's actions,
  which end at its right edge, and rightwards from the selected row's, which start at its left. Desktop menus are
  the shared `MenuButton`, exactly as on `main`.
- **Phone row menus: unchanged from `main`** (review round 7). Rounds 2 to 6 built phone menus of their own (a
  bottom sheet, then `main`'s menu placed on the window) and every round found a new way one chose an item nobody
  meant or lost the keyboard, so they are out of this PR. Below 700 px Change, Choose type and Snooze are the same
  `MenuButton` call `main`'s Inbox makes, with the same props: no `fixed` mode, no placement of their own, no item
  sizes or layers of their own. They open where `main` opens them, lined up with their button's right edge and 4 px
  under it, and behave as `main`'s do. `WebChrome.tsx`, `RowMenu.tsx` and `rowMenuModel.ts` are `main`'s files.
  **Follow-up:** keep them inside the window (the last row's opens past the window's bottom, as on `main`) and make
  their items 44 px on touch (they are `main`'s 30 px).
- **What the phone's rows needed so `main`'s menu still works**, all CSS on the rows, none on the menu:
  - a row's actions end at the row's right edge, as `main`'s do (the board draws them at its left): `main`'s menu
    lines up with its button's right edge, so from a button at the left it would open about 150 px off the screen;
  - 40 px of room under the list's last row: the last row's buttons sat at the list's very end, so a menu opening
    there scrolled the list to show its first item, which moved that item under the finger, and the second tap of a
    double tap on Snooze snoozed the page (`main`'s shorter last row leaves room of its own);
  - the Inbox sheet needs nothing: its list scrolls to every item of the last row's menu.
- **In the Inbox sheet a menu goes with the sheet.** The phone's menus are drawn anew when the sheet comes or goes (a
  `key`, no prop), so Back, which turns the sheet into the full-screen list, closes an open menu, as `main`'s goes
  with its Inbox (`main` has no sheet: its Back leaves the Inbox).
- **Ctrl/⌘ K closes the Inbox sheet too**, then opens Search, as it closes the sidebar's sheet (round 4: the sheet's Tab
  trap pulled focus back out of Search). Only while the sheet is open: the desktop's Inbox beside a page stays.
- **Toasts show over the Inbox sheet** (round 4: the sheet, at 72, covered the toasts' 60, so "Filed …" was hidden and
  a tap on its Dismiss hit a row). While the sheet is open the toasts' layer is 73, as the review footer already moves
  them (`:has()`); the layers from the bottom: a row's menu (`main`'s 50, inside the sheet), the Inbox sheet and its
  scrim (72), toasts (73), Search (80).
- **The sheet's handle is a darker grey**, 80% of the tertiary text colour on the paper: 3.6:1 light, 3.5:1 dark. The
  board's grey is 1.2:1 (1.8:1 in dark) against the 3:1 a control needs (review round 1). Its size and place are the
  board's: 38 × 5 px, 8 px under the sheet's edge.
- **The list's header keeps the app's 44 px**, the height of the page's top bar beside it, so the two hairlines line
  up. The board draws its top bars at 47 px and its list headers taller still (All notes 55 px), so its list name sits
  5 to 7 px lower. Matching that would break the line with the top bar on every list, so it is listed, not matched.
- **The header's name stays 15 px**, the app's size in every theme; the board's measures about 16. At 16 px an
  8-letter type ("Policies", "Projects", "Meetings") beside the sort's words, search, View, "+" and × in a 340 px
  column is expected to crowd (worked out from the widths, not tried in a browser).
- **The Inbox column stays 380 px**, its width on `main` in every theme; the board draws 340. All notes is 340 on
  both.
- **The proof pages look like the boards'.** The desktop side by side opens "Acceptable use of AI tools" beside the
  Inbox (no cover, waiting for approval), as the phone one does; the checks that follow go back to "Expense
  reimbursement". The toasts the earlier actions leave are dismissed before the All notes picture.
- **Two colours were adjusted for contrast**: the quiet words (time, a group heading, an old name) are a grey
  between the tertiary and secondary text colours, as the Ask pill's placeholder is (the tertiary grey was 4.0:1 in
  dark on the selected row). The list's Status pills, when switched on, take the palette's state colours (PR 3a's);
  the shared "Stale" ochre was 4.2:1.

### Known gaps (on `main` too, not this PR)

Found in review rounds 6 and 7 (the last three by this branch's own probe too, on a build of `main` and on the
branch) and left for their own fixes, since `main` behaves the same:

- **Phone row menus** (the follow-up above): the last row's menu opens past the window's bottom (Change to y 1006 and
  Snooze to 909 on `main`'s 844 px screen; here Choose type to 1068 and Snooze to 896), and their items are 30 px.
- On the desktop, a double click on "Approve and publish" confirms it ("Publish this version?" then Publish) within
  about 9 ms: the second click lands on Publish.
- A held Enter repeats into a menu it has just opened and chooses its first item.
- A double tap through the Inbox sheet's dim: the first tap closes the sheet and the second reaches the page under it,
  as the review found with `main`'s own phone sheets.
- A tap on a menu's rule: a phone moves the tap to the nearest item, which takes it.
- A quick tap on the button of the row just below an open menu lands on the menu, which covers that button, and picks
  an item (1 write on `main` and here alike). The row above is clear: that tap opens its own menu and sends nothing.

### Parity list

Every element of both boards and every spacing between them, gone over twice (review round 2): by eye on the side by
sides, then measured off the pixels of the boards and of the built screenshots (all in CSS px; the boards are 2x).
Where a spacing was cheap to match it was matched, and the browser run now pins it ("…sit where the board draws them",
desktop and phone); the rest is listed with its reason.

Option 2, the Inbox (a page selected, a row hovered):

| Element of the board | State |
|---|---|
| The window, its traffic lights and the sidebar | Not this PR (the sidebar is PR 1's: 236 px wide where the board's is 223, with the space card, Types, Filters, Starred, Automations and Agents). |
| The list on the page's paper, no cards, no avatars | Built: the strips' dashed boxes and tints are gone, as are the agent chip and the state pills on the rows. |
| The column, 340 px | Changed: 380 px, the Inbox's width on `main` (see Decisions). |
| "Inbox 5", its name 20 px in | Built: 20 px. Changed: 15 px type where the board's is about 16, and 5 px higher, since the header is the app's 44 px top bar height (the board's 47); see Decisions. |
| Sliders icon in the Inbox header | Not built: the Inbox has no View menu, so the icon would open nothing. |
| (Not on the board) × in the header | Kept: it puts the list back while a page is open beside it, as on `main`. |
| Tabs "All 5 · To sort 2 · To approve 3", the chosen one underlined | Built: words 20 px in and 18 px apart (the 20 matched this round: a later rule had left them at 18), in the secondary colour, the chosen one ink at weight 600 with a 2 px ink underline under its words, counts in the tertiary grey. The header has no hairline; the tabs do. The underline paints 2 px, read off the screenshot (review round 3: it painted 1, the tabs' scrolling row clipping the half laid over its hairline; it now sits on the hairline, as drawn), 3 px higher than the board's, with the header. |
| Rows: words 20 px in, the time 18 px from the right | Built (the board's are 19.5 and 18). |
| A row 62 px tall with its hairline | Built: 63. Its reason line starts 1.5 px further under the name (the app's line height). |
| Row: name, time on the right | Built (the app's own time words, see Decisions). |
| "**Priya Shah** sent this for approval" | Built, the name in ink at weight 500. Changed: what they said follows on the line. |
| "Looks like a **Meeting** · You" | Built. |
| "No type yet · Docs helper via MCP" | Built, the agent in plain words. |
| "**Overdue** · last checked 200 days ago" | Built, from the last approval or "Still accurate". A page never checked says its first reason instead ("**Not approved** · it's in a managed space and hasn't been approved yet"). |
| Hairlines between rows | Built. |
| Selected row: soft fill, dark left edge, 87 px tall | Built: ink at 6%, a 2 px ink edge (light ink in dark), 87 px (matched this round: its 22 px buttons made it 95; they now overlap the row's padding instead of pushing it). |
| Its actions, "Open" and "Approve and publish" in blue | Built as words under its line, the main one sapphire (`--verified-ink`), the other ink. |
| Hovered row (Q4 planning sync): a soft fill, the row grown to 87 px, "Change · File it" under its line | Changed: the soft fill, at the row's own 62 px, and "File it" with a "⋯" for Change over the right end of its reason line. Growing the row moved the list under the pointer (review round 1) and both words hid the reason (review round 2); see Decisions. |
| The other rows on hover: "Choose type"; "Snooze · Still accurate" | Changed the same way: "Choose type" alone (it is the main action), "Still accurate" with a "⋯" for Snooze's 7, 14 and 30 day menu. The selected row and touch draw "Snooze" with its caret, as the board does. |
| The opened page's top bar ("HR / Policies / Field Travel…", Share, ⋯), 47 px | Not this PR: the app's 44 px top bar (the path, the star, the helpful thumbs, the people, the access button, page width, ⋯) and its tool rail at the right edge. |
| Above the opened page: "Priya Shah sent this for approval · View changes · Approve and publish" | **Not built, owner's decision**: no banner on the opened page. |
| The opened page: title, byline ("By Elena Vance · In review · Last verified…") and text | Not this PR (PR 3a's byline: the author's avatar, In review as a chip with a shield). The side by side opens a page without a cover, as the board's; it shows its type's icon, its properties row and its own text. |
| (Not on the board) the Ask mascot at the bottom right of the page | Not this PR (PR 2's floating Ask). |
| (Not on the board) "Publish this version?" | Built as words: the question in ink, Cancel, then Publish in sapphire. It asks first as before. |
| (Not on the board) Change's, Choose type's and Snooze's menus | Serenity's glass menu, as the View menu and the row menu are (PR 1's Glass setting), so the rows show faintly through it; on a phone the same menu, glass too (see the phone table). |

Option 2, All notes:

| Element of the board | State |
|---|---|
| The column, 340 px | Built: 340. |
| "All notes 48", its name 20 px in, a 55 px header | Built: 20 px. Changed: 15 px type, and a 44 px header with its name 7 px higher (see Decisions). |
| The header's sliders icon | Changed: the header keeps sort (its icon alone, the name being long), search, View, "+" and ×, unchanged. The whole name shows. |
| Row: name and time on one line, one preview line, 62 px with its hairline | Built: 62 to 63 px. The preview is one line cut with an ellipsis. |
| No row icons | Changed, owner's pick: the row icons stay, so the name and the preview under it start 24 px further in. |
| Selected row: soft fill, dark left edge; hairlines | Built, as in the Inbox. |
| (Not on the board) the blue shield on a verified page | Kept, right after the name. |
| (Not on the board) tags, status, owner, page properties | Off at first; View shows them (on the line under the preview, the owner on the right). Status in Serenity's state colours. |
| A type's list, a filter's, My notes, the knowledge base list | Built the same way (the knowledge base list keeps its sections). |
| The page beside it | Content: the list's second page, "Weekly digest W48" in the demo; the board's is made up. |

Option 3, the phone (the open page above the sheet, then the sheet):

| Element of the board | State |
|---|---|
| The phone's status bar ("9:41", signal, battery) | Not the app's: device chrome drawn on the board. |
| The open page above, dimmed | Built: a 10% scrim, the board's tone, over the page, which is out of reach (`inert`) while the sheet is open. The proof is taken on a page with no cover, as the board's: "Acceptable use of AI tools", which waits for approval. |
| Its top bar "☰ HR / Policies ⋯" | Changed (not this PR): the page's own top bar, as on every page at this width: the menu, the path cut short ("L… / Acceptable use …"), then the star, the two helpful thumbs, the sharing lock and ⋯. |
| Its title "Field Travel & Expense Policy" on one line | Changed (not this PR): the page's title at the app's phone size, after its type's icon, here on two lines; "+ Add cover" sits above it, since this person may edit the page. |
| Its byline "By Elena Vance · In review", plain grey words | Changed (PR 3a's byline, not this PR): the author's avatar ("MR") before "By Marcus Reed", and "In review" as a chip with a shield inside it. |
| Its first heading "1. Daily meal allowance" above the sheet | Changed: what shows above the sheet is the page's properties row ("type policy · owner Marcus Reed"), which comes before the text on this page; the first heading is under the sheet. |
| A bottom sheet, rounded top corners, a soft shadow, 72% of the screen | Built: 16 px corners and a shadow, its top at 236 px on 844 (the board's at 221 on 780). |
| The grab handle: a light grey bar, 38 × 5 px, 8 px under the sheet's edge | Built: 38 × 5 at 8 px (matched this round; it was 36 × 4). Changed: a darker grey, 3.6:1 (the board's is 1.2:1, under a control's 3:1). It is a 120 × 40 button named "Close Inbox". |
| Tabs, no "Inbox" header: words 32 px in, 18 px between a count and the next tab, 23.5 px under the handle | Built: 32, 18 and 23.5 (matched this round: a 40 px minimum width centred the words, so they were 35.5 and 22.5 px; the 40 px now comes from 4 px either side). |
| The chosen tab's 2 px underline, under its words | Built: 2 px painted, on the hairline (review round 3: 1 px was painted), under the words only (it ran 4 px past each side). The hairline under the tabs runs the sheet's width, as drawn. |
| The first row 19.5 px under the tabs' hairline | Built (matched this round: it was 14.5, the desktop's spacing). |
| Rows: name, reason line, time; words 18 px from either side | Built: 18 px (the board's 18.5); same type sizes. |
| "12m", "3h" | Changed: the app's own time words ("10m ago", "6 days ago"). |
| "**Priya Shah** sent this for approval" | Changed: what they said follows on the line, cut with "…" (see Decisions). |
| No dividers between the rows | Changed: hairlines between rows, kept on touch to part the rows' actions, but not beside the open row, which the board draws without one. |
| Only the open row (Q4 planning sync) shows its actions, at the left of their line | Changed: on touch every row shows them under its line, since a finger has no hover, each a 40 px target. They end at the row's right edge, as `main`'s do, where the board starts them at its left: the row menus are `main`'s, which line up with their button's right edge and would open off the screen from a button at the left (review round 7; see Decisions). So a row is 108 px from one name to the next where the board's are 57, and the sheet holds about five rows where the board's five leave room under the last. |
| The open row: a fill 8 px in from either side, rounded, no edge | Built: 8 px in, 10 px corners, no ink edge, its words 18 px in like every row's (matched this round; it was the desktop's full-width fill with an ink edge). Taller than the board's 81 px, for its 40 px action targets. |
| Picking a row closes the sheet | Built: it opens that page. Escape, the handle and a tap on the page close it too; Tab stays inside it. |
| (Not on the board) a row's Change, Choose type and Snooze menus | Unchanged from `main` (review round 7; see Decisions): `main`'s menu, placed and behaving as on `main`, its items 30 px; the last row's runs past the window's bottom, as on `main`. Follow-up: keep them inside the window and make their items 44 px on touch. Serenity's glass, as every menu has since PR 1. |
| (Not on the board) `/review` with no page open | The Inbox fills the screen, as before, every row's actions shown; its tabs' words now 18 px in, in line with the rows' (they were 21.75). |
| Touch targets | Every control in the Inbox, the sheet and a page list is 40 × 40 px or more: the actions, the tabs, the handle, the list header's buttons, group headings and Load more. A row menu's items are `main`'s 30 px (the follow-up above). |
| Content | The board's pages and people are made up; the proof is the demo workspace's. |

### Contrast

Text at 4.5:1 and icons at 3:1, measured against what is drawn behind each (every ancestor's background composited,
the hovered and selected fills included), light and dark, at the default glass and at Clear (the column is opaque
paper, so Clear changes only what is around it). The lowest ratios the browser run measured
(`web-e2e-list-serenity.mjs`):

| Where (lowest text / lowest icon) | Light | Dark |
|---|---|---|
| The Inbox beside a page, a selected and a hovered row (the confirm step too; the hovered row's "⋯" is the lowest icon) | 4.72 / 7.72:1 | 4.69 / 8.08:1 |
| …at Clear glass | 4.72 / 7.72:1 | 4.69 / 8.08:1 |
| All notes, a selected and a hovered row | 5.53 / 4.20:1 | 4.69 / 4.88:1 |
| …at Clear glass | 5.53 / 4.33:1 | 4.69 / 5.09:1 |
| Policies with tags, status and owner switched on | 4.65 / 4.32:1 | 4.69 / 5.06:1 |
| The knowledge base list and its section headings | 5.53 / 4.21:1 | 4.69 / 4.85:1 |
| 390: the Inbox on `/review` | 5.32 / 8.44:1 | 4.69 / 9.04:1 |
| 390: the sheet (its lowest control is the handle, below) | 4.72 / 3.62:1 | 4.69 / 3.49:1 |
| 390: the sheet's handle (a control, 3:1) | 3.62:1 (was 1.24:1) | 3.49:1 (was 1.83:1) |
| 390: All notes | 5.92 / 4.20:1 | 5.50 / 4.88:1 |

Lowest over the whole run: **text 4.65:1 light, 4.69:1 dark; icons and controls 3.62:1 light, 3.49:1 dark** (the
handle). The lowest icons are otherwise the rows' own type colours (the outline icons), 4.20:1 light and 4.85:1 dark,
which this PR does not change.

### Proof (built, demo workspace, headless Chromium at 2x)

`app/apps/desktop/scripts/web-e2e-list-serenity.mjs` (319 checks, the layout check clean before every
screenshot). With `WEB_E2E_MAIN_WEB` pointing at a web build of `main`, it serves that build from a second server on
the same database and compares Graphite and Paper & Ink element by element, each at 1280 and 390: the Inbox on
`/review`, the whole `/review` screen and All notes, plus at 1280 the Inbox beside an open page and at 390 the Inbox
after the sidebar's Inbox over a page; both windows on one frozen clock so a relative time reads the same in each. Review round 1 added: the pointer moved down the rows (at
each row's name, middle and the right end of its line) with every row's top held, then a click on the next row's
name opening it and filing nothing; the overlay's place; each row menu at 390 (the last row's Change, Choose type and
Snooze, in the full-screen list and in the sheet) inside the window with 40 px items; Tab and Shift+Tab going round
inside the sheet and Escape closing it with focus nowhere; the handle measured at 3:1. Every wait is on state (the
list's own read and its first row, a tab's rows, the marked row), not on time.
Review round 2 added: for each row menu at 390 (Change, Choose type, Snooze; in the full-screen list and in the sheet,
light and dark) a tap on the dim right over another row's main action, which must close the menu, send no write (every
non-GET request is recorded), leave both lists' counts and the URL as they were and keep the Inbox sheet open; a tap on
the dimmed page above the sheet, which closes the menu and not the sheet; a missing menu trigger fails, and every item
must be 44 px; the hovered row's main action and "⋯" only; how much of the reason a hover leaves clear, at 380 and in
a 340 px column, with a floor of 190 and 150 px; each list's header naming that list (a type, a filter, My notes, the
knowledge base); and the desktop column and the phone sheet placed as the boards measure. Before it starts, it waits
until the shared Postgres has room for it (about 60 connections with main's build compared, 35 without) and refuses
to run against a server already on its ports; it stops main's server once that comparison is done, and on every way
out, a pass, a failure or a signal, it waits for its servers to exit and ends its own pool.
Review round 3 added: in each phone row menu, in both Inbox layouts, light and dark, Tab and then Shift+Tab pressed
two more times than it has items, focus on its items in order after every press, nothing outside it able to take
focus, nothing sent, and Escape handing focus back to its button; a desktop row menu still closing on Tab; and the
chosen tab's underline read off the screenshot's pixels (desktop light and dark, the phone's `/review` and sheet),
2 px. Against the build before this fix that run failed both: the underline painted 1.07 px, and Tab from the Change
menu went to "Open sidebar".
Rounds 4 to 6 checked phone row menus built for this PR. In round 7 those menus left the PR (see Decisions), and their
checks went with them: kept inside the window, 40 and 44 px items, the dim, Tab inside them, a resize closing them.
The run now checks `main`'s menu, for each of Change, Choose type and Snooze in both Inbox layouts, light and dark:
for the first, a middle and the last row it opens where `main` places it (its right edge on its button's, 4 px under
it, inside the window's width, never over its button), and Escape closes it and gives focus back; a double tap on its
button at 50, 150, 250, 350 and 450 ms between taps sends nothing (no write, both lists' counts as they were) and
leaves one menu at most; a tap on the row above's button 60 and 100 ms after a menu opens sends nothing and opens that
row's menu; a tap on an item chooses it at once; the keyboard works as `main`'s (Enter or Space opens it on its first
item, ArrowDown moves, Escape and Tab close it, Enter then Enter chooses); a tap outside closes it and does nothing
else; a held write answered 503 shows its toast on top, over the Inbox sheet too, its Dismiss the element under its
own centre; across 700 px and back an open menu stays open on its button, as `main`'s does (in the sheet it goes with
the sheet), and nothing is left `inert` or `aria-hidden`; in the Inbox sheet every item of the last Choose type row's
menu and of the list's last row's can be scrolled to and is the element under its centre, the browser's Back and a
route change close an open menu with nothing pressed first, and Forward then leaves no item over the page a tap could
reach. With a mouse at 390 px (light and dark), 12 picks across the three menus each send their write, no menu moves
when the pointer enters it, and Escape gives focus back. A separate probe ran the same steps on a build of `main` and
on the branch, touch and mouse, light and dark; the table is in the PR's report, and the cases where both send a
write are under Known gaps.
`web-e2e-inbox.mjs` and `web-e2e-review.mjs` now run in Graphite, since they prove option A's look (soft chips, the
strips and their words, buttons always shown), which every theme but Serenity draws; the new run repeats their actions
in Serenity. `web-e2e-list-header.mjs` and `web-e2e-sidebar-v2.mjs` set the row switches
they read instead of assuming they start on.

Side by side with the picked boards, whole screen:

![Option 2 beside the built Inbox and All notes, 1280 light](./proof/sxs-list-pr3b-1280-light.png)

![Option 3 beside the built sheet and the /review list, 390 light](./proof/sxs-inbox-pr3b-390-light.png)

| | Light | Dark |
|---|---|---|
| Inbox, 1280 | ![](./proof/list-inbox-1280-light.png) | ![](./proof/list-inbox-1280-dark.png) |
| All notes, 1280 | ![](./proof/list-allnotes-1280-light.png) | ![](./proof/list-allnotes-1280-dark.png) |
| View switched on, 1280 | ![](./proof/list-view-on-1280-light.png) | ![](./proof/list-view-on-1280-dark.png) |
| Inbox, 390 | ![](./proof/list-inbox-390-light.png) | ![](./proof/list-inbox-390-dark.png) |
| The sheet, 390 | ![](./proof/list-sheet-390-light.png) | ![](./proof/list-sheet-390-dark.png) |
| All notes, 390 | ![](./proof/list-allnotes-390-light.png) | ![](./proof/list-allnotes-390-dark.png) |

A row's menu on a phone, unchanged from `main`: the last Choose type row's in the Inbox sheet opens under its button and runs past the window's bottom, as on `main` (the follow-up); the sheet's list scrolls to every item of it:

![Choose type's menu in the sheet, 390 light](./proof/list-sheet-menu-390-light.png)

The confirm step, and Change's menu opening into the column:

| Publish this version? | Change |
|---|---|
| ![](./proof/list-inbox-confirm-1280-light.png) | ![](./proof/list-inbox-change-menu-1280-light.png) |

A type's list and the knowledge base list (at 390 its whole name beside six 40 px buttons):

| A type | The knowledge base | The knowledge base, 390 |
|---|---|---|
| ![](./proof/list-type-1280-light.png) | ![](./proof/list-kb-1280-light.png) | ![](./proof/list-kb-390-light.png) |

Graphite and Paper & Ink, unchanged. At 390 their All notes header cuts the list's name to "A." beside "50 of 6,098
pages": that is `main`'s drawing in every theme but Serenity (the run finds it element for element the same), left
for its own fix, since this PR changes nothing outside Serenity.

| Graphite, All notes | Graphite, Inbox at 390 | Graphite, All notes at 390 |
|---|---|---|
| ![](./proof/list-graphite-allnotes-1280-light.png) | ![](./proof/list-graphite-inbox-390-light.png) | ![](./proof/list-graphite-allnotes-390-light.png) |

| Paper & Ink, All notes | Paper & Ink, Inbox at 390 | Paper & Ink, All notes at 390 |
|---|---|---|
| ![](./proof/list-paper-ink-allnotes-1280-light.png) | ![](./proof/list-paper-ink-inbox-390-light.png) | ![](./proof/list-paper-ink-allnotes-390-light.png) |

## Picked for later PRs

The owner's other picks, kept here so the later PRs have their approval on file:

- **Home (PR 2)**: option A on the desktop, option B below 700 px.
  ![Home options](./pr2-options-light.png) ![Home options at 390](./pr2-options-390-light.png)
- **Verified page (PR 3)**: option C. Just "By <owner> · ✓ Verified" under the title, no banner; the dates go in
  the tooltip.
  ![Verified page options](./pr3-r2-verified-light.png)
- **Ask (PR 3)**: option B's quiet drawer. Its sources are one folded "N sources" line that opens to the page
  names as links. No numbers and no source names inside the answer text, and no revision ids.
- **List column**: "Quiet column", option 2, but keeping the row icons; on phones, the "Peek sheet", option 3.
  ![List column, option 2](./list-panel-option2-light.png) ![List column, option 3](./list-panel-option3-light.png)
  ![List column on phones](./list-panel-phone-light.png)
