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
