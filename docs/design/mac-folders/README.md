# Mac app Folders

Picked option **A, "A Folders section in the sidebar"** (2026-11-28). The Mac
sidebar is the web sidebar plus one band, Folders, right under Filters and
before Starred. A browser tab never draws it.

| Picked mockup | Built |
|---|---|
| `mac-folders-optA-1-sidebar-section.png` | `built-optA-1-sidebar-section.png` |
| (right-click state, described on the card) | `built-optA-2-folder-menu.png` |
| (not drawn) | `built-optA-3-not-on-this-mac.png`, `built-optA-4-dark.png` |

Built shots come from `app/apps/desktop/scripts/web-e2e-mac-folders.mjs` (a
browser stand-in for the Mac app on the demo seed, so no traffic lights are
drawn and the workspace is "Demo Vault", not the drawing's "Demo Team").

## Parity

Built as drawn:
- A FOLDERS head with a caret and a "+" (New folder at the top), then one line
  saying where the workspace lives on this Mac (`~/Noam/<name>`), then the
  workspace's folders as a tree, alphabetical with numbers in order.
- A folder opens and folds with its caret; a click fills the middle list with
  its pages, titled with the folder's name and its count, like a type or a filter.
- Right-click a folder: New page, New folder, Rename, Reveal in Finder.

Added beyond the drawing:
- The menu also opens from the keyboard (Shift+F10 or the menu key); arrow keys
  open and fold a folder.
- New folder and Rename open a small window; a name Finder can't hold, or one a
  sibling already has, is refused in the window with nothing sent. The server's
  refusals (only owners and admins add folders at the top, a frozen root, no
  write access) are put in plain words.
- The open list follows a rename, and a reload keeps the folder's list open with
  its parents unfolded. A folder that is gone falls back to All notes.
- The slim bar (collapsed sidebar) lists the top folders in its one menu.
- With no folder bound on this Mac the line says "Not saved on this Mac yet" and
  Reveal in Finder is off.
- Dark mode.

Different from the drawing:
- The line says "On this Mac", not "Synced", with a quiet cloud-off icon. Saving
  to `.md` files is its own change (Save Mac notes to disk); until it lands, the
  Mac shell only knows which folder the classic app bound to the workspace, so
  claiming Synced would be false. It switches to "Synced" with a green check once
  that host reports `ready`.
- The demo sidebar is longer than the drawing's, so the band sits below the fold
  and the sidebar scrolls to it.
- Folders show in the company space only. A team space or My notes keeps the
  lists it can scope (a folder list there reads as All notes).
- My notes folders are not in the tree (the server's folder list leaves them out
  for this view, and My notes has its own row).
