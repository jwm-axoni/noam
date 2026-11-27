# List header: option A, one View menu

The owner picked **Option A: one "View" menu in the list header.** The header above a type, a team, All notes
or My notes is the list's name and count, then four small controls: the sort in use (a click opens the menu),
search, **View** and **+**. View opens one menu with three parts: *Group by* (None, Date updated, Tag, Status,
Owner), *Sort by* (Last updated, Title A to Z, Date created) and *Show on each row* (Tags, Status, Preview
text, Owner, then the page properties the list's pages have). The choice is remembered per list, on the device (`noam.web.listView.<vaultId>.<listKey>`).

This replaces the List · Table · Board switch that sat in the same header. The column lists pages and nothing
else; tables and boards move to a database page (picked separately, not built yet). Their code is parked in
`app/apps/desktop/src/web/PropertyViewsPanel.tsx` (with `ListViews.tsx` and `viewsModel.ts`), mounted nowhere.

After the pick the owner asked for clean outline icons instead of emoji, so a row draws the page's own outline
icon in its chosen colour (`noam_icon: lucide:<id>`, `noam_icon_color`), or a plain page outline (also for an
icon name the app does not know). An emoji icon is never drawn in the list.

The data is `GET /api/vaults/:id/notes-list`, which gains `sort=created`, `sort=name` and, on every row, `createdAt`, `tags`
(the frontmatter `tags`, read the same way as the `/tags` route and the desktop index, at most 8) and `icon`. Grouping, search and what a row shows happen in the browser
over the rows already loaded (a grouped list asks for 200 at a time instead of 50). Nothing but the sort
reaches the server.

Every on-screen decision is in the pure `app/apps/desktop/src/web/listViewModel.ts` (tests:
`src/web/__tests__/listViewModel.test.ts`). The component is `src/web/NoteListColumn.tsx`. Browser proof:
`app/apps/desktop/scripts/web-e2e-list-header.mjs` (demo seed).

## Mockups

| Mockup | What it shows |
|---|---|
| [mockup-optA-view-menu.png](mockup-optA-view-menu.png) | Picked. Policies with the View menu open, grouped by date |
| [mockup-optA-grouped-by-tag.png](mockup-optA-grouped-by-tag.png) | Picked, second state: grouped by tag, sorted by title, tags and preview text off |
| [mockup-optB-chip-row.png](mockup-optB-chip-row.png) | Not picked: a row of chips under the header |

## Side by side

Built screenshots are from the real built web app (`pnpm run build:web`, served by the server with
`WEB_APP_DIR=dist-web`) on the demo seed, signed in as the demo owner. Every one passed the shared layout
check. The mockups were drawn at 1440 px, the built shots are at 1280 px and 390 px.

| | |
|---|---|
| View menu, 1280 px | [sxs-view-menu-1280.png](sxs-view-menu-1280.png) |
| Grouped by tag, 1280 px | [sxs-grouped-by-tag-1280.png](sxs-grouped-by-tag-1280.png) |
| View menu, 390 px | [sxs-view-menu-390.png](sxs-view-menu-390.png) |
| Grouped by tag, 390 px | [sxs-grouped-by-tag-390.png](sxs-grouped-by-tag-390.png) |

Other built states: [built-header-1280.png](built-header-1280.png) and
[built-header-390.png](built-header-390.png) (the default list),
[built-all-notes-1280.png](built-all-notes-1280.png) (a 6,056-page list),
[built-my-notes-1280.png](built-my-notes-1280.png) (inside the My notes space),
[built-grouped-by-status-1280.png](built-grouped-by-status-1280.png),
[built-search-1280.png](built-search-1280.png),
[built-view-menu-dark-1280.png](built-view-menu-dark-1280.png),
[built-view-menu-properties-1280.png](built-view-menu-properties-1280.png) (a page property switched on) and
[built-row-properties-1280.png](built-row-properties-1280.png) (two properties on each row).

## Parity list

| Mockup element | State |
|---|---|
| List name and page count | Built. The desktop column is 340 px, so there the count is the total alone ("10", "6,056") with the full line ("10 pages", "50 of 6,056 pages") as its tooltip; the full line shows where the column is wider than 380 px (a phone). Inside a team or My notes the second line ("My notes · 3 pages") cuts with an ellipsis before it can run under the tools |
| Sort in use beside the count ("Updated", "Title", "Created"), opens the menu | Built, with a two-arrow sort mark rather than the mockup's "↓" |
| Sort direction (the mockup's "newest first ⇅") | Not built: each sort has one direction (newest first, or A to Z). The row says "newest first" as plain text |
| Search (title, preview text and tags; every word must match) | Built. It searches the pages loaded so far; when none of them match and more are waiting, it says so and offers Load more |
| View button and its one menu | Built |
| Group by: None, Date updated, Tag, Status, Owner | Built. Date groups are Today, Yesterday, This week, This month, Earlier (the mockup's "Last week" is "This week", meaning the last 7 days) |
| Group headings with a count, a click folds the group | Built, on a slightly darker band than the mockup drew |
| A page with two tags shows under both; biggest tag first; "No tag" last | Built |
| Sort by: Last updated, Title A to Z, Date created | Built. A to Z is by the name each row shows (the file's name, upper and lower case together), asked of the server as `sort=name` |
| Show on each row: Tags, Status, Preview text, Owner | Built. Owner starts on (the mockup drew it off) because every row already showed its owner |
| Page properties on each row | Extra, asked for after the pick: under those four, View lists the properties this list's pages carry (status, due, owner…; eight at most, the usual ones first, never the type or the tags), each with a switch. A property that is on shows on every row that has it as a quiet chip ("due 2026-12-08"), before the team and the tags, on the row's one line: two chips, the rest behind "+N". Six can be on at once. Not in the knowledge base list, whose rows carry no properties yet |
| "+" new page in the header | Built. A type's page starts with that type and goes where that type's pages live; from All notes or My notes it goes where New note would put it (the space's folder, My notes, or the root in the company space), never somewhere guessed from the rows on screen. It waits until the list has loaded |
| Keyboard | The menu takes focus when it opens, Arrow keys, Home and End walk it, Esc hands focus back to the button that opened it |
| Row: icon, title, verified shield, preview, status pill, tags, "2h ago · Owner" | Built |
| Row icons | Changed after the pick: clean outline icons in a chosen colour, never emoji (the owner's later call). A page without its own icon gets the plain page outline |
| Choice remembered per list | Built (device-local) |
| 390 px: the same header and menu | Built |
| Dark mode | Built |
| A close × in the header | Extra, not in the mockup: closes the list as before |
| Footer "Open 7 · Archived 2" | Deferred. Pages have no archived state yet, so there is nothing to count |
| Right-click menu on a row | Built in its own change: see `docs/design/row-menu/` |
| The type's default icon and colour for pages without their own | Deferred to the sidebar and types work |
| A picker to change a page's icon and colour | Deferred to the sidebar and icons work (today the keys are set in the page's properties source or by an agent's `edit_note`) |
| The mockup's sidebar (Views, Archive, Folders rows) | Not built on purpose: the owner dropped Views and Archive and asked for a quieter sidebar, drawn separately |
| Status wording | The rows keep the app's existing pills (Approved, Stale, Needs review, Draft); the mockup wrote "Verified" |
| Known limits | Search and grouping work over the pages loaded so far (50, or 200 when grouped), and search also matches preview text that a row is not showing. A folded group can hide the open page. Tags and icon are read from the first 8,000 characters of a page |
| Agent tools | None new. Sort, tags and icon are on the same `notes-list` route agents' people use; the view choice is a per-device display setting with nothing to store on the server |
