# Database pages

The owner picked **option A, "Database is a page type, views as tabs"**: "+ New" offers Page or Database. A
database page holds rows, and each row is a normal page you can open. Tabs switch List, Table and Board. It
is the table and board from the earlier List · Table · Board switch, moved onto a page instead of the notes
column. Agents make and fill one over MCP.

One thing in the drawing can be read two ways, and it went to the owner as a question: what the rows are.
This build takes the first reading, **"Pages of one type"**: a database shows every page of the type it
names (the Projects tracker shows the pages whose type is Project), wherever those pages live. The other
reading, pages kept inside the database, is not built.

## How it works

- **A database is an ordinary page.** It has a name, a place, sharing, history and a description like any
  page. What makes it a database is a few lines in the page's own settings (its frontmatter): which type of
  page its rows are, which tab it opens on, which properties it shows, what a board groups by and how it
  sorts. Nothing is stored anywhere else, so the page's `.md` file, an agent and every app agree.
- **Rows are pages.** The database holds no rows of its own. Each row is a normal page with its own
  permissions, history and approval, and a person only ever sees the rows they can already open. A database
  grants nothing.
- **The page**: a quiet "Database page" line over the name, the description under it, then the tabs **List**,
  **Table** and **Board**, then one row of tools: **Filter**, **Sort**, **Properties** (on a board, **Group
  by**) and **+ New**.
  - **Table**: Name, then the properties as columns. A click on a column heading sorts by it. A row opens
    its page. "+ New row (a new page)" sits under the last row.
  - **Board**: one lane per value of a property (Status in the demo), with a count. Dragging a card to
    another lane changes that page's property, and so does the keyboard (`[` and `]`). Each lane has its
    own "+ New", which makes a page already in that lane.
  - **List**: one line per page, its name and up to three values.
  - **Filter** narrows the rows shown to the ones that contain what you type.
  - **+ New** makes an ordinary page of the database's type, beside the other rows (or beside the database
    when it has none yet), with the type's properties ready to fill in, and opens it.
- **What you click is yours.** Changing the tab, the sort, the properties or the grouping changes it for you,
  on this device, and never edits the page. When your look differs from the page's, two quiet links show up
  beside "+ New": **Reset** (back to how the database opens for everyone) and, for people who can edit the
  page, **Save for everyone** (make this how it opens for everyone, one change to the page).
- **New** in the sidebar is one "+" with two items, **Page** and **Database**. Database opens a small window:
  a name, and "Rows are pages of type" (a type the workspace has, or a new one you name). The database is
  made in the space you are in and opens.
- A database with no type yet shows a small card to people who can edit it: pick the type its rows are.
- Database pages never show in the Inbox's To sort: a database has no type of its own and is not waiting to
  be filed.
- Below 700 px the tabs and tools stack, "+ New" sits at the end of the tabs, a table scrolls sideways
  inside the page, and a board shows one lane at a time, picked by a row of chips (a long press on a card
  moves it).

## What an agent can do

- `create_database`: make a database page at a path, over a type, with the tab it opens on, its properties,
  its grouping, its sort and a description.
- `update_database`: change any of those on an existing database page. It touches only the settings named
  and refuses a page that is not a database.
- `set_page_property`: set or clear one property of a page. That is a board's card move and a table's cell.
- Rows are ordinary pages: `create_note` adds one, and `query_knowledge` filtered on the type finds them.

All three follow the same rules as an agent's other edits: the token must be able to edit there, and a page
already at the path is never overwritten.

Every decision is in the pure, tested `app/apps/desktop/src/web/databaseModel.ts` (reading the settings off
the page, the one edit a save makes, a person's own look, which columns and sorts are offered);
`DatabasePage.tsx` holds the view, the setup card and the New database window, and `ListViews.tsx` draws the
table and the board. On the server the settings are `app/apps/server/src/knowledge/database-page.ts`. Browser
proof: `app/apps/desktop/scripts/web-e2e-database.mjs` (demo seed, at 1440, 1280 and 390 px). Server proof:
`app/apps/server/tests/database-page.test.ts`.

## Mockups

- [mockup-optA-table.png](mockup-optA-table.png): the picked option A, Table tab, drawn at 1440 px.
- [mockup-optA-board.png](mockup-optA-board.png): the same database, Board tab.

There is no phone drawing.

## Side by side

Built screenshots are from the real built web app (`pnpm run build:web`, served by the server) on the demo
seed, signed in as the demo owner. Every one passed the shared layout check. The demo's "Projects tracker"
lives in Engineering and shows the workspace's twelve project pages (nine with an owner, a due date and a
tag, three from Sales with no due date), so it has more rows than the drawing's six.

| Screen | Side by side |
|---|---|
| Table, 1440 px (the drawing's width) | [sxs-table-1440.png](sxs-table-1440.png) |
| Board, 1440 px | [sxs-board-1440.png](sxs-board-1440.png) |
| Table, 1280 px | [sxs-table-1280.png](sxs-table-1280.png) |
| Board, 1280 px | [sxs-board-1280.png](sxs-board-1280.png) |
| Table, 390 px | [sxs-table-390.png](sxs-table-390.png) |
| Board, 390 px | [sxs-board-390.png](sxs-board-390.png) |

More built screens: [List](built-list-1440.png), [the Sort menu](built-sort-menu-1440.png),
[the Properties menu](built-properties-menu-1440.png), [New: Page or Database](built-new-menu-1440.png),
[the New database window](built-new-database-1440.png), [a database over Meetings](built-over-meetings-1440.png),
[a database with no rows yet](built-empty-1440.png), [the setup card](built-setup-1440.png),
[dark mode](built-board-dark-1280.png), [New with the slim sidebar](built-slim-bar-new-menu-1280.png),
[a member who can only read it](built-reader-1280.png), [List at 390 px](built-list-390.png).

## Parity list

**Built as drawn**

- "+ New" offers Page or Database.
- A database is a page: its path and name in the top bar, "Database page" over the name, the description.
- Tabs List, Table and Board, the open one underlined.
- Filter, "Sort: Due", Properties, and on the board "Group by: Status".
- Table: Name, Status, Owner, Due, Tags; status pills, owner with initials, dates, tag chips; "+ New row (a
  new page)".
- Board: lanes from Status with a count, cards with name, owner and due date, "+ New" in each lane, and a
  card move changes that page's status.
- Each row is its own page and opens on a click.
- Agents make and fill one over MCP.

**Different from the drawing, on purpose**

- **"+ New" is a soft button**, not solid black: buttons in Noam are never solid black (a later rule).
- **The sidebar** is the current one (no counts on rows, no Views, Folders or Archive), not the older one in
  the drawing. The drawing marks Projects in the sidebar; an open database marks nothing there, since it is
  a page and not the Projects list.
- **Reset and Save for everyone** are not in the drawing. They show only when your look differs from the
  page's (the built Board shot has them because the page opens on Table).
- **Rows carry each page's own icon** in its colour, where the drawing has a plain page icon.
- **Tag chips are soft tinted**, like every list, where the drawing outlines them.
- **The board has "+ Add a status"** after the last lane, kept from the earlier board.
- **A board card shows no review mark** ("Overdue" and the like). Next to a due date it read as the project
  being late.
- **The name has no icon beside it** while the page's icon is the table a database starts with: "Database
  page" above already carries it. An icon someone picks shows beside the name as on any page.
- There is a little more room above and below the description than in the drawing.

**Not built**

- **"+ Add view"**: more named views of one database. A database has its three tabs and one saved look.
- **A rule-based Filter** (Status is Blocked, and so on). Filter is a text box over the rows shown.
- **Rows kept inside the database** (the other reading of the drawing). A row lives wherever its page lives.
- **A Databases group in the sidebar.** A database is found like any page: its place, search, a star.
- **Editing a cell in the table.** A value is changed on the row's own page, or by a card move on the board.
- Team, Verified and Updated columns from the earlier table are not offered as columns.

**Known gaps**

- Rows are read again when pages are added, moved or removed. Your own card move shows at once; someone
  else's change to a property shows the next time the database loads its rows.
- An agent's `query_knowledge` finds rows by the `type:` a page says. A page that a set-up type files by its
  properties alone is a row on screen but is not found that way (a saved filter on the type finds it).
- Hiding every property and then "Save for everyone" brings the default properties back: a database cannot
  be saved with Name alone.
- A property that is itself called `name` or `updated` cannot be kept as the sort, saved for everyone or
  your own after a reload: those two words mean the page's name and when it last changed.
- A database's own settings, and the `noam_kind` line of any page, are not listed under Properties on the
  web. They are still in the page's YAML.
- Inside a knowledge base, the Published side of a database page shows its description only; the rows show
  on the Draft side.
- Rows are loaded 200 at a time (Load more), and Filter and Sort work over the rows loaded.
- Until someone picks its properties, a database shows the set-up type's own (the first six), or for a type
  nobody set up, the first few its rows carry.
