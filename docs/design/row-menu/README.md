# Row menu: right-click a page in the list

The picked list header mockup (option A, `docs/design/list-header/`) also drew a right-click menu on a row of
the middle list. This is that menu, mapped to the web: a right-click (or the keyboard's menu key, or Shift+F10)
on a row opens it at the pointer; on a phone a press held for half a second opens the same actions as a bottom
sheet. The row the menu is for stays highlighted while it is open, and the note already open beside the list
stays where it is.

Nine actions are built: **Open in new tab**, **Add to Starred / Remove from Starred**, **Rename**,
**Change icon**, **Duplicate**, **Move to…**, **Copy link**, **Export…** and **Delete**. Rename, Move to and
Delete each open a small window; Delete asks first. Change icon opens the icon picker (it came with the
sidebar and icons work, `docs/design/sidebar-v2/`). The menu adds no permission of its own: each action is a route the person's
session already has, so when the server refuses (a page you can read but not change, a name that is taken) the
window says why in plain words and nothing changes.

Duplicate is new on the server: `POST /api/notes/:docId/duplicate` makes a new page beside the original, named
"<name> copy" (then "copy 2", "copy 3"…), with the same text. It needs read access to the original and the
right to add pages to its folder. The copy is its own page: no approval, comments or shares come with it.
A copy is never easier to read than the page. Almost everything that decides who reads a page sits on its
folder, which the copy shares. The one thing on the page itself, "Private" (or a block on one person), is
carried over: the copy is private the same way and opens for whoever made it.

## What an agent can do

Every action that changes something has an agent tool, so an agent can make the same change over MCP:

| Menu action | Agent tool |
|---|---|
| Rename | `move_note` (a new name in the same folder) |
| Change icon | `set_page_icon` (an icon name and a colour, or `null` to go back to the type's icon) |
| Move to… | `move_note` |
| Duplicate | `duplicate_note` (new with this change). It refuses a page that is itself Private, because an agent's create cannot keep the copy private; that copy is made in the app |
| Delete | `delete_note` |
| Export… | none: an agent reads the page with `read_note` |
| Add to / Remove from Starred | none. A star is one person's own sidebar pin (`PUT /api/orgs/:orgId/sidebar-prefs`), not something an agent sets for them |

Every on-screen decision is in the pure `app/apps/desktop/src/web/rowMenuModel.ts` (tests:
`src/web/__tests__/rowMenuModel.test.ts`). The components are in `src/web/RowMenu.tsx`. Server proof:
`app/apps/server/tests/note-duplicate.test.ts`. Browser proof:
`app/apps/desktop/scripts/web-e2e-row-menu.mjs` (demo seed).

## Mockup

[mockup-optA-right-click.png](mockup-optA-right-click.png): the picked header mockup's right-click state,
drawn at 1440 px. There is no phone drawing of this menu.

## Side by side

Built screenshots are from the real built web app (`pnpm run build:web`, served by the server with
`WEB_APP_DIR=dist-web`) on the demo seed, signed in as the demo owner. Every one passed the shared layout check.

| | |
|---|---|
| Menu open, 1280 px | [sxs-menu-1280.png](sxs-menu-1280.png) |
| Menu open, 390 px (the mockup has no phone state, so the built sheet sits beside the mockup's list column) | [sxs-menu-390.png](sxs-menu-390.png) |

Other built states: [built-rename-1280.png](built-rename-1280.png),
[built-move-1280.png](built-move-1280.png), [built-delete-1280.png](built-delete-1280.png),
[built-menu-dark-1280.png](built-menu-dark-1280.png), [built-rename-390.png](built-rename-390.png).

## Parity list

| Mockup element | State |
|---|---|
| Right-click a row opens a menu at the pointer | Built. It is pulled back inside the window near the right or bottom edge |
| Open in new tab | Built |
| Show related pages | Added later with relationships (`docs/design/relationships/`): it opens the page with its Properties panel open |
| Add to Starred | Built, and it reads "Remove from Starred" on a starred page. Same star as the note's top bar |
| Rename | Built: a small window with the name selected. A name with a slash, an empty name or a name already in the folder is refused in place |
| Duplicate | Built: the copy lands beside the original and opens |
| Move to… | Built: a window listing the folders this person sees, with a search box when there are more than eight |
| Copy link | Built |
| Export as PDF or Markdown | Built as "Export…", which opens the existing Export window (Markdown, Word, PDF) |
| Delete, in red, last | Built, behind a confirm ("Delete page" / Cancel) |
| Icons beside each action | Built, as outline icons |
| Keyboard | Built: the menu key or Shift+F10 on a focused row opens it; arrows, Home and End walk it; Esc closes and hands focus back to the row |
| Phone | Not in the mockup; the owner approved it as built (2026-11-27): press and hold a row for a bottom sheet with the same actions, named after the page. A short tap still opens the page |
| Dark mode | Built |
| Shortcut hints on the right (⌘⇧O, ⌘D, F2…) | Not built. The browser owns most of those keys, and a hint that does nothing would mislead |
| Send back to Inbox (unsorted) | Deferred to the Inbox work, which is where "unsorted" comes from |
| Change icon | Built with the sidebar and icons work: it opens the icon picker (`docs/design/sidebar-v2/`) |
| Show related pages | Deferred to the relationships work |
| Archive | Not built. The owner dropped Archive from the sidebar, and pages have no archived state |

## Known gaps

- Rename and Move to are offered on every row; a page this person may not change is refused by the server and
  the window says so, rather than the menu hiding the action up front.
- A deleted page has no Undo in the browser. It is the same soft delete the desktop's sidebar makes.
- Duplicate copies the page's text only. Attachments it links to are shared with the original, not copied.
- A copy of a read-only (locked) page is an ordinary page its maker can edit. The lock caps editing and hides
  nothing, so the same people read both.
- People a Private page was shared with by name are not carried to the copy: it starts private to its maker.
