# Open a folder on this Mac

Picked options **A + C together** (2026-11-30): on the Mac app's new screens, a
folder anywhere on the Mac can be opened in Noam with no server. Two ways in:

- **A**: the Folders "+" is a small menu, New folder ("In this workspace,
  synced") or Open a folder on this Mac… ("Stays on this Mac, nothing is
  uploaded"), and the band lists the folders opened before under ON THIS MAC.
- **C**: a folder button by the person's name at the foot of the sidebar opens
  "Folders on this Mac" (the recents, with where each one is) and Open a folder….

Both are Mac only. A browser tab never shows them (the browser's folder access
works in Chromium alone and is unreliable, so the web is left out on purpose).

| Picked mockup | Built |
|---|---|
| `open-folder-optA-1-folders-plus-menu.png` | `built-optA-0-on-this-mac.png`, `built-optA-1-folders-plus-menu.png` |
| `open-folder-optC-1-folder-button-by-name.png` | `built-optC-1-folder-button-menu.png` |
| `open-folder-all-2-opened-folder-mixed-files.png` | `built-all-2-opened-folder-pdf.png`, `built-all-3-word-card.png`, `built-all-4-page-editing.png` |

Built shots come from `app/apps/desktop/scripts/web-e2e-open-folder.mjs` (a
browser stand-in for the Mac app on the demo seed, which also plays Rust for one
folder, so no traffic lights are drawn).

## What a file does in an opened folder

| File | What happens |
|---|---|
| Markdown, `.html` | Opens in the editor and saves straight into its own file |
| `.txt`, `.mdx`, `.markdown` | Shown read only as text, as the classic app does |
| PDF, images, audio, video, CSV, JSON | Previews inside Noam, read only, with Open in Preview (or its app) and Reveal in Finder |
| Word, Excel, PowerPoint, Google Docs/Sheets/Slides shortcuts | Listed with a tag, and a card that opens them in their own app (Google ones in the browser) |
| Anything else | Not listed; counted under the tree ("2 files Noam can't show here (archive.zip, data.sqlite). They stay untouched in Finder.") |

Noam never changes, moves or deletes a file that is not a page.

## Parity

Built as drawn:
- The "+" menu with its two two-line items; the ON THIS MAC list in the band
  (laptop icons, never the workspace's own folder).
- The folder button by the name, its menu opening upward: FOLDERS ON THIS MAC,
  each recent with its `~/…` path, a rule, Open a folder….
- The opened folder: laptop mark, the folder's name, "On this Mac", a menu and
  a "+"; Search this folder; the tree with a type tag on each row that is not a
  page (PDF, DOCX, GOOGLE SHEET, PNG); the hidden-file line; the person at the
  foot. A PDF has a top bar with its name, a Read only chip, Open in Preview and
  Reveal in Finder. A Word file shows the "Contract.docx" card with Open in Word
  and Reveal in Finder.

Added beyond the drawing:
- The folder's menu (the chevron) says "Back to your workspace", lists the other
  recents and Open a folder….
- Picking a workspace's own folder is refused in plain words ("That's the folder
  for a workspace. Its pages are already under Folders."), because opening it
  here would edit it with sync off.
- An open folder survives a reload; one that is gone falls back to the workspace.
- A page's top bar says "Saves to this file" and has Reveal in Finder.

Not built (follow-ups):
- Connect a GitHub repo… in the same menu.
- Opening a folder while signed out from the sign-in card (option B's signed-out
  entry was not picked).
- Searching inside files (the box filters names in the folders already open).
- Copying an opened folder into a workspace (that is import, post-v1), and Ask
  over a local folder.
