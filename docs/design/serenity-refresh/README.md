# Serenity & Trustworthy Source

The owner picked the **Serenity & Trustworthy Source** refresh, and picked it as the **new default palette**
(option B: default from the first PR, not opt-in). It pairs a light mode, **Morning Paper**, with a dark mode,
**Obsidian Studio**. Graphite and every other palette stay in Appearance and work as before.

## The look

- **Frosted chrome, opaque paper.** The peripheral chrome (sidebar, top bar, right rail and drawer, menus, the
  search palette, popovers and dialogs) is translucent "glass": `--glass-surface` with a
  `blur(--glass-blur) saturate(185%)` backdrop and a light specular rim (`--glass-border`). The writing canvas,
  the editor, cards, tables and diff surfaces stay **100% opaque**, so long reading stays calm and crisp.
- **Morning Paper** (light): a warm alabaster app background (`#f5f2ec`) around an opaque paper sheet
  (`#fcfbf8`), obsidian ink (`#19171c`), whisper hairlines.
- **Obsidian Studio** (dark): an obsidian shell (`#141317`) around a soft charcoal sheet (`#1c1b20`), warm
  off-white ink (`#f3f0ea`).
- **Verified is sapphire, always.** `--verified-ink` is `#1f63d6` light / `#7fa9f2` dark, never green.
- **Noam Violet is for Ask and links.** `#6542a2` light / `#a78bfa` dark marks Ask, Peekaboo, wikilinks and
  quiet highlights; it never floods the chrome. The active sidebar row is an elevated ink pill
  (`--bg-active` + `--shadow-pill`), not a violet fill.
- Unchanged: the 8-colour colourblind-safe presence palette, focus rings, the bundled fonts, every shortcut,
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
   layer scoped to `[data-theme-preset="serenity"]`. No layout or behaviour changes.
2. **Workspace Home**: the welcome card with the Ask bar, elevated Featured cards with a Verified pill, the
   News list and the Find your way tiles.
3. **Verified page, Ask rail and Inbox**: the Verified lock banner, property pills, the frosted drawer and
   rail, and the Inbox list and cards.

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
