# List header: option A, one View menu

The owner picked **Option A: one "View" menu in the list header.** The header above a type, a team, All notes
or My notes is the list's name and count, then four small controls: the sort in use (a click opens the menu),
search, **View** and **+**. View opens one menu with three parts: *Group by* (None, Date updated, Tag, Status,
Owner), *Sort by* (Last updated, Title A to Z, Date created) and *Show on each row* (Tags, Status, Preview
text, Owner). The choice is remembered per list, on the device (`noam.web.listView.<vaultId>.<listKey>`).

This replaces the List · Table · Board switch that sat in the same header. The column lists pages and nothing
else; tables and boards move to a database page (picked separately, not built yet). Their code is parked in
`app/apps/desktop/src/web/PropertyViewsPanel.tsx` (with `ListViews.tsx` and `viewsModel.ts`), mounted nowhere.

After the pick the owner asked for clean outline icons instead of emoji, so a row draws the page's own outline
icon in its chosen colour (`noam_icon: lucide:<id>`, `noam_icon_color`), or a plain page outline. An emoji icon
is never drawn in the list.

The data is `GET /api/vaults/:id/notes-list`, which gains `sort=created` and, on every row, `createdAt`, `tags`
(the frontmatter `tags`, at most 8) and `icon`. Grouping, search and what a row shows happen in the browser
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
[built-grouped-by-status-1280.png](built-grouped-by-status-1280.png),
[built-search-1280.png](built-search-1280.png),
[built-view-menu-dark-1280.png](built-view-menu-dark-1280.png).

## Parity list

| Mockup element | State |
|---|---|
| List name and page count | Built. In a column 380 px or narrower the count is the number alone ("10"), with "10 pages" as its tooltip, so the name never cuts off |
| Sort in use beside the count ("Updated", "Title", "Created"), opens the menu | Built |
| Search (title, preview text and tags; every word must match) | Built. It searches the pages loaded so far; when none of them match and more are waiting, it says so and offers Load more |
| View button and its one menu | Built |
| Group by: None, Date updated, Tag, Status, Owner | Built. Date groups are Today, Yesterday, This week, This month, Earlier (the mockup's "Last week" is "This week", meaning the last 7 days) |
| Group headings with a count, a click folds the group | Built |
| A page with two tags shows under both; biggest tag first; "No tag" last | Built |
| Sort by: Last updated, Title A to Z, Date created | Built |
| Show on each row: Tags, Status, Preview text, Owner | Built. Owner starts on (the mockup drew it off) because every row already showed its owner |
| "+" new page in the header | Built (the page starts with the list's type) |
| Row: icon, title, verified shield, preview, status pill, tags, "2h ago · Owner" | Built |
| Row icons | Changed after the pick: clean outline icons in a chosen colour, never emoji (the owner's later call). A page without its own icon gets the plain page outline |
| Choice remembered per list | Built (device-local) |
| 390 px: the same header and menu | Built |
| Dark mode | Built |
| A close × in the header | Extra, not in the mockup: closes the list as before |
| Footer "Open 7 · Archived 2" | Deferred. Pages have no archived state yet, so there is nothing to count |
| Right-click menu on a row | Deferred to its own change, with the matching agent tools |
| The type's default icon and colour for pages without their own | Deferred to the sidebar and types work |
| A picker to change a page's icon and colour | Deferred to the sidebar and icons work (today the keys are set in the page's properties source or by an agent's `edit_note`) |
| The mockup's sidebar (Views, Archive, Folders rows) | Not built on purpose: the owner dropped Views and Archive and asked for a quieter sidebar, drawn separately |
| Status wording | The rows keep the app's existing pills (Approved, Stale, Needs review, Draft); the mockup wrote "Verified" |
| Agent tools | None new. Sort, tags and icon are on the same `notes-list` route agents' people use; the view choice is a per-device display setting with nothing to store on the server |
