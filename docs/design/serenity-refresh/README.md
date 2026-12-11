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

The owner picked **option 2 "Quiet column"** for the desktop, keeping the row icons (the board is under "Picked
for later PRs" below). This PR builds the desktop's.

**Phones: the look and layout are `main`'s in this PR; the Inbox sheet (option 3) is the next PR** (built since: see
"Phone Inbox (PR 3c)" below; the page lists at phone width are still `main`'s). The one behaviour that differs from
`main` there, and in every other theme, is the held-Enter guard on Publish (see "The one change outside Serenity's
desktop column").

The quiet column is drawn in Serenity, wider than 700 px. At 700 px and under, the width the app already treats as a
phone, the Inbox and every page list are `main`'s, element for element. That includes a narrow desktop window used
with a mouse: under 701 px it gets `main`'s look too. Every other colour theme draws them as on `main` at every
width. The browser run proves both against a build of `main` (computed styles and boxes, below).

Where it lives. The switch is one width rule, in one place for each layer. For CSS, the whole quiet look is a single
`@media (min-width: 701px)` block at the end of `web.css`, scoped to `[data-theme-preset="serenity"]`. For React, it
is `listViewModel.ts quietList(preset, phone)`, read through `NoteListColumn.tsx useQuietList`, with `phone` from the
app's own `sidebarRail.ts useRailPhone` (`(max-width: 700px)`, the query `main`'s Inbox and list layout already
switches on). The decisions are pure and tested, in `inboxModel.ts` (`quietReason`, `quietRowTitle`, `daysAgo`,
`inboxTabStep`) and `listViewModel.ts` (`quietList`, `QUIET_LIST_VIEW`, `rowMeta`, and `longTitle`'s quiet
threshold). `Inbox.tsx` draws the quiet row and the tabs, `NoteListColumn.tsx` the quiet page row. Off the quiet
column both draw `main`'s markup unchanged, with the same `MenuButton` calls and classes.

### Decisions on gaps (the builder's calls, recorded here)

- **The line is 701 px, not 700** (review round 8). The app treats 700 px as a phone (`max-width: 700px`): at 700
  `main`'s sidebar is already a sheet and its Inbox takes the screen. A quiet column at exactly 700 would sit inside
  that phone layout, so the quiet column starts at 701 and 700 gets `main`'s look.
- **Crossing the line redraws the column.** A row menu left open closes when the window crosses 700 px either way,
  because its row is drawn anew. Nothing stays hovered or inert.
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
  list already started this way. Under 701 px a list nobody changed starts as `main`'s does. One line to change
  back: `QUIET_LIST_VIEW` in `listViewModel.ts`.
- **The tabs are real tabs**: a tablist, one Tab stop, the arrow keys, Home and End move between them and show that
  tab (the chips were toggle buttons, and still are in every other theme and under 701 px).
- **Actions show on the row in hand, and nothing moves under the pointer** (review round 1). The selected row draws
  them under its line, as the board does; it is taller for as long as its page is open. A hovered row, or one holding
  keyboard focus (Tab from its name goes into them) or confirming, draws them over the right end of its reason line,
  on its own opaque fill with a short fade, at its own height. The first build grew a hovered row as the board draws
  it, and the row collapsing as the pointer left it slid another row's File it under the pointer: a click meant to
  open a page filed one. The fade lets clicks through to the row; only the words take them. On touch wider than
  700 px (a tablet: `hover: none` or a coarse pointer) every row shows them, under its line.
- **A hovered row shows its main action and a "⋯"** (review round 2). Drawn over the reason line, both words cut a
  304 px approval line to 99 px ("Marcus Reed sent thi…"). Now the overlay is the blue action alone plus a "⋯" that
  stands for the action beside it (Change's menu, Snooze's menu), and "Open" is left out, since the whole row opens
  the page. The widest overlay, "Approve and publish", leaves **194 px** of a 341 px reason line clear in the Inbox's
  380 px column and **154 px** of 301 in a 340 px one (the run fails under 190 and 150). The selected row and touch
  still draw every word.
- **The time words are the app's own** ("12m ago", "yesterday", "Nov 2"), not the board's "12m".
- **A narrower title fits**: Serenity's Inter is wider, and in the 340 px column "All notes" was cut to "All no…" on
  `main`. A list name of 9 characters or more now gives the sort its icon alone in a narrow column (12 in the other
  themes). The sort's name stays in its label and tooltip.
- **A row's menus open into the column** (Change, Choose type, Snooze): leftwards from a hovered row's actions,
  which end at its right edge, and rightwards from the selected row's, which start at its left. The menus are the
  shared `MenuButton`, exactly as on `main`; `WebChrome.tsx`, `RowMenu.tsx` and `rowMenuModel.ts` are `main`'s files.
- **The list's header keeps the app's 44 px**, the height of the page's top bar beside it, so the two hairlines line
  up. The board draws its top bars at 47 px and its list headers taller still (All notes 55 px), so its list name sits
  5 to 7 px lower. Matching that would break the line with the top bar on every list, so it is listed, not matched.
- **The header's name stays 15 px**, the app's size in every theme; the board's measures about 16. At 16 px an
  8-letter type ("Policies", "Projects", "Meetings") beside the sort's words, search, View, "+" and × in a 340 px
  column is expected to crowd (worked out from the widths, not tried in a browser).
- **The Inbox column stays 380 px**, its width on `main` in every theme; the board draws 340. All notes is 340 on
  both.
- **The proof pages look like the board's.** The side by side opens "Acceptable use of AI tools" beside the Inbox
  (no cover, waiting for approval); the checks that follow go back to "Expense reimbursement". The toasts the earlier
  actions leave are dismissed before the All notes picture.
- **Two colours were adjusted for contrast**: the quiet words (time, a group heading, an old name) are a grey
  between the tertiary and secondary text colours, as the Ask pill's placeholder is (the tertiary grey was 4.0:1 in
  dark on the selected row). The list's Status pills, when switched on, take the palette's state colours (PR 3a's);
  the shared "Stale" ochre was 4.2:1.

### The one change outside Serenity's desktop column

Everything at 700 px and under, and every other theme, is as on `main`, with one deliberate exception that applies
in every theme and at every width, because it stops an accidental publish:

- **A held Enter never confirms "Publish this version?".** Publish takes the focus when its question opens, so on
  `main` holding Enter on "Approve and publish" opens the question and confirms it on the first key repeat. Here the
  Publish button ignores a repeated Enter (`Inbox.tsx ignoreHeldEnter`): the question opens and waits for a fresh
  press. Tab, Space, a click and a second Enter after release behave as on `main` (review rounds 10 to 13).
- In Serenity only, crossing 700 px with the question open closes it (the column is redrawn as the other look), so
  it never comes back with Publish focused.

### Known gaps (on `main` too, not this PR)

Left for their own fixes, since `main` behaves the same:

- A double click on "Approve and publish" confirms it ("Publish this version?" then Publish) within about 9 ms: the
  second click lands on Publish.
- A held Enter repeats into a menu it has just opened and chooses its first item.
- From 900 px down to 701, with a page open beside the Inbox, the page's top bar runs past the right edge: the access
  button, page width and ⋯, and at 720 px and under the helpful thumbs too. The shared layout check finds the same
  buttons on a build of `main`. The quiet column itself fits at every width.
- At 701 px on `/review` the page column beside the Inbox is 84 px wide, so "Pick a page on the left to read it
  here." wraps one word to a line, as on `main` (the 701 picture below shows it).

### Parity list

Every element of the board and every spacing between them, gone over twice (review round 2): by eye on the side by
side, then measured off the pixels of the board and of the built screenshots (all in CSS px; the board is 2x).
Where a spacing was cheap to match it was matched, and the browser run now pins it ("…sit where the board draws
them"); the rest is listed with its reason. Under 701 px nothing is drawn from the board: the phone's board (option
3) is the next PR.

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
| (Not on the board) Change's, Choose type's and Snooze's menus | Serenity's glass menu, as the View menu and the row menu are (PR 1's Glass setting), so the rows show faintly through it. |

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

Lowest over the whole run: **text 4.65:1 light, 4.69:1 dark; icons 4.20:1 light, 4.85:1 dark**, the rows' own type
colours (the outline icons), which this PR does not change.

### Proof (built, demo workspace, headless Chromium at 2x)

`app/apps/desktop/scripts/web-e2e-list-serenity.mjs` (175 checks, the layout check clean before every
screenshot). With `WEB_E2E_MAIN_WEB` pointing at a web build of `main`, it serves that build from a second server on
the same database and compares, element by element (tag, ARIA, words, box and the computed styles that make a look),
both windows on one frozen clock so a relative time reads the same in each:

- Graphite and Paper & Ink, light, each at 1280 and 390: the Inbox on `/review`, the whole `/review` screen and All
  notes, plus at 1280 the Inbox beside an open page and at 390 the Inbox after the sidebar's Inbox over a page.
- **Serenity at 390 × 844 with touch and at 699 px with a mouse, light and dark**: the Inbox on `/review`, the whole
  `/review` screen, the Inbox once a row is tapped (its page covers it) and again from the sidebar, All notes, a
  type's list (Policies) and the knowledge base list. All 13,556 elements match. Then, on a running clock, the same
  steps on both builds: Escape in a row's menu gives focus back to its button; a pick from Choose type's menu and
  File it each send the same request and show the same toast (the browser answers those writes, so the data stays
  as the rest of the run needs it). Since PR 3c the run compares only the page lists there (All notes, Policies and
  the knowledge base list, 7,820 elements), and repeats Escape, a menu pick and File it against `main` in Graphite at
  390 and 699 and Paper & Ink at 390 (153 checks in all): Serenity's Inbox at that width is the phone Inbox, proved
  against `main` by its own run (see "Phone Inbox (PR 3c)").

The desktop checks, at 1280 (and a 340 px column where it says): the rows' shape and words; no row shows its actions
until it is in hand; the pointer moved down the rows (at each row's name, middle and the right end of its line) with
every row's top held, then a click on the next row's name opening it and filing nothing; the overlay's place, its
main action and "⋯" only, and how much of the reason a hover leaves clear (floors of 190 and 150 px); Tab from a
row's name into its actions; the tabs walked with the arrow keys; the open row's fill and edge, and where the board
draws each thing; the chosen tab's underline read off the screenshot's pixels, 2 px, light and dark; "Approve and
publish" asking first and Cancel publishing nothing; File it, Change, Leave it without a type, Snooze, Still accurate
and Publish doing what they did, checked in the database; a row's menu closing on Tab and leaving nothing inert; each
list's header naming that list; the page lists quiet with View still switching tags, status, owner and properties
on; contrast as above.

**The 700 px line** (review round 8): with a page open the Inbox is the 380 px quiet column at 1280, 1024 and 701 and
`main`'s at 700 and 699, going down and back up, with the column fitting and only the open row showing its actions;
on `/review` the whole screen passes the layout check at 701 (quiet) and 700 (`main`'s). A row hovered at 1280, the
window narrowed to 699 and widened again: `main`'s Inbox, then the quiet one with no row left showing its actions. A
row's menu opened at 1280 then narrowed to 699, and one opened at 699 then widened to 1280: at most one menu, on
screen, and none left open; nothing inert.

Every wait is on state (the list's own read and its first row, a tab's rows, the marked row), not on time. Before it
starts, the run waits until the shared Postgres has room for it (about 60 connections with main's build compared, 35
without) and refuses to run against a server already on its ports; it stops main's server once that comparison is
done, and on every way out, a pass, a failure or a signal, it waits for its servers to exit and ends its own pool.
Review rounds 2 to 7 also checked a phone layout built for this PR (the Inbox sheet and phone row menus). In round 8
the phone work left this PR for its own (the remote branch `feat/serenity-quiet-list-phone` keeps it), and its checks
went with it. `web-e2e-inbox.mjs` and `web-e2e-review.mjs` run in Graphite, since they prove option A's look (soft
chips, the strips and their words, buttons always shown), which every theme but Serenity draws; this run repeats their
actions in Serenity. `web-e2e-list-header.mjs` and `web-e2e-sidebar-v2.mjs` set the row switches they read instead of
assuming they start on.

Side by side with the picked board, whole screen:

![Option 2 beside the built Inbox and All notes, 1280 light](./proof/sxs-list-pr3b-1280-light.png)

| | Light | Dark |
|---|---|---|
| Inbox, 1280 | ![](./proof/list-inbox-1280-light.png) | ![](./proof/list-inbox-1280-dark.png) |
| All notes, 1280 | ![](./proof/list-allnotes-1280-light.png) | ![](./proof/list-allnotes-1280-dark.png) |
| View switched on, 1280 | ![](./proof/list-view-on-1280-light.png) | ![](./proof/list-view-on-1280-dark.png) |

The confirm step, and Change's menu opening into the column:

| Publish this version? | Change |
|---|---|
| ![](./proof/list-inbox-confirm-1280-light.png) | ![](./proof/list-inbox-change-menu-1280-light.png) |

A type's list and the knowledge base list:

| A type | The knowledge base |
|---|---|
| ![](./proof/list-type-1280-light.png) | ![](./proof/list-kb-1280-light.png) |

At the line: 701 px draws the quiet column, 700 px `main`'s Inbox:

| 701 px | 700 px |
|---|---|
| ![](./proof/list-inbox-701-light.png) | ![](./proof/list-inbox-700-light.png) |

Serenity at 390, `main`'s build beside this branch's (the run finds them element for element the same):

![Serenity at 390, main and this branch](./proof/sxs-serenity-390-main-light.png)

Graphite and Paper & Ink, unchanged. At 390 their All notes header cuts the list's name to "A." beside "50 of 6,098
pages": that is `main`'s drawing in every theme but Serenity (the run finds it element for element the same), left
for its own fix, since this PR draws nothing differently outside Serenity (its one behaviour change there is the
held-Enter guard on Publish, named above).

| Graphite, All notes | Graphite, Inbox at 390 | Graphite, All notes at 390 |
|---|---|---|
| ![](./proof/list-graphite-allnotes-1280-light.png) | ![](./proof/list-graphite-inbox-390-light.png) | ![](./proof/list-graphite-allnotes-390-light.png) |

| Paper & Ink, All notes | Paper & Ink, Inbox at 390 | Paper & Ink, All notes at 390 |
|---|---|---|
| ![](./proof/list-paper-ink-allnotes-1280-light.png) | ![](./proof/list-paper-ink-inbox-390-light.png) | ![](./proof/list-paper-ink-allnotes-390-light.png) |

## Phone Inbox (PR 3c)

The owner picked **option 3 "Peek sheet"** for where the Inbox opens on a phone (the phone board under "Picked for
later PRs") and **option A "Opens inside the row"** for a row's actions
([phone-row-actions-options.html](./phone-row-actions-options.html), options B and C beside it). Serenity only, 700 px
and under. Every other colour theme at every width, and Serenity at 701 px and up, draw the Inbox as on `main`; the
browser run proves it element for element (below).

Where it lives. The decisions are pure and tested in `inboxPhoneModel.ts`: `phoneInbox`, `inboxOpensAsSheet`,
`phoneActions`, `confirmLabel`, `pickedWrite`, the row in hand (`inHand`, `rowWrites`), the 400 ms rule (`pressActs`,
`pressGate`), the written rows (`settlesHere`, `placeSettled`, `doneReason`, `doneWord`). `Inbox.tsx` draws the phone
row (`phoneRow`) and the sheet (`sheet` prop, `usePhoneInbox`), and observes its rows for the 400 ms rule. `WebApp.tsx`
opens the sheet from the sidebar's Inbox, reads both lists again when it opens, and holds a press on the page for
400 ms after the sheet goes (`pageGate`). The look is one block at the end of `web.css`, scoped to
`.web-inbox-col.is-phone`, a class React sets only in Serenity at 700 px and under. The sheet itself (handle, focus trap, toasts above it, Ctrl/⌘ K,
route changes, the phone tab spacing) is the earlier attempt's (`feat/serenity-quiet-list-phone`); its phone row menus
and row layout are not reused.

### No stray tap writes

Eight review rounds of the earlier attempt each found a stray tap that wrote: something that writes appeared under a
finger aimed at something else. Here that is taken away by structure, plus one rule of time (rule 3):

1. **A chip only selects.** Change, Choose type and Snooze open the row's choices as chips under its action line. A tap
   on a chip selects it and sends nothing. The write is a separate confirm ("File as Meeting", "Leave it without a type",
   "Snooze 7 days") that appears once a chip is picked, on the action line right of the trigger: never where the trigger
   or a chip is, and above every chip, so no tap aimed at a row below can reach it.
2. **While a row is open, the other rows' write buttons do nothing.** Opening it moved every row under it; a quick tap
   aimed at one of them lands on the open row's chips or on a grey button (`aria-disabled`, the quiet grey).
3. **A press that begins under 400 ms after what is under the finger changed writes nothing.** A write word that
   ends up under a point where, less than 400 ms earlier, something else was, does not take the press: a pointer press
   that BEGINS there less than 400 ms after the change writes nothing. When it began is its `pointerdown`'s own
   `timeStamp` (on the same clock), never its release and never when a handler got to it: a busy page that runs the
   handler at 423 ms still judges a press begun at 384 (review round 5). A press is under way only from its
   primary-button `pointerdown` until its own click, or the next `pointerdown`, key or cancel when no click comes: a
   click no press made (`detail` 0: a key, `.click()`, assistive technology) or another pointer's is judged by no
   press and acts, and a right-click begins none (review round 6, `clickOfPress`). A change is stamped when it happened, never
   earlier (a resize at its event's time, a layer at the change outside the Inbox that brought it, the sheet closing or
   a page opening right after React has put it in the page, anything else when an observer sees it, a frame later at
   most). Once
   the sheet or the list went, a press does nothing at all on the page that came up under it. It was aimed at what was
   there before: nobody reads a new screen and aims again in under 400 ms. From 400 ms on a press acts on its first
   activation; a key is never held; the person's own scrolling changes nothing. One clock, `performance.now`, injected
   into `inboxPhoneModel.ts pressGate` (`pressActs` is the rule). **What changed is observed, never listed by cause**
   (review rounds 2 and 3, `inboxUnderFinger.ts`, the comparisons pure in `inboxPhoneModel.ts`):
   - (a) **the rows**: a `ResizeObserver` on the whole box (padding and border included) of every row and of what
     sits above the list (the handle, the header, the tabs), and a `MutationObserver` on the list's rows: a row's
     height changes or a row comes or goes, whatever the cause (a row's choices opened or closed, a re-read, another
     tab, a font arriving);
   - (b) **the Inbox's place on the screen**, read every frame (`placeMoved`): its box, its list's box, the window and
     the visual viewport at its scale, so a resize, a rotation, the on-screen keyboard, zoom or a bar growing above the
     list is seen whatever caused it;
   - (c) **what lies over its write words** (`coverChanges`): each write word's points on an 8 px grid fixed to the
     screen are hit-tested whenever anything outside the Inbox changed or is animating, and again at every press, so a
     toast arriving or leaving (on its own or by its Dismiss), a second toast, the sidebar sheet, the Search window or
     any other layer coming, moving or going is seen.
   (a) and (b) hold every press; (c) holds the presses inside the part of the screen the layer came to, moved over or
   left, so a toast at the list's foot holds nothing at its top. The Inbox's own scroll of opened choices into view is
   stamped where it happens. The phone Inbox coming or going while the Inbox is on screen (a rotation past 700 px, the
   window widened) holds the page too (`WebApp.tsx pageGate`, which also holds the page after the sheet goes). The
   watcher runs only while the phone Inbox is on the screen (review round 4): one condition, `shown`, which WebApp
   takes from the same expression as its `list-up` class, or the sheet. Hidden behind a page it opened, with its sheet
   closed, unmounted or at 701 px and up, no frame callback and no observer of it is left; shown again, it starts over,
   and starting counts as a move.
4. **A written row stays where it was.** It is not taken out of the list: it is drawn done ("Filed under **Meeting**",
   "Snoozed for **14 days**", a check and "Filed" where its action was), at the height it had when the write landed
   (kept as its `min-height`) and with the choices it had open, its buttons inert, until the list is drawn anew
   (another tab, page or width, the sheet opened again). So the answer to a write moves nothing, and the second tap of
   a double tap on File it lands on that row. On `main` the next row moves up and the second tap files it.
5. **A row whose write is out takes no tap.** Its words are `inert` until the answer lands and drawn quiet, and the
   row is `aria-busy`, so it cannot be opened or written again; review round 2 opened Change on a row whose File it was
   slow, and when the answer closed it the rows below slid up under the finger. Its name, reason and time keep their
   colours, since the row still opens its page (review round 3: dimming the whole row put its time at 3.36:1).
6. **A written row's done marker stays in the list it was written from**, while that list is on screen. A write that
   finishes after another tab, page or width was drawn draws nothing anywhere (`settlesHere`), so no row of To sort
   ever shows up done in To approve or in All, and every tab's rows are as many as its count says.
7. **Publish** keeps `main`'s held-Enter guard. Its question puts its words where "Approve and publish" was and its
   answers at the line's end.

### Decisions on gaps (the builder's calls, recorded here)

- **The trigger comes first:** "Change · File it", "Snooze · Still accurate", as the phone board draws them. Option A's
  mockup draws "File it · Change". With the trigger at the line's start it never moves: the word beside it changes
  ("File it", nothing, "File as Policy") without pushing it, so nothing that writes ever takes the trigger's place.
- **No Cancel.** The mockup ends an open row with "Cancel" under the chips. Here the trigger closes the row again (its
  caret turns); a Cancel under the chips sits where the next row moves up to when the row closes.
- **A caret on every trigger** (the mockup's Change has none): it says the word opens something, and turns up while the
  row is open.
- **The 400 ms rule is the owner's call** (review round 1 on PR #272, through the coordinator), reversing the brief's
  "no timing guards". The guard tried before was measured at a tap's release and guarded a spot something had slid
  under a still finger; here the trigger never moves and a chip never writes, so the rule only covers a press aimed at
  a layout that no longer exists. It replaces two earlier mechanisms that spent a deliberate tap: "the tap after a
  close writes nothing" and a 64 px cover left on the spot the Inbox came or went under.
- **Search (Ctrl/⌘ K) over the list** closes an open row in place (rule 3) and keeps the written rows, so the list is
  where it was when Search goes. Over the sheet, Search closes the sheet first.
- **While a row is open** its reason line reads "File under…" or "Snooze for…", as drawn, and File it or Still accurate
  leaves the line until a chip is picked.
- **The other rows stay drawn while one is open**, their write words grey. Their triggers still work: Change on another
  row moves the choices there (one row at a time).
- **"Approve and publish" asks first**, as on `main`: "Publish this version?" in its place, Cancel and Publish at the
  line's end, Publish focused.
- **A page waiting on someone else** has no action line (the row opens the page), and **Open** is left out of every phone
  row for the same reason.
- **On `/review`** the full-screen list keeps its header (the menu button, "Inbox 18"), the menu button 44 px.
- **44 px targets:** every word, tab and chip (a 32 px pill in a 44 px target), the header's button, the handle (120 × 44).
- **The written rows stay until the list is drawn anew.** The tabs' counts follow the server meanwhile.
- **While a write is out, the other rows' triggers still work** (review round 2). A neighbour can be opened; its
  chips wait, greyed, until the answer lands, and opening it closes the busy row's own choices before the answer, so
  the answer still moves nothing.
- **An answer that moves nothing holds nothing** (review round 2). With no row open when a slow write is answered, a
  press on another row's write word acts at once, even 50 ms after, because that word did not move under the
  finger; with a row open, rule 2 keeps the other rows' words from writing. The browser run measures both.
- **A re-read that changes rows above a scrolled list holds presses too.** The browser's scroll anchoring can keep the
  rows in view where they were while a page above them comes or goes; the observer still sees a row come or go, so a
  press on an unmoved word in the next 400 ms does nothing, and the next one acts.
- **A layer holds only the presses under it** (review round 3). When the rows or the Inbox itself moved, every press
  waits; when only something drawn over the write words came, moved or went (a toast, the sidebar sheet, a window),
  only presses inside the part of the screen it covered or uncovered wait. So the toast an answer brings holds nothing
  at the top of the list, and "an answer that moves nothing holds nothing" still stands there.
- **A pinch is the person's** (review round 3). The visual viewport is compared at its scale (its width and height
  times its zoom), so the on-screen keyboard counts and a person's pinch zoom, or their pan while zoomed, does not,
  as their own scroll does not.
- **The page gate listens at every width** (review round 3). A rotation past 700 px swaps the phone Inbox for the
  desktop column under the finger, so the gate holds the page for 400 ms then, as it does after the sheet goes; with
  nothing stamped it lets every press through, so the desktop column and every other theme behave as on `main`
  otherwise. In Serenity that is a change on the desktop side too: a press in the 400 ms after the window crosses
  700 px with the Inbox on screen does nothing (`web-e2e-list-serenity.mjs` now looks for 450 ms after such a resize
  before it clicks).
- **A busy row keeps its words on screen, drawn quiet.** No "Saving…" in their place (nothing drawn for it), and the
  row still opens its page.
- **Tab while a toast shows over the sheet** (review round 4). The sheet keeps Tab inside it, and the one thing
  outside it a keyboard may need then is the toast's Dismiss, so the trap takes it in: Tab goes round the sheet's
  stops, then the Dismiss of each toast showing (oldest first, as they stack), then back to Close Inbox; Shift+Tab the
  other way. With no toast, Tab goes round the sheet alone. A written row's words and a busy row's are inert and are
  no stop: the shared `drawer.ts tabStops` leaves out anything in an `inert`, `hidden` or `aria-hidden` subtree and
  anything invisible or of no size, which counted made the trap take its last stop for a later one (round 4 found
  Tab leaving the sheet from a written last row, and Shift+Tab from Close Inbox staying put). Properties, Comments
  and the sidebar sheet, whose drawers share the helper, Tab exactly as on `main` (below).
- **When a change "happened"** (review round 5). A change is stamped when a press would first land on what came: a
  layer that went, when the page outside the Inbox changed (its `MutationObserver`, a microtask after the change);
  the sheet closing or a page opening, once React has put it in the page; a resize, at its event. The screen shows it
  at the next frame, up to about 16 ms later, so a press begun 400 ms after the stamp can be as little as about 384 ms
  after the person could see it. Stamping at the frame instead would hold presses up to a frame longer; the line is
  where a press starts landing on the new thing, which is also where the script measures it from.

### Parity: option 3, the sheet

Every difference visible in the side by side below, gone over element by element from the top (review round 2 found
three left out; this is the list after a second pass).

| Element of the board | State |
|---|---|
| The phone's status bar (9:41, signal, battery) and the frame's rounded bottom corners | Not built: the board's phone frame; the run's browser has none. |
| Top bar "≡ HR / Policies ⋯", the path in grey | Changed: the app's own top bar, unchanged by this PR: the menu, the cut path ("L… / Acceptable use …", the page's name in ink), the star, the helpful thumbs, the access button (a lock in a bordered square) and ⋯. A hairline under it, as drawn. |
| (No cover line) | Changed: "+ Add cover" over the title (the editor shows it on touch). |
| (No icon) | Changed: the page's type icon, a blue outline, before the title. |
| Title "Field Travel & Expense Policy" on one line | Built with the demo's page, "Acceptable use of AI tools" (no cover, waiting for approval, as the board's), larger and on two lines. |
| Byline "By Elena Vance · In review" in grey words | Changed: PR 3a's byline: the owner's avatar ("MR" on their participant colour, which the demo seed picks afresh each time), "By Marcus Reed" with the name in ink, "In review" as a grey chip with a shield. |
| "1. Daily meal allowance", the page's first heading | Changed: this page's properties row ("type policy · owner Marcus Reed") comes first. |
| The page dimmed | Built: the board's 10% dim. The page under it is `inert` while the sheet is open. |
| The sheet: rounded top corners, a soft shadow, its top at 221 on a 780 screen | Built: 16 px corners and a shadow, its top at 236 on 844 (about 72% of the screen, as drawn). |
| The sheet frosted, the page faint through it | Changed: opaque paper, as every Serenity sheet is below 700 px (PR 1). |
| The grab handle, 38 × 5, light grey, 8 px under the edge | Built: 38 × 5 at 8 px. Changed: a darker grey, 3.6:1 light and 3.5:1 dark (the board's is 1.2:1, under a control's 3:1). It is a 120 × 44 button named "Close Inbox". |
| No header in the sheet | Built: the tabs come first. |
| Tabs "All 5 · To sort 2 · To approve 3", the words 32 px in | Built with the demo's counts (18, 6, 12), the words 32 px in, each tab a 44 px target. |
| The chosen tab, "All" in ink at a heavy weight, a 2 px underline under its words and count | Built: weight 600, a 2 px ink underline under "All 18". |
| The other tabs' words in grey at a medium weight (about 500) | Changed: weight 400, in the secondary grey (a little darker than the board's). The desktop column's tabs are 400 against their board's medium the same way (PR 3b), so the phone keeps the desktop's weight rather than fork it. |
| Each count lighter than its word and at a medium weight, "5" grey beside the bold "All" | Changed: every count at weight 400 in the quiet grey (between the tertiary and secondary greys), close enough to the other tabs' words that the two read as one grey. |
| A hairline under the tabs, about 16 px short of each side | Changed: the hairline runs edge to edge. |
| Row names, bold, about 15 px | Changed: 14 px at weight 600, a step lighter. |
| Times "12m", "3h", "2h", "5h", "Nov 2" | Changed: the app's own time words ("28m ago", "1h ago", "6 days ago"), in the quiet grey. |
| Reason lines: "**Priya Shah** sent this for approval", "Looks like a **Meeting** · You", "No type yet · Docs helper via MCP", "**Overdue** · last checked 200 days ago" | Built with the demo's pages and people. A row sent for approval says who sent it and nothing more ("**Priya Nair** sent this for approval", "**Marcus Reed** sent this for approval"), no quoted message, as drawn; the desktop column also quotes what they said (review round 1: the phone rows quoted it too). Changed: the grey words a little darker than the board's, the bold words at weight 500 (the board's look about 600). |
| No line between the sheet's rows | Changed: a hairline under each row, as option A's mockup (picked after this board) and the full-screen list draw them. |
| Only one row (Q4 planning sync) shows its actions, "Change · File it" | Changed: every row shows its action line, "Change ⌄ · File it", "Approve and publish", "Choose type ⌄" (the owner's brief: a row shows its main action and a secondary word; a finger has no hover). So a row is about 100 px from one name to the next where the board's are 57, and the sheet shows five rows and the top of a sixth where the board's five end with room to spare. |
| "Change" in dark grey at a heavy weight, no caret, then "File it" in blue, about 15 px apart | Changed: "Change" in ink at weight 500 with a caret (see Decisions), "File it" in sapphire at 600, about 27 px apart: each word is a 44 px target. |
| The rows sent for approval have no action words | Changed: "Approve and publish" in sapphire on each (the row above). |
| The highlighted row is Q4 planning sync: a soft rounded fill, 8 px in from either side | Changed: the same fill marks the row of the page under the sheet ("Acceptable use of AI tools"), as the desktop column marks the open page. |
| Empty paper under the last row, down to the frame's foot | Changed: the list goes on ("Objection notes" cut at the screen's foot). |
| Picking a row closes the sheet | Built: it opens that page. Escape, the handle and a tap on the dim close it too; Tab stays inside it. |
| (Not on the board) toasts over the sheet | Built: "Filed …" shows above the sheet and its Dismiss is what a tap there reaches. |
| (Not on the board) `/review` with no page open | The full-screen list, with the same rows and tabs and the app's header ("≡ Inbox 18"). |

### Parity: option A, the row that opens inside

Every difference visible in the side by side below, from the top. The mockup is drawn small, so sizes are compared
with the rows' own names.

| Element of the mockup | State |
|---|---|
| The caption over it ("A · Opens inside the row" and its line) and the trade-off under it | Not UI: the mockup's notes. |
| A phone frame with rounded corners and a thin border | Not built: the run's browser has no frame. |
| The page above the sheet: "Acceptable use of AI tools" small and bold on one line, "By Marcus Reed · In review" with "In review" in blue words, on light paper | Changed: the app's top bar and page head, as in the table above: the type icon, "+ Add cover", the title larger and on two lines, the avatar, "In review" as a grey chip, the properties row. |
| The page not dimmed | Changed: dimmed 10%, as option 3's board draws it. |
| The sheet white, its top at about 18% of the phone | Changed: on the paper, its top at 28% (option 3's height). |
| The handle, dark grey, about 34 × 4 | Built at option 3's size, 38 × 5, in a grey of 3.6:1. |
| Tabs "All 8 · To sort 6 · To approve 2", 14 px in and as large as the row names, each count in its word's colour, "All 8" bold | Changed: the demo's counts, the words 32 px in (option 3's board), 13 px against the names' 14, each count in the quiet grey at weight 400 ("All" bold, "18" not). The other tabs' words at 400 in grey, as drawn here. |
| The chosen tab underlined, a hairline under the tabs | Built: a 2 px underline under "All 18", the hairline edge to edge. |
| Row names at a medium weight, times smaller and grey | Built: names at 600, times in the quiet grey. |
| Row 1 "Competitor teardown", 12m ago, "Looks like a Doc · You" all in grey | Built as the demo's first row ("Call notes - Northwind renewal", "Looks like a **Meeting** · You": the type in ink at weight 500, as every reason line bolds it). |
| Row 1's words "File it" (blue) then "Change" (dark grey), 14 px apart | Changed: "Change ⌄" in ink first, then "File it" (see Decisions: the trigger comes first and never moves), about 27 px apart (44 px targets). While a row is open, "File it" is grey (rule 2); the mockup draws it blue. |
| The open row, row 2 ("Weekly digest W48"), on a soft fill edge to edge | Built on the demo's second row, "Competitor teardown - Vantor". |
| Its reason line "File under…" | Built ("Snooze for…" on a page due a check). |
| The chips straight under the reason line, then "Cancel" at the row's foot | Changed: the action line stays between them, "Change ⌃" (its caret turned up; it closes the row) and, once a chip is picked, its confirm "File as Meeting" in sapphire beside it (not in the mockup; the brief asks for a confirm). No Cancel (see Decisions). |
| Chips: Meeting, Doc, Person, Project, Guide, Policy, then a dashed "Leave without a type" | Built with the workspace's own types, the suggested one first (Doc, Meeting, Policy, Guide, Project, Decision, Person), then the dashed "Leave without a type". |
| Three chips on each line (three, three, then the dashed one) | Changed: as many as fit on a line, here four then three, then the dashed one. The wrap follows the workspace's type names and how many there are, so it is not fixed at three. |
| The chips white with a faint outline, words smaller than the names, 6 px apart | Changed: on the paper with a darker outline (3.7:1 on the open row's fill), 32 px pills with 13 px words in 44 px targets, 8 px apart, their lines 12 px apart. A picked chip is filled ink (the mockup shows none picked). |
| The dashed chip's words in grey | Built, in the secondary grey. |
| Row 3 "Q4 account plan", "No type yet · You", "Choose type" in blue | Built the same way on rows with no suggestion ("Objection notes", lower in the list). The demo's third row is a page sent for approval: "**Priya Nair** sent this for approval" (who sent it, no quoted message, as option 3's board draws it) and "Approve and publish", grey while a row is open. |
| The rows below move down; new buttons appear below the finger | Built, and the rows below do nothing until the row closes (rule 2). |
| White space under row 3 | Changed: the demo's Inbox goes on ("Weekly digest W48" next, its "File it" grey). |
| (Not in the mockup) a written row | Built: "Filed under **Meeting**" and "✓ Filed", in place (rule 4). |

### The stray-tap probe: writes sent, this branch and `main`

`web-e2e-inbox-phone-serenity.mjs` replays each gesture on this branch (the full-screen list and the sheet) and on a
build of `main` (whose phone Inbox is the full-screen list; it has no sheet): at 390 × 844 with touch in light and
dark, and the 400 ms gestures and the double and triple taps again at 699 × 844 with a mouse. It counts every write a
page sends as it is sent (the browser answers them, so the data stays put) and reads the gaps off the page's own clock
(50 ms asked, 65 to 75 ms seen). A gesture whose target is not there fails. The bar: this branch never writes where
`main` does not, and a single stray tap never writes. The check has no exemption (review round 2 found one for a
single File it or Still accurate): a gesture passes only when this branch sends exactly the writes the script names as
meant and, where `main` ran it, no more than `main` sent; a gesture `main` cannot run (it has no sheet) may write only
where the script names that write (Helpful pressed 450 ms or more after the sheet went).

One run's totals (all five runs of review rounds 4 and 5 gave the same counts; every gesture, cell by cell, is in
[proof/phone-inbox-write-counts.md](./proof/phone-inbox-write-counts.md)):

| Gesture | `main`: replays, writes (most in one) | This branch: replays (list + sheet), writes (most in one) |
|---|---|---|
| Double and triple taps on Change, at 50, 150, 250, 350 and 450 ms | 30, 0 (0) | 60, 0 (0) |
| …on File it | 30, 45 (2) | 60, 60 (1): the one meant |
| …on Choose type | 30, 0 (0) | 60, 0 (0) |
| …on Approve and publish | 30, 0 (0) | 60, 0 (0) |
| …on Snooze | 30, 0 (0) | 60, 0 (0) |
| …on Still accurate | 30, 75 (3) | 60, 60 (1): the one meant |
| Open Change, then 60 or 100 ms later a tap on the row above's or below's first or last word | 16, 12 (1) | 32, 0 (0) |
| …the same after opening Choose type | 16, 8 (1) | 32, 0 (0) |
| …the same after opening Snooze | 16, 4 (1) | 32, 0 (0) |
| Open Change, close it, then 60 ms later a tap where the row below's write was drawn | 2, 0 (0) | 4, 0 (0) |
| Open Change, close it, then File it pressed at 60, 150, 250 or 350 ms, or at 350 and released at 500 (touch and mouse) | 15, 15 (1) | 30, 0 (0) |
| Open Change, close it, then File it pressed at 450 ms, 1.5 s or 5 s (touch and mouse) | 9, 9 (1) | 18, 18 (1): each on its first activation |
| A double tap on the hairline between rows | 2, 0 (0) | 4, 0 (0) |
| …on the gap between a row's two words | 2, 0 (0) | 4, 0 (0) |
| …on a row's left padding | 2, 0 (0) | 4, 0 (0) |
| …between two chips (`main`: between two items of Change's menu) | 2, 2 (1) | 4, 0 (0) |
| …under the last chip (`main`: under its menu) | 2, 0 (0) | 4, 0 (0) |
| Enter held on Change | 2, 2 (1) | 4, 0 (0) |
| Enter held on Approve and publish | 2, 0 (0) | 4, 0 (0) |
| Enter held on File it | 2, 2 (1) | 4, 4 (1): the one meant |
| Tab held from a row | 2, 0 (0) | 4, 0 (0) |
| Back, Forward, a resize to 1280 and back, Ctrl/⌘ K, each with a row open | 8, 0 (0) | 16, 0 (0); after each nothing is left open, inert or focused on a write |
| File it, then a double tap on its toast's Dismiss | 2, 2 (1) | 4, 4 (1): the one meant |
| Close the sheet by its handle, then the page's Helpful pressed at 60 to 350 ms, or at 350 and released at 500 (touch and mouse) | — (no sheet on `main`) | 15, 0 (0) |
| …the page's Helpful pressed at 450 ms, 1.5 s or 5 s (touch and mouse) | — | 9, 9 (1): each on its first activation |
| Double and triple taps on the dim above the sheet, over the page's thumbs | — | 6, 0 (0); the sheet closes |
| A double tap on the sidebar's Inbox over a page, at 60, 150 and 350 ms | — | 9, 0 (0); the sheet opens and stays open |

Over the five runs the page saw every press asked under 400 ms at most 370 ms after the move, and every press asked at
450 ms or later at least 461 ms after it. In 603 gestures (282 in the list, 321 in the sheet) this branch sent a write
only where one was meant, once each: 73 in the list and 82 in the sheet. On the same 282 gestures `main` sent 176, 103 more than the 73
meant: the second and third taps of a double or triple tap landing on the next row's write once the first row left the
list, a quick tap landing on an open menu's item, a press made just after a menu closed, and a held Enter choosing a
menu's first item.

Against `main`'s build, in Serenity at 390 with touch and 699 with a mouse, where `main` has row menus and this Inbox
opens choices in the row: Escape gives focus back to the row's Change as `main`'s menu gives it back to its button, and
Choose type's first choice and File it send the same request and show the same toast as `main`'s menu pick and File it.

### Slow writes, re-reads and another tab (review round 2)

Review round 2 held a File it, opened Change on the same row, and let the answer through: the row closed, the rows
under it slid up 140 px without the 400 ms starting again, and a tap 47 to 87 ms later filed the next page. The fix
is the class, not the case (rules 3 to 5), and the browser run holds each write at the browser to prove it, in the
full-screen list and in the sheet, with touch. Every press is timed on the page's own clock from the moment the row
turned done (or the rows changed), and its spot must be on screen and on the row it is meant for, or the case fails.

| Case, for File it, Leave without a type, Snooze, Still accurate and Publish | Replays | Presses | Writes |
|---|---|---|---|
| While the write is out, the row's trigger and words tapped again (in every replay of the three rows below) | 58 | 148 | 0; the row never opens |
| …a row two away opened, the answer let through, then presses at 50, 100, 200 and 350 ms where the row's write was, on the row below's write word and on the row above's | 30 | 120 | 0; no row moved when the answer landed |
| …that row opened and closed again first, nothing open when the answer lands, then the row below's write word at 50 or 450 ms | 20 | 20 | 20, one each, every one on the row it was aimed at: nothing moved under it, so it acts at once |
| The review's own steps for File it and Still accurate: the row's trigger pressed while the write is out, the answer let through 550 ms later, a press 50 or 87 ms after on the spot the row below's write word has with the row closed | 8 | 8 | 8, on the word that was there all along (the row never opened, so nothing slid there) |
| A re-read takes out the first page sent for approval, or adds one above it (another session), then Still accurate pressed where a page due a check was, at 60, 150 or 350 ms after the rows changed | 12 | 12 | 0; when the press began, the next page's Still accurate was under the finger |
| …the same at 450 ms | 4 | 4 | 4, on the page under the finger then |
| A write answered after a switch to another tab: 5 to a tab that does not list the page, 10 to one that does (To sort or To approve to All, All to To sort or To approve) | 15 | | The new tab draws no done row and its rows are as many as its count |

Each case was also run against a build with one part taken out, to show it is that part that holds:

| Build | Cases that fail |
|---|---|
| The rows' observers off (nothing stamps the clock from the list) | 12: every re-read press under 400 ms writes the page that slid under the finger. The slow writes still pass, held by the busy row and the kept height. |
| The busy row's `inert`, the written row's kept height and its kept choices off (round 1's settle) | 24: the busy row opens when tried. Its presses still write nothing: the observer sees the answer move the rows. |
| Both off | 52, the review's own steps among them: the press 52 to 91 ms after the answer writes, on a write word that came under the finger with the answer. |
| The view check off (`settlesHere` always true) | 10: every write answered after a switch to a tab that lists the page too draws it done there (To sort showing 6 rows under a count of 5). The 5 switches to a tab without the page pass, as review round 2 found. |

### What is under the finger (review round 3)

Review round 3 found two more ways a write word ended up under a finger aimed at something else. The window shrank,
the sheet moved up, and a tap 12 to 47 ms later filed the page whose row slid under it (finding 1). A toast left on
its own, and the Publish under the Dismiss being aimed at took the tap 0.9 ms after it showed (finding 2). The rule is
now stated by its point (rule 3) and fed from every source rather than two more cases: (a) the rows, (b) the Inbox's
place on the screen, (c) what lies over the write words. The browser run replays each source in the full-screen list
and the sheet, with presses timed on the page's own clock from the change (for something leaving, from the first frame
the point shows the write word again); the point must hold a write word when it is pressed, or the case fails.

| What changed | Where | Pressed under 400 ms: presses, writes (seen at) | Pressed at 450 ms: presses, writes (seen at) |
|---|---|---|---|
| the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | list and sheet; light touch, dark touch, light mouse, dark mouse | 20, 0 (18 to 370 ms) | 8, 8 (452 to 470 ms) |
| a rotation that stays a phone, 390 x 690 to 690 x 390 | list and sheet; light touch | 4, 0 (48 to 354 ms) | 2, 2 (453 to 454 ms) |
| a rotation past 700 px, 390 x 844 to 844 x 390, then the desktop column's File it (the page gate holds it) | list and sheet; light touch | 4, 0 (47 to 355 ms) | 2, 2 (455 to 455 ms) |
| the page zooms to 105% (no resize event) | list and sheet; light touch | 4, 0 (46 to 355 ms) | 2, 2 (454 to 455 ms) |
| the Inbox itself moves: the list pushed 16 px down by a bar above it, the sheet's top 20% lower | list and sheet; light touch | 4, 0 (49 to 353 ms) | 2, 2 (454 to 455 ms) |
| something above the list grows: the tabs 16 px taller | list and sheet; light touch | 4, 0 (48 to 356 ms) | 2, 2 (455 to 456 ms) |
| the page under the sheet grows 120 px (nothing on the sheet moves: a press acts at once) | sheet; light touch | 2, 2 (49 to 355 ms) | 1, 1 (454 to 454 ms) |
| an overlay over a File it is taken away (any menu, window or layer) | list and sheet; light touch, light mouse | 8, 0 (48 to 370 ms) | 4, 4 (452 to 470 ms) |
| the sidebar sheet over the list closes (Escape) | list; light touch | 2, 0 (47 to 354 ms) | 1, 1 (453 to 453 ms) |
| the Search window over the list closes (Ctrl/Cmd K, then Escape) | list; light touch | 2, 0 (49 to 354 ms) | 1, 1 (454 to 454 ms) |
| a toast leaves on its own with Publish under its Dismiss (finding 2) | list and sheet; light touch, dark touch, light mouse | 18, 0 (18 to 366 ms) | 6, 6 (454 to 466 ms) |
| a second toast comes up over the first, then both leave, Publish under the Dismiss | list and sheet; light touch | 4, 0 (19 to 354 ms) | 2, 2 (454 to 455 ms) |
| a double tap on a toast's Dismiss with Publish under it (the second tap timed from Publish showing) | list and sheet; light touch | 6, 0 (18 to 356 ms) | 2, 2 (453 to 454 ms) |
| a minute left alone, a press every 15 s | list; light touch | 4 presses, 4 acted | |
| a minute left alone, a press every 15 s | sheet; light touch | 4 presses, 4 acted | |
| the person's own scroll, then a press | list; light touch | 1 presses, 1 acted (159 ms after) | |
| the person's own scroll, then a press | sheet; light touch | 1 presses, 1 acted (142 ms after) | |
| the person's own scroll, then a press | list; light mouse | 1 presses, 1 acted (117 ms after) | |
| the person's own scroll, then a press | sheet; light mouse | 1 presses, 1 acted (117 ms after) | |

Sources that cannot reach the Inbox: the floating Ask button sits under the sheet (z-index 25 against 72) and Ctrl/⌘ J
opens no Ask card over it, which the run checks; `/review` has no Ask button. The on-screen keyboard changing the
visual viewport alone was not driven (see Known gaps).

Each part was also taken out, alone, to show it is that part that holds:

| Build | Cases that fail |
|---|---|
| (b) off: the Inbox's place not compared | 28: every press under 400 ms after the window shrank (finding 1, light and dark, touch and mouse), a rotation that stays a phone or the column moving writes. Zoom and the tabs growing still hold, through (a): every row resizes with the zoom, and the tabs are watched themselves. |
| (c) off: what lies over the words not compared | 40: every press under 400 ms after an overlay, the sidebar sheet or the Search window went, or a toast left (on its own, by its Dismiss, under a second toast), writes; Publish among them (finding 2). |
| (a) off: the rows not observed | 12: every press under 400 ms after a re-read took out or added a page above the finger writes. |
| The page gate not stamped when the phone Inbox goes | 4: the desktop column's File it, pressed 49 and 353 ms after a rotation past 700 px, writes. |
| A busy row dimmed whole again (finding 3) | 8: its time 3.36:1 light and 3.81:1 dark, its reason 3.86:1 light, and the check that only its words are drawn quiet. |

Taking (b) out also found a gap in round 2's (a): a `ResizeObserver` watches the content box by default, so the tabs
growing by their padding fired nothing, and only (b) held those presses (4 more cases failed with (b) out). (a) now
watches the whole box and holds them alone.

### Only while on the screen, Tab round the sheet, and the timing reruns (review round 4)

The watcher's life, counted in the page (a script installed before the app's own counts the frame callbacks run each
second and the observers with a target in the Inbox or on the whole document), each state against the same page loaded
fresh with no Inbox ever shown on it:

| State | Frame callbacks a second | Observers in the Inbox (resize, mutation) | On the whole document | The same page fresh |
|---|---|---|---|---|
| The Inbox on the screen (`/review`) | 60 | 1 + 1 | 1 | (the watcher is meant to run) |
| Hidden behind a page it opened, 5 s on | 0 | 0 + 0 | 0 | 0 a second, 0 + 0, 0 |
| Its sheet open over a page | 61 | 1 + 1 | 1 | (the watcher is meant to run) |
| The sheet closed | 0 | 0 + 0 | 0 | 0 a second, 0 + 0, 0 |
| After 20 opens and closes of the sheet | 0 | 0 + 0 | 0 | 0 a second, 0 + 0, 0 |
| `/review` widened to 1280 px | 0 | 0 + 0 | 0 | 0 a second, 0 + 0, 0 |
| Back to 390 px | 61 | 1 + 1 | 1 | (the watcher is meant to run) |
| Home | 0 | 0 + 0 | 0 | 0 a second, 0 + 0, 0 |

Tab and Shift+Tab right round the sheet, from Close Inbox, the stops worked out by the browser itself (every element of
the sheet and of the toasts that takes focus when asked): each visits every stop once in order and comes back, never
lands outside the sheet or on an inert word, and with a toast showing reaches its Dismiss right after the sheet's last
stop. Round 4's own steps (the last row marked Still accurate, Tab from its name, Shift+Tab from Close Inbox) reach the
toast's Dismiss both ways.

| The sheet | Stops (Tab visits each once and comes back; Shift+Tab the same backwards) |
|---|---|
| a written row first (Call notes - Northwind renewal), a toast showing | 50 (the last is the toast's Dismiss) |
| a written row first (Call notes - Northwind renewal), the toast gone | 49 |
| a written row last (Use Postgres for search), a toast showing | 50 (the last is the toast's Dismiss) |
| a written row last (Use Postgres for search), the toast gone | 49 |
| a written row middle (Lost or stolen devices), a toast showing | 50 (the last is the toast's Dismiss) |
| a written row middle (Lost or stolen devices), the toast gone | 49 |
| a row whose write is out (Competitor teardown - Vantor) | 35 |

The other drawers that share the trap's helper, against `main`'s build at 390 px in Serenity and Graphite: Properties,
Comments and the sidebar sheet, 37 Tabs and 37 Shift+Tabs each, land on the same element at every step (an editable
area is told by its class: its text is CodeMirror's of the moment, the frontmatter drawn or its source).

The timing reruns. A timed replay is run again (twice at most) for one reason only: the page saw the press on the
other side of 400 ms than asked. Before an attempt can be put aside it must have written nothing wrong for the times the
page saw (no write where none may be, none to a row other than the one aimed at, never more than one); one that did fails
its case at once. Round 4 found the old helper putting aside a write to the wrong row (asked 450, seen 510) because its
count was right, then accepting a clean attempt at 455. Round 5 replaced the fixture that fed the helper that case:
both its times sat above 400 ms, so a helper blind to which row was written passed it too (see below). Every write the probe, the slow-write, re-read and under-the-finger cases, the idle minute
and the press after a scroll accept is also checked by the row it went to, not only by count. In the five runs, 0 timed replays were run again, each for a press seen on the other side of 400 ms.

| Build | Cases that fail |
|---|---|
| The watcher run whenever the phone Inbox is mounted (round 3) | 1: hidden behind a page it opened, it still runs a frame loop (61 a second) and all three observers. Closing the sheet, Home and 1280 px end it by unmounting it or by width. |
| `tabStops` as in round 3 (inert words counted) | 8: every round with a written or busy row, and round 4's own steps. |
| The sheet's trap without the toasts | 4: every round with a toast showing, and round 4's own steps. |

### When a press began, and every write told by its page (review round 5)

Round 5 found a tap that began 384 ms after the Search window closed reaching its handler at 402 ms and filing the
page: the gate took the handler's time. It now takes the `pointerdown` event's own `timeStamp`, and a change is
stamped when it happened (see rule 3). To prove it the run makes the page busy for 30 ms as the press begins (a window
listener that runs first and spins), so the Inbox's handler runs past 400 ms (run 5; all five runs alike):

| Change | Where | Press began | Its handler ran | Writes |
|---|---|---|---|---|
| An overlay over a File it taken away | list | 384 ms | 429 ms | none |
| An overlay over a File it taken away | list | 451 ms | 487 ms | one, to the page pressed |
| An overlay over a File it taken away | sheet | 384 ms | 421 ms | none |
| An overlay over a File it taken away | sheet | 455 ms | 499 ms | one, to the page pressed |
| The Search window closed (Escape) | list | 383 ms | 424 ms | none |
| The Search window closed (Escape) | list | 453 ms | 484 ms | one, to the page pressed |

The reviewer's own steps, the Search window closed with Escape and then a tap on the File it it uncovered, timed at
380, 385 and 390 ms and replayed 60 times with touch (20 each): the page saw the presses 383 to 398 ms after the window
closed, and none of the 60 wrote; none was run again.

With round 4's handler time put back (both gates), every busy-page press at 380 ms wrote (3 of 3, begun 383 to 386 ms),
and the Search-close tap wrote from 36 of the 49 presses seen under 400 ms in 60 replays at 380, 390 and 395 ms (8 of
20 at 380, 19 of 20 at 390): closing the Search window alone keeps the page busy enough to carry a press past the line.
The branch, on the same 60, wrote from none of its 55 presses seen under 400 ms. Asked at 395 the page saw 400 ms five
times, too close to tell apart from the line, so the replays above are asked at 380 to 390.

Every write the run causes is checked by the page it went to, setup presses included: the write held while its row is
tried, the Still accurate that sets off a re-read, the File it that raises a toast, the held File it of the busy row and
focus rounds, the written rows of the focus rounds, the tab switch's held write, and the sheet's real writes (one each,
to the row it was made on). The retry helper puts no attempt aside whose setup press wrote anything but its own page.
Its fixtures each isolate one rule; the first two were run against a validator blind to that rule, and each such
validator fails its own fixture only:

| Fixture (asked 350, the page saw 405, so a rerun is due) | The real validator | Blind to the page written | Blind to how many writes |
|---|---|---|---|
| One write, to another page, where one write to the aimed page is allowed | keeps it: the case fails | puts it aside and keeps a clean second attempt: the case passes | keeps it: the case fails |
| Two writes, both to the aimed page, where one is allowed | keeps it: the case fails | keeps it: the case fails | puts it aside and keeps a clean second attempt: the case passes |
| The replay wrote nothing, but its setup press wrote another page | keeps it | keeps it | keeps it |

Round 4's fixture (asked 450, seen 510, the wrong page) passed the page-blind validator, because a write at 510 ms was
allowed by count and both attempts sat on the same side of 400 ms, so nothing was put aside.

### A press lasts until its own click (review round 6)

Round 6 found a press that ended with no click staying "under way" and swallowing a later one: a held tap on the
page after `/review` crossed from 701 to 390 px, then `.click()` on Open sidebar 550 ms later (the page gate kept the
old press and ate the click; `main` delivers it); and a right-click on the File it the Search window uncovered, then
`.click()` on it (no write; Space wrote one). Both gates now take one rule from the model (rule 3): only a
primary-button `pointerdown` begins a press, and a click is the press's own only when its `detail` is above 0 and the
pointer it names, if any, is the press's. The page gate holds only the held press's own events. No timer: a press
whose click never comes ends at the next `pointerdown`, key or cancel, and judges nothing meanwhile, since any other
click is judged by no press.

| Case (row gate: Search closed in the list, an overlay taken away in the sheet) | List | Sheet |
|---|---|---|
| Right-click at 100 ms, then `.click()` at 150 (the review's steps) | one write, to that page | one write, to that page |
| A held tap at 100 ms, then `.click()`, Enter or Space at 150 | one write each | one write each |
| A held tap at 100 ms, then a second tap at 450 / at 250 | one write / none | one write / none |
| Right-click at 100 ms, then a tap at 450 / at 250 | one write / none | one write / none |
| A touch cancelled at 100 ms, then a tap at 450 / at 250 | one write / none | one write / none |

| Case (page gate: `/review` from 701 to 390 px; the sheet closed over a page) | List | Sheet |
|---|---|---|
| A held tap at 100 ms, then `.click()` on Open sidebar at 550 (the review's steps) | opens | opens |
| A held tap at 100 ms, then `.click()` or Enter on Open sidebar at 150 | opens | opens |
| A held tap at 100 ms, then a tap on Open sidebar at 450 / at 250 | opens / stays shut | opens / stays shut |

Every first tap was held (its `pointerdown` came back `defaultPrevented` from the page gate, or wrote nothing in the
row's). With the rule turned off (any click judged by the press under way, any button beginning one), 6 cases fail:
both reproductions in the list and the sheet, and the page gate's `.click()` right after a held tap. The others pass
either way: a key ends the press itself, and a second tap, a tap after a right-click or after a cancel is judged by its
own `pointerdown`. The resize source is now timed from the resize event's own `timeStamp`, the time the app stamps
(the review measured a write 392.1 ms after the script's listener and 401.9 ms after the app's stamp). The other timed
sources do not share a stamp with the app: the script marks the change with its own observer or as it makes it, and
the app with its own hit test, so the two can differ by up to a frame. Their presses are therefore asked well away
from the line (380 to 390 ms, and 450 ms), and a gap is floored, never rounded, before it is put on a side of it
(review round 7: 399.75 ms had read as 400).

### One press to a pointer (review round 7)

With the mouse held on File it inside the 400 ms, a finger touching the same button and then cancelled let the
mouse's click through: the gates kept one press, so the finger's replaced the mouse's and its cancel cleared it.
Both gates now keep a press for each pointer (`pressGate`: `pressed`, `ended(pointer)`, `holds(pointer)`, and `acts`
judging a click by the press of the pointer it names). A pointer's cancel or click ends only its own press; a key
no longer ends any (its click has `detail` 0 and is judged by none). In the page gate a held press whose click never
came is dropped at the next pointerdown once its pointer is up. Unit-tested in the model in both orders.

### A held press keeps the change it began under (review round 8)

Two more cases with a press held down. A mouse held inside the 400 ms made the page gate cancel a later finger's
`touchstart` and `touchend`, so that tap never became a click: the touch and mouse events that name no pointer are now
held only for a held press of their own kind. And a press held on a button Search had just uncovered was let through
once a toast was recorded 550 ms later, because recording it dropped every change older than 400 ms: changes of what
is drawn over the Inbox are now kept for 30 s (64 at most), and a press is still judged by when it began. Unit-tested
in the model; `main` sends both writes in the second case.

Review round 9 reached the same end with one mouse: a slow File it answered while a second press was held, and its
toast was recorded as 97 boxes, which pushed the Search change out of the 64 kept. Whether a press is held by what was
drawn over its point is now settled when the press begins and kept on the press, so nothing recorded while it stays
down can change it. Unit-tested with 200 boxes recorded during the hold.

### A held press and a later move (review round 10)

The other direction: a press that began 450 ms after the last move, held while a list re-read landed 550 ms later,
was dropped although the same button was still under the pointer, because the rule compared the press with the
newest move. A press is now judged by the moves of its own time (those stamped up to 50 ms after it began, for a late
stamp). A move stamped later, while it is held, does not cancel it when its click lands on the very button it began
on (compared by identity); on any other button it is held, and a press that began under 400 ms after a move stays
held whatever comes later. The page gate gives no targets and keeps the old reading. Unit-tested in the model.

Review round 11 found two edges of that. A press that began on a word muted by another row's open choices wrote when
that row was removed during the hold: a press now records what it began on only if that row's words could write
then, and one that began on nothing writable never writes. And 33 scripted resizes during one hold pushed the press's
own move out of the 32 remembered: each press now keeps the newest move of its own time, and whether a later one came,
on itself, so nothing stamped during a hold is forgotten.

Review round 12: the same with a button that was disabled when the press began (another Still accurate was in flight)
and enabled by the release. "Could write then" now also means the button itself was not disabled, not marked
`aria-disabled`, and not inside an inert part.

### Three more from the bot review of that commit

- Written rows went back in the order they were written, so filing B and then A above it drew A, C, B and moved the
  still-live C up. `placeSettled` now places each written row after the row it followed, whichever was written first.
- A re-read that gives an existing row a suggestion turns "Choose type" into "Change · File it" at the same height: a
  write word where the trigger's end was, and no row moved. A row's action words changing (any row but the one in hand)
  now restarts the 400 ms.
- The changes drawn over the Inbox were capped at 64, and one animated toast is more: a change under 400 ms old could
  fall off before a press began. The cap is now 4096.

The bot's fourth point, a layer that leaves during the person's own scroll, is the known gap listed below.

### Contrast

Read off the screenshot's pixels (2x): for each text run its own glyphs' box, the box's commonest pixel as the
background and the pixel that differs from it most as the ink; text 4.5:1, icons and the sheet's handle 3:1. Measured on
the full-screen list, a row open with a chip picked (the grey words included) and the sheet, light and dark.

| Lowest measured (text / icons / handle) | Light | Dark |
|---|---|---|
| `/review`, the full-screen list | 5.32 / 8.44 / — | 4.69 / 9.04 / — |
| A row open, a chip picked, the other rows' words grey | 4.87 / 7.73 / — | 4.69 / 8.04 / — |
| The sheet over a page | 4.71 / 8.44 / 3.63 | 5.49 / 9.04 / 3.48 |
| A row whose write is out: its name, reason and time (its words inert) | 6.67 / — / — | 6.42 / — / — |

The grey of a write word that waits is the quiet ink (between the tertiary and secondary greys), so it reads at 4.5:1
or more although it does nothing. A chip's outline is not in the pixel run (it is the outline, not the words, that
marks a chip): worked out from the tokens it is 3.7:1 light and 3.4:1 dark on the open row's fill, 3.2:1 dark where
that row is also the open page's row (review round 1 read 3.21:1 off the pixels there), 4.0 and 3.8 on the paper. It
passes 3:1 and is left as it is. The handle measures the same from the tokens (3.62 and 3.49).

### Known gaps

- A toast's Dismiss pressed from the keyboard leaves focus on the page's body until the next Tab or Shift+Tab, which
  brings it back to the sheet's first or last stop.
- On `main` too, not this PR: `LiveNote.tsx` pushes comment ranges into the editor from a React effect (line 372), and
  once in five runs (review round 4, run 3, the probe's dark full-screen list) that landed while CodeMirror was
  mid-update: "Calls to EditorView.update are not allowed while an update is in progress". A follow-up, outside the
  Inbox.
- On `main` too: the second tap of a double tap on a toast's Dismiss reaches what was under the toast. In the phone
  Inbox that is a row's name or time (it opens the page); the probe measured no write from it, here or on `main`.
- A press made on purpose under 400 ms after the rows moved (a row opened or closed, a re-read, another tab), or the
  sheet came or went, does nothing (rule 3); the next one acts. The probe found every press asked at 450 ms or later
  acted on its first activation.
- A re-read that changes a page out of view also holds presses for 400 ms when the browser's scroll anchoring keeps
  the rows in view still (see Decisions).
- The visual viewport alone changing (an on-screen keyboard that does not resize the window, as on iOS and in Chrome
  by default) is compared but was not driven: headless Chromium has no on-screen keyboard, and
  `Emulation.setVisibleSize` does not change `visualViewport`. The window shrinking under the keyboard (a page that
  asks to be resized) is driven, as finding 1's resize.
- Browser zoom (Ctrl or ⌘ and +) was not driven; zooming the page's CSS stands in (every box moves, no resize event).
- What lies over the write words is looked at only at points of an 8 px grid inside them: a layer smaller than that
  can sit between points. A layer that leaves while the person is scrolling the list is not compared (the look after
  their scroll only replaces the last one).
- Cost: while the phone Inbox is on screen, every frame reads two boxes and the viewport; the write words are
  hit-tested (about 3 µs a point, under a millisecond a look) only when something outside the Inbox changed or is
  animating, and at each press.
- A click with `detail` above 0 that names no pointer and has no `pointerdown` of its own (a script's synthetic
  `MouseEvent`; assistive technology that reports one, which was not checked) is judged by the last press when that
  press's own click never came, until the next `pointerdown`, key or cancel ends it.
- A press is judged by its `pointerdown`'s own `timeStamp`, so a busy main thread that delivers it late changes nothing
  (review round 5). A browser that stamped the event when it delivered it, not when the finger came down, would be
  judged by that. Chromium uses the time the system gave the input; WebKit was not checked. A row's height change is stamped when the
  `ResizeObserver` reports it, in the frame that lays it out: the frame's own time stamp can come before the change
  that caused it, so it is not used. That stamp is up to a frame late, which only holds a press longer.
- Only Chromium's touch emulation was driven: not Safari or WebKit, a real phone, VoiceOver or TalkBack, or a long press.

### Proof (built, demo workspace, headless Chromium at 2x)

`app/apps/desktop/scripts/web-e2e-inbox-phone-serenity.mjs` (2,899 checks, run three times back to back in review round 6,
and its 2,849 of round 5 five times: every run passed every check, every count was the same each time and no timed
press was run again for the run's own lag. In review round 4 run 3 failed only its last check, a page error from `LiveNote.tsx`'s comment placement, which
this PR does not touch: see Known gaps). Against a build of `main`: Serenity at 701 and
1280 px, light and dark, and Graphite and Paper & Ink at 390 and 1280, the Inbox on `/review`, beside a page and the
whole screen, element for element. Before each read both sides park the pointer off the page and wait until hover and
transitions are still (`still`): review round 2's one failed run read a Paper & Ink File it as hovered on one side
only, because the pointer was parked on it and with touch the browser takes hover back to the last finger about 145 ms
after a move and hands it on again at the next layout change; traced on both builds, every time. `web-e2e-list-serenity.mjs` keeps proving the
desktop column and the page lists at phone width. Its Serenity phone Inbox comparisons with `main` (the Inbox element
for element, Escape in a row menu, a menu pick and File it) moved to this run, where they compare what the gestures
end in, since Serenity's phone rows have no menus; for the configurations this PR leaves as `main`'s, Graphite at 390
with touch and 699 with a mouse and Paper & Ink at 390, it still compares Escape and its focus return, a menu pick's
and File it's request and toast with `main` (review round 1: the first trim dropped those too). At 700 px its held-Tab
check opens the phone row's own "Publish this version?". `web-e2e-inbox.mjs`, `web-e2e-review.mjs` and
`web-e2e-row-menu.mjs` pass unchanged.

Side by side, whole screen: the picked board beside the built sheet, and the option A mockup beside the built open row:

![Option 3 beside the built sheet, 390 light](./proof/sxs-phone-inbox-sheet-390-light.png)

![Option A beside the built open row, 390 light](./proof/sxs-phone-inbox-row-390-light.png)

| | Light | Dark |
|---|---|---|
| `/review`, the full-screen list | ![](./proof/phone-inbox-review-390-light.png) | ![](./proof/phone-inbox-review-390-dark.png) |
| A row open, a chip picked | ![](./proof/phone-inbox-picked-390-light.png) | ![](./proof/phone-inbox-picked-390-dark.png) |
| The sheet over a page | ![](./proof/phone-inbox-sheet-390-light.png) | ![](./proof/phone-inbox-sheet-390-dark.png) |
| A row filed in the sheet, in place | ![](./proof/phone-inbox-sheet-filed-390-light.png) | |

## Picked for later PRs

The owner's other picks, kept here so the later PRs have their approval on file:

- **Home (PR 2)**: option A on the desktop, option B below 700 px.
  ![Home options](./pr2-options-light.png) ![Home options at 390](./pr2-options-390-light.png)
- **Verified page (PR 3)**: option C. Just "By <owner> · ✓ Verified" under the title, no banner; the dates go in
  the tooltip.
  ![Verified page options](./pr3-r2-verified-light.png)
- **Ask (PR 3)**: option B's quiet drawer. Its sources are one folded "N sources" line that opens to the page
  names as links. No numbers and no source names inside the answer text, and no revision ids.
- **Phone row actions (PR 3c)**: option A, "Opens inside the row"
  ([phone-row-actions-options.html](./phone-row-actions-options.html)).
- **List column**: "Quiet column", option 2, but keeping the row icons; on phones, the "Peek sheet", option 3.
  ![List column, option 2](./list-panel-option2-light.png) ![List column, option 3](./list-panel-option3-light.png)
  ![List column on phones](./list-panel-phone-light.png)
