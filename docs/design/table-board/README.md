# Table and board views: option A

> **Moved.** The owner later moved tables and boards out of the list header and into a database page type
> (`docs/design/database/`); the header is now `docs/design/list-header/`. The table and the board drawn here
> live on in the database page (`app/apps/desktop/src/web/DatabasePage.tsx`, `ListViews.tsx`), and the browser
> proof `web-e2e-views.mjs` was retired with the switch. Everything below describes the build as it first shipped.

The owner picked **Option A: a List · Table · Board switch in the middle list.** The header above a type, a
team or My notes gets the switch. Table and Board take the whole width beside the sidebar (the note opens when
you click a row or a card, and the list goes back to its narrow form). The pick is remembered per list, on
the device (`noam.web.view.<vaultId>.<listKey>`).

The data is `GET /api/vaults/:id/notes-list?properties=1`: each row also carries its flat frontmatter
(`properties`, minus `noam_*`), whether the caller may change it (`canEdit`, `effectivePermission`) and, while
the live text is the approved text, `approvedAt`. A board move is one
`PUT /api/notes/:docId/property { key, value, expectedRevision? }`: a minimal span edit of that one line of
the page's Markdown through the doc writer, so the `.md`, every open editor and every agent see the same
value (`app/apps/server/src/knowledge/frontmatter-set.ts`). A shape it can't change safely (a list, a block
scalar, a duplicate key) is refused and the page is left byte for byte as it was.

Every on-screen decision is in the pure `app/apps/desktop/src/web/viewsModel.ts` (tests:
`src/web/__tests__/viewsModel.test.ts`). The components are `src/web/ListViews.tsx` and `NoteListColumn` in
`src/web/WebSidebar.tsx`.

## Mockups (picked)

| Mockup | What it shows |
|---|---|
| [mockup-optA-table.png](mockup-optA-table.png) | Projects as a table: Name, Status, Owner, Team, Due, Verified, Updated |
| [mockup-optA-board.png](mockup-optA-board.png) | The same list as a board grouped by Status, with an overdue card and "+ Add a status" |
| [mockup-optA-phone.png](mockup-optA-phone.png) | The board at phone width: status chips and one lane |

## Side by side

Built screenshots are from the real built web app (`pnpm run build:web`, served by the server with
`WEB_APP_DIR=dist-web`) on the demo seed, signed in as the demo owner, by
`app/apps/desktop/scripts/web-e2e-views.mjs`. Every one passed the shared layout check. The mockups were drawn
at 1440 px, the built shots are at 1280 px.

| | |
|---|---|
| Table, 1280 px | [sxs-table-1280.png](sxs-table-1280.png) |
| Board, 1280 px | [sxs-board-1280.png](sxs-board-1280.png) |
| Board, 390 px | [sxs-board-390.png](sxs-board-390.png) |

Other built states: [built-table-390.png](built-table-390.png) (the table scrolls inside itself),
[built-move-sheet-390.png](built-move-sheet-390.png) (long-press → Move to…),
[built-new-page-1280.png](built-new-page-1280.png) (a page made from a lane's "+ New").

## Parity list

| Element | State |
|---|---|
| List · Table · Board switch in the list header (icons only in the narrow list and on a phone) | Built |
| Title + "9 pages · type: project" / "· grouped by Status" | Built |
| Filter (narrows on the name and every value), Columns (pick property columns), "+ New page" | Built |
| Table columns Name ↑, Status pill, Owner avatar + name, Team tag, Due ("Dec 12"), Verified ("Verified · Nov 20" / "Review overdue"), Updated | Built |
| Sortable headers (empty cells last), "+ New page" row | Built |
| Board lanes in workflow order with counts, cards with title, owner, due and an Overdue badge | Built |
| "+ New" per lane (the page starts with the list's type and that lane's value) | Built |
| "+ Add a status" (an empty lane to drop into) | Built |
| Drag a card to a lane, `[` / `]` or Shift+Arrow on a focused card | Built |
| A page you can only read shows a padlock and won't move | Built |
| Group by (any single-valued property with a few values) | Built, as a label beside a select rather than one "Group by: Status" button |
| Phone: status chips, one lane, long-press → Move to… | Built; the hint reads "Long-press a card to move it." (there is no swipe between lanes) |
| The selected list highlighted in the sidebar | Built (Home is no longer highlighted while a table or board covers it) |
| A close × in the wide header | Extra, not in the mockup: closes the list like the narrow list's × |
| Group by keeps its key while cards move, even when only one page still carries it | Built |
| Known limits | A frontmatter block over 32 KB reads as no properties; past 20 un-indexed notes on one page (a fresh import) cards wait for the index; a property value of 200+ characters is never a lane |
| A folder as a list (the mockup's "a folder gets the switch") | Deferred: the sidebar has no folder list yet, only type, team, All notes and My notes |
| Projects across several teams (the mockup's Ops / IT / Sales tags) | Data only: the demo's projects all live in Engineering |
