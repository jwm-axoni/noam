# Sidebar v2, the knowledge base front page and outline icons

Three drawings the owner approved together (2026-11-27), built as one change:

- **The sidebar** ("build it as drawn"): Home, Inbox, Knowledge base, All notes and My notes in the top band,
  then Types as the only list of places. Knowledge base is one row, never a tree or a dropdown. There is no
  Views section, no Archive row and no Folders band on the web. Folders still exist underneath (paths, sharing,
  Move to…, the knowledge base's sections); they are just not a thing people browse.
- **The knowledge base front page** (option B, "Wiki front page"): the Knowledge base row opens a front page
  for the space you are in: its name, a search box, one card per section with its top pages and "See all",
  and what was verified lately. "See all" or a page opens the list beside the page, grouped by section
  (option A's list).
- **Outline icons** ("outline icons with a color you pick"): every page shows one clean outline icon in one
  color. A page starts with its type's icon and color (all Policies blue, Meetings amber, Projects purple).
  "Change icon" in the row menu, or a click on the icon beside the page's name, opens a picker: the
  drawing's 24 icons first and about 120 more by subject, "Find an icon…" over the whole library, seven colors. No emojis, no photos.

Two smaller asks came with it and are in this change: list rows keep their tags on **one line** (two soft
tinted chips, the rest behind "+N"), and the preview is two lines at most.

## How sections work

A section is the first folder under the knowledge base. `Knowledge base/HR/Sick days.md` is in HR; a page right
under `Knowledge base/` is in **General**. Cards are ordered biggest first, General last. A card lists the
section's four most recently verified pages. A page gets its section when it is published to the knowledge
base or moved (Move to…); an agent moves it with `move_note`.

## What an agent can do

| On screen | Agent tool |
|---|---|
| Change icon | `set_page_icon` (new with this change): an icon name and a color, or `null` to go back to the type's icon |
| Read the knowledge base by section | `list_knowledge_base` (pages come back with their paths, so the section is the first folder) |
| Put a page in a section | `move_note` |
| New page in the knowledge base | `create_note` in the knowledge base's folder |
| Set up a knowledge base | none yet; it is `POST /api/vaults/:vaultId/knowledge-base` for owners and admins |

`PUT /api/notes/:docId/icon` is the same change over HTTP. Both write the page's own frontmatter
(`noam_icon: lucide:<name>`, `noam_icon_color`), so the icon travels with the page.

Every on-screen decision is in pure, tested models: `sidebarModel.ts`, `spacesModel.ts`, `kbHomeModel.ts`,
`iconModel.ts`, `pageFaceModel.ts`, `listViewModel.ts` (under `app/apps/desktop/src/web/`). Server proof:
`app/apps/server/tests/note-icon.test.ts`, `knowledge-base.test.ts`, `sidebar-lists.test.ts`. Browser proof:
`app/apps/desktop/scripts/web-e2e-sidebar-v2.mjs` (demo seed, 82 checks at 1280 and 390 px).

## Mockups

- [mockup-sidebar-what-i-heard.png](mockup-sidebar-what-i-heard.png): the sidebar and a list with outline icons
- [mockup-sidebar-team-space.png](mockup-sidebar-team-space.png): the same sidebar inside a team space
- [mockup-icons-picker.png](mockup-icons-picker.png): the icon picker
- [mockup-optB-wiki-front-page.png](mockup-optB-wiki-front-page.png): the picked front page (option B)
- [mockup-optA-list.png](mockup-optA-list.png): the list "See all" opens (option A's list)

All are drawn at 1440 px. There is no phone drawing.

## Side by side

Built screenshots are from the real built web app (`pnpm run build:web`, served by the server) on the demo
seed, signed in as the demo owner. Every one passed the shared layout check. The demo workspace is named
"Demo Vault" where the drawings say "Demo Team", and its pages have different names from the drawings' (see
the parity list).

| | |
|---|---|
| Front page, 1280 px | [sxs-kb-home-1280.png](sxs-kb-home-1280.png) |
| "See all": the list by section, 1280 px | [sxs-kb-list-1280.png](sxs-kb-list-1280.png) |
| Sidebar, outline icons and one-line tags, 1280 px | [sxs-list-chips-1280.png](sxs-list-chips-1280.png) |
| Icon picker, 1280 px | [sxs-icon-picker-1280.png](sxs-icon-picker-1280.png) |
| Team space, 1280 px (the drawing shows the team's list; the built screen is the front page the Knowledge base row now opens) | [sxs-kb-home-team-1280.png](sxs-kb-home-team-1280.png) |
| Sidebar, 390 px | [sxs-sidebar-390.png](sxs-sidebar-390.png) |
| Front page, 390 px | [sxs-kb-home-390.png](sxs-kb-home-390.png) |
| List by section, 390 px | [sxs-kb-list-390.png](sxs-kb-list-390.png) |
| Icon picker, 390 px (a bottom sheet) | [sxs-icon-picker-390.png](sxs-icon-picker-390.png) |

Other built states: [built-kb-search-1280.png](built-kb-search-1280.png) (the search box at work),
[built-kb-home-dark-1280.png](built-kb-home-dark-1280.png),
[built-icon-picker-dark-1280.png](built-icon-picker-dark-1280.png) (the picker in dark mode, icons in their dark shades),
[built-kb-home-empty-1280.png](built-kb-home-empty-1280.png) (a workspace with no knowledge base yet).

## Parity list

### Sidebar

| Mockup element | State |
|---|---|
| Top band: Home, Inbox, Knowledge base, All notes, My notes | Built, in that order, each count a pill |
| Knowledge base is one row, no tree or dropdown | Built. Its pill is the number of pages you can read there |
| No Views section, no Archive row, no Folders band | Built: none of them is drawn. The folder tree and its folder actions are gone from the web sidebar |
| TYPES, open, as the only list of places | Built. It starts open; a click folds it and is remembered on this device |
| Type rows in the type's color with an outline icon | Built: Policies blue, Projects purple, Meetings amber, People teal, Decisions pink, Docs and Guides gray |
| STARRED and AUTOMATIONS as folded groups | Built. Starred now starts folded, as drawn (it used to start open) |
| Agents and Sources groups | Not in the drawing; kept, folded, because they already existed and nobody asked to drop them |
| "+" on the TYPES head | Deferred to the page types work (required properties per type), which is what adding a type means |
| Same sidebar inside a team space | Built: Home, Inbox, Knowledge base (the team's own), All notes, Types. My notes has no Knowledge base row |
| The order of sections | The drawing's order, for everyone. A section order someone saved earlier is no longer followed; what they hid stays hidden |

### Knowledge base front page

| Mockup element | State |
|---|---|
| "<Space> knowledge base" with the book mark | Built |
| "The company wiki. Every page here is verified by its owner. 24 pages, 3 sections." | Built ("This team's wiki…" in a team space) |
| "Search or ask the knowledge base…" | Search is built: pages whose name, preview, section or tags hold every word you type (the start of a page, not its whole text), Enter opens the first. **Ask is deferred**: the Ask cannot be limited to the knowledge base yet and does not reach published pages for readers, so the box says "Search the knowledge base…" and does not pretend to ask |
| One card per section: icon, name, "N pages" | Built. Biggest section first, General last |
| Four pages per card, each with its icon and a verified shield | Built: the four most recently verified |
| "See all N" | Built: opens the list beside the section's newest page, scrolled to that section |
| RECENTLY VERIFIED, three pages with "2h ago" | Built |
| "+ New page" in the top bar | Built, for people who write drafts there. The page lands in the knowledge base's folder |
| Section icons | Guessed from the section's name (HR people, Finance receipt, IT & Security lock, else a book). A section has no icon of its own yet |
| A workspace with no knowledge base | Extra, not in the drawing: owners and admins get "Set up the knowledge base"; everyone else a plain line |
| Add or rename a section | Not built. It needs its own drawing ("+ Add section", for people who manage the knowledge base) |
| Phone | No drawing. Built: the cards stack in one column |
| Dark mode | Built |

### The list "See all" opens

| Mockup element | State |
|---|---|
| "Knowledge base", "24 pages", the Section sort, search, View, "+" | Built. In the 340 px column the name is kept whole, the count is the number alone and the sort is its icon (tooltip "Arranged by Section"); the drawing's column is wider and shows the words |
| Groups per section with a count (HR 8, FINANCE 6…) | Built, in the cards' order. A group heading folds |
| Calm rows: icon, name, shield, two-line preview, time bottom right | Built. Tags, status and owner are off in this list until you turn them on in View |
| Green verified shield | Built, and the same green in every list now |
| The open page's row highlighted, the Knowledge base row active | Built |
| "Open 24 / Archived 3" at the foot | Not built. Pages have no archived state (the owner dropped Archive) |
| A close button on the list | Extra, not in the drawing: it already existed on every list |

### Outline icons and the picker

| Mockup element | State |
|---|---|
| One outline icon per page, in one color | Built in list rows, front page cards, and beside the open page's name |
| A page starts with its type's icon and color | Built, with nothing written to the page: the type's icon is drawn until the page gets its own |
| Change icon from the row menu | Built. A click on the icon beside the page's name opens the same picker |
| "Find an icon…" | Built, over the whole outline library (96 results at most, the listed icons first) |
| 24 icons in three rows | Built, the drawing's set in the drawing's order, as what the picker opens on |
| More icons | Extra, asked for after the drawing: about 120 more under the 24, by subject (Pages, People, Planning, Money and rules, Tech, Data and ideas, Places and things). The list scrolls inside the picker, so the search box and the colors stay put |
| Seven colors | Built: blue, green, purple, amber, teal, pink, gray. Each has a shade for light surfaces and a lighter one for dark surfaces, so an icon reads in dark mode and on every theme |
| "New pages start with their type's icon and color." | Built |
| "Use the type's icon" | Extra, not in the drawing: the way back to the type's icon |
| No emojis, no photos | Built. A page that already carries an emoji icon draws its type's icon instead |
| Phone | No drawing. Built as a bottom sheet |

### List rows

| Asked for | State |
|---|---|
| Tags on one line, never wrapping | Built: two chips, the rest behind "+N" with their names in its tooltip |
| Soft tinted chips with a small icon, no outline | Built |
| Preview two lines at most, time on the bottom row | Built |
| A verified row | Shows the shield and no second "Approved" label, as drawn. Needs review, Stale and Draft still get their word |
| The drawing's quiet "• Needs review" text | Kept as the existing tinted pill; restyling it is a separate small change |

## Known gaps

- The demo data's page names differ from the drawings' ("Working from home" where the drawing says "Remote
  work"), because the demo workspace already had pages with those names outside the knowledge base. The
  section sizes are 10, 8 and 6 where the drawings say 8, 6 and 10.
- The knowledge base list sorts in the browser over all of its pages (one read). That is fine for hundreds of
  pages; a knowledge base with many thousands would want paging.
- "Date created" in the knowledge base list sorts like "Last updated": the knowledge base read carries no
  created date.
- A person who had hidden or reordered sidebar sections keeps what they hid, and loses their order.
- A page of another space's knowledge base opened through a link still brings that knowledge base's list
  with it, under the name "Knowledge base".
- An icon picked on a row shows at once and stays; a change someone else makes to the same page's icon shows
  on that row when the list is read again (another list, a reload), not live. A front page card of a page
  that is open in an editor can show the old icon until the knowledge base is next read.
- A page whose text starts with a byte-order mark, or whose properties block closes with `...`, takes an icon
  the rows then do not draw (the writer and the reader disagree on those two shapes).
- Changing a verified page's icon edits its text, so the page reads as a draft until it is verified again,
  like a cover does.
- The older base browser script `scripts/web-e2e.mjs` still clicks rows of the folder tree. It was not updated
  here.
