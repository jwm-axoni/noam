# Page covers: option A

The owner picked **Option A: a full-width banner.** The cover runs edge to edge across the note column,
220 px tall, right under the top bar. Hovering it shows Change cover, Reposition and Remove, centred near its
bottom edge. Change cover opens a small window with three tabs: Gallery (colors, gradients, patterns and the
covers already uploaded in this vault), Upload and Link. Below 700 px the three buttons become one "Cover"
button, and the window becomes a bottom sheet. A page with no cover shows a quiet "Add cover" above the title,
and only to people who can edit it.

A cover lives in the page, in the frontmatter the desktop app and the server's public page already read
(`app/apps/desktop/src/lib/presentation/types.ts` `PRESENTATION_KEYS`):

```yaml
noam_presentation_version: 1
noam_cover: "preset:sand"                 # a built-in cover, or
noam_cover: attachments/cover-ab12.jpg    # an image in the vault's attachments
noam_cover_y: 40                          # vertical position 0–100, absent = 50
```

So the `.md` file, MCP `read_note` and every client agree, and an agent can set a cover with an ordinary
`edit_note`. A web URL is never loaded: the Link tab has the server store its own copy first
(`POST /api/vaults/:id/blobs/import-url`, SSRF-guarded), and an unknown preset or a path outside
`attachments/` draws no cover at all. Every write is the desktop's minimal span edit
(`planPresentationPatch`), applied to the live editor as ONE transaction, so it reaches the Y.Text, the `.md`,
the index and Yjs undo exactly like typing. Ctrl+Z takes a cover change back. YAML Noam won't rewrite
(nested maps) is refused in plain words and left alone. The `noam_*` keys never show in the web's
Properties row (`NoteHeaderOptions.hiddenKeys`).

The built-in covers are one catalog, `@noam/contracts/covers`, plain CSS backgrounds drawn in-house (no
stock photos, no outside host, nothing to license). The web, the desktop editor and the public page all draw
from it. The desktop's original four (`linen`, `graphite`, `moss`, `dusk`) are still drawn wherever a page
stores them, but the web gallery offers only the mockup's set. Uploaded covers are named
`attachments/cover-<hash>.<ext>`, which is how "Used in this vault" finds them again from the caller's own
blob list.

Every decision is in the pure `app/apps/desktop/src/web/coverModel.ts` (tests:
`src/web/__tests__/coverModel.test.ts`). The component is `src/web/PageCover.tsx`, wired in
`src/web/LiveNote.tsx`; the upload helper is `uploadCoverImage` in `src/web/blobAssets.ts`.

## Mockups (picked)

| Mockup | What it shows |
|---|---|
| [mockup-optA-banner.png](mockup-optA-banner.png) | The banner with the hover buttons |
| [mockup-optA-change.png](mockup-optA-change.png) | Change cover: the Gallery tab |
| [mockup-empty.png](mockup-empty.png) | A page with no cover: Add cover above the title (shared by all options) |
| [mockup-phone.png](mockup-phone.png) | 390 px, all three options side by side (A is the left one) |

## Built screenshots

Taken from the real built web app (`pnpm run build:web`, served by the server with `WEB_APP_DIR=dist-web`)
against the demo seed (`pnpm run seed:demo:reset` on a scratch database), signed in as the demo owner unless
noted. The seed gives seven showcase notes a cover: presets, plus three original drawings in
`app/apps/server/scripts/demo/assets/` made for the demo. Every screenshot passed the shared layout check
(`app/apps/desktop/scripts/web-e2e-layout.mjs`).

| State | 1280 px | 390 px |
|---|---|---|
| Image cover, hover buttons | [built-image-1280.png](built-image-1280.png) | [built-390.png](built-390.png) |
| Change cover: Gallery | [built-gallery-1280.png](built-gallery-1280.png) | [built-sheet-390.png](built-sheet-390.png) |
| Gallery in dark mode | [built-gallery-dark-1280.png](built-gallery-dark-1280.png) | |
| Upload tab | [built-upload-1280.png](built-upload-1280.png) | |
| A link the server won't fetch, refused in plain words | [built-link-refused-1280.png](built-link-refused-1280.png) | |
| Reposition (drag, then Save position) | [built-reposition-1280.png](built-reposition-1280.png) | |
| No cover: Add cover | [built-empty-1280.png](built-empty-1280.png) | |
| A reader with view access: banner, no buttons | [built-reader-1280.png](built-reader-1280.png) | |

`app/apps/desktop/scripts/web-e2e-cover.mjs` drives all of it and reads every write back from the server
(the owner's Markdown export): the banner's size and place, choosing a preset and a vault cover, a drag and
Save position, an upload (stored as `attachments/cover-<hash>.png`), refusals of a non-image, a non-web link
and a private-address link, Remove, Add cover, Ctrl+Z, a view-only reader, the public link drawing the same
preset, and the bottom sheet at 390 px.

## Parity list

Every element of the mockups, and whether it is built.

| # | Mockup element | Status |
|---|---|---|
| 1 | Banner edge to edge across the page column, under the top bar | Built (checked in the browser run: left edge, width and top) |
| 2 | 220 px tall | Built, at 1280 and 390 px. The desktop's `noam_cover_height` is not used on the web |
| 3 | Hover buttons Change cover · Reposition · Remove, centred near the bottom | Built. Reposition shows only for image covers (a preset has nothing to move) |
| 4 | Change cover button turns dark while its window is open | Built |
| 5 | Window under the buttons, left-aligned with Change cover | Built; kept on screen, scrolls inside itself when the window is short |
| 6 | Tabs Gallery / Upload / Link, Remove on the right | Built |
| 7 | Colors: 8 round swatches | Built |
| 8 | Gradients: 6 labelled tiles, the current one outlined | Built. The first tile is named "Sunrise" (same colours as the mockup's "Dusk"), because `dusk` is already the id of one of the desktop's original covers |
| 9 | Patterns: Dots, Lines, Grid, Rings | Built |
| 10 | Used in this vault: thumbnails of covers already uploaded | Built: uploaded covers the reader may load, at most 4. A cover added by Link is stored under the server's import name, so it does not show here |
| 11 | Footer "Saved in the page as `cover: gradient/sand`" | Built with the real key: `noam_cover: preset:sand` (the desktop's existing contract) |
| 12 | Upload: drop zone or "choose a file", JPG/PNG/WebP/GIF up to 10 MB | Built, with plain-word refusals (not an image, empty, over 10 MB) |
| 13 | "Or paste a link" with Use image, "Noam keeps its own copy" | Built (on the Upload tab and alone on the Link tab) |
| 14 | Reposition: drag the image, Save position | Built, with Cancel, the hint, and arrow keys / Enter / Escape |
| 15 | No cover: a quiet "Add cover" above the title, editors only | Built: shows on hover at desktop width, always at phone width, never for a reader |
| 16 | Phone: one "Cover" button, the window as a bottom sheet | Built; the sheet also holds Reposition and Remove cover |
| 17 | The page below the banner unchanged (title, badge, properties) | Built: the `noam_*` keys stay out of Properties |

Known gaps: the cover's description (`noam_cover_alt`) is read and used as the banner's accessible name (and
dropped when a different cover is chosen), but the web has no field to set it yet; the web gallery doesn't offer
the desktop's four original covers (pages that use them still draw them); the web has no page-icon control, so
`noam_icon` is editable only in the YAML source there; Remove keeps the `noam_presentation_version` line; and the
web draws a `noam_cover` with no version line while the public page, like before, needs one.
