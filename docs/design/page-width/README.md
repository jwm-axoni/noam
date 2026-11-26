# Page width: option A

The owner picked **Option A: a width button in the top bar.** A ↔ button sits right before the ⋯ menu on
every note. One click flips the text between the normal reading column (660 px) and full width; the
button shows pressed while full width is on, and its tooltip says what a click will do ("Use full width" /
"Use normal width"). It is one personal setting that every page follows, so it sticks until it is flipped
back. The same choice is under **Your settings › Appearance › Page width** (Normal / Full width).

Full width uses the desktop editor's existing rule: the text column takes the pane but never more than 88%
of it (`--editor-pad-x` in `app/apps/desktop/src/styles/tokens.css`), so a margin always stays and a narrow
pane (the Comments drawer open) falls back to the editor gutters. The cover banner already spans the note
column, so it is unchanged. Tables keep the width of their content.

The setting is device-local, like the theme: `localStorage["noam.web.pageWidth"]` = `normal` | `full`
(anything else reads as normal; denied storage keeps the choice for the tab only; another tab's change is
followed through the `storage` event). It describes how this browser draws a page, not what a page
contains, so nothing is written to the note or the server.

Code: `app/apps/desktop/src/web/pageWidth.ts` (the setting and the pure helpers, tests in
`src/web/__tests__/pageWidth.test.ts`), the `width` slot of `NoteTopBar` (`src/web/WebChrome.tsx`),
`LiveNote.tsx` (`--editor-measure`), and `PageWidthChoice` in `MySettingsPage.tsx`. Browser proof:
`app/apps/desktop/scripts/web-e2e-width.mjs` (demo seed).

## Mockups

- `mockup-optA.png`: the picked option, full width on, button pressed with its tooltip.
- `mockup-settings.png`: Page width under Your settings › Appearance (shared by all options).
- `mockup-phone.png`: 390 px, no control.
- `mockup-optB.png`, `mockup-optC.png`: the options not picked (a per-page switch in the ⋯ menu; a hover
  handle by the text).

## Built (real app on the demo seed)

- `built-normal-1280.png`, `built-full-1280.png`, `built-full-dark-1280.png`
- `built-full-comments-1280.png`: full width with the Comments drawer open
- `built-settings-1280.png`, `built-settings-390.png`, `built-390.png`
- Side by side with the picked mockup: `side-full-1280.png`, `side-settings-1280.png`, `side-390.png`

## Parity list

| Mockup element | State |
| --- | --- |
| ↔ button right before the ⋯ menu, pressed look while full width is on | Built |
| Tooltip "Use normal width" / "Use full width" | Built, as the browser's own tooltip (`title`), like the star beside the path, not the mockup's dark bubble |
| Full width text on every page, sticks until flipped back | Built (device-local) |
| Cover banner edge to edge in both widths | Built (unchanged) |
| Your settings › Appearance › Page width: Normal / Full width cards with a small preview | Built; the chosen card uses the Appearance cards' existing dark outline rather than the mockup's blue one, so the three groups on that card match |
| 390 px: no control, text fills the screen | Built |

Nothing deferred or missing.
