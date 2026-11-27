# Saved filters

The owner asked for saved lists of pages ("HR policies to review", "My drafts") and was clear about two
things: they are called **Filters**, never views, and **the top of the list stays clean** ("less is more").
Two rounds were drawn (2026-11-27) and the owner picked:

- **Option C, "New filter window"**: a Filters group in the sidebar with a "+" on its head. "+" opens a
  small window: a name, the rules a page must meet, how many pages match, Cancel and Save filter.
- **Option C, "Inside the View menu"**: nothing new in the list's header. On a saved filter, the View menu
  that is already there starts with a Filter part that says what is on, with "Edit filter…".

## How it works

- **A filter is each person's own.** Nobody else sees it, and it is a way of looking, never a permission:
  a filter only ever lists pages the person can already read. It is saved on the server, so it follows the
  person to every device.
- **The sidebar's Filters group** sits right under Types and starts open. One row per filter, in the order
  they were made, with no numbers. The group shows even with no filter yet, since its "+" is where the
  first one is made. It shows in every space, and inside a team or My notes a filter lists only that
  space's pages.
- **A rule** is three picks: what to look at, how it compares, and a value.

  | Looks at | Compares | Values |
  |---|---|---|
  | Type | is, is not | the types your pages have |
  | Team | is, is not | the teams your pages belong to (the team a list row shows) |
  | Tag | is, is not | the tags your pages carry |
  | Status | is, is not | Needs review, Stale, Draft, Approved (the same four the list groups by) |
  | Owner | is, is not | Me, or anyone who wrote a page you can read |
  | Updated | in the last | 7 days, 30 days, 90 days |

  A page must meet **every** rule. One to eight rules. "+ Add a rule" adds the next thing not used yet.
- **"N pages match"** is the server's own count for those rules in the space you are in, so it is the
  number the list will show.
- **Saving** a new filter opens it as the list. A name is needed, 60 characters at most, and not one you
  already use (refused in the window, nothing sent).
- **On a filter's list**, the header is the same as every other list's: name, count, sort, search, View,
  "+". The View menu starts with **Filter**: one line per rule ("Type is **Policy**"), then
  **Edit filter…**, which opens the same window on that filter.
- **Delete** is in the Edit window: a quiet link, then "Delete this filter? No page is changed." The list
  falls back to All notes.
- The slim sidebar lists the filters in its one menu, after Types, with "New filter".
- Below 700 px the window fits the screen and each rule's value drops to its own line.

## What an agent can do

Everything the window does, as the person:

- `list_filters`: the person's filters, each rule in plain words, and what a rule may name.
- `save_filter`: make one, or change one by its id. Teams and people can be given by name.
- `delete_filter`.
- `list_notes` takes a `filterId` and returns only the pages that filter lists.

They work with a person's own token, or an agent token that person made **for the whole workspace**. A
filter's name and rules are that person's words about everything they can open, so an agent token limited
to some folders or pages gets no filters at all, and a read-only token can read them but change none. A
service identity has no person, so it has no filters. A team or a person is named in a rule only while the
pages the token reads still show that name. The types and tags an agent is offered to pick from leave out
managed pages (teams and people do not: which team a page belongs to is not its text), and asking for the
pages of a filter counts as reading them, as a search does, including a managed page a "Type is not" or
"Tag is not" rule left out because it has that type or tag.

Every decision is in the pure, tested `app/apps/desktop/src/web/filtersModel.ts` (the rule rows, what each
select offers, the name check, the match line, the rule's words); `Filters.tsx` holds the window. On the
server the rules are checked and applied in `app/apps/server/src/filters/`. Browser proof:
`app/apps/desktop/scripts/web-e2e-filters.mjs` (demo seed, 58 checks at 1440, 1280 and 390 px). Server
proof: `app/apps/server/tests/saved-filters.test.ts`.

## Mockups

- [mockup-optC-new-filter-window.png](mockup-optC-new-filter-window.png): the picked New filter window
- [mockup-optC-inside-the-view-menu.png](mockup-optC-inside-the-view-menu.png): the picked option C, inside
  the View menu
- [mockup-optA-button-small-card.png](mockup-optA-button-small-card.png): option A, a Filter button that
  opens a small card (not picked)
- [mockup-optB-button-unfolds-a-line.png](mockup-optB-button-unfolds-a-line.png): option B, a Filter button
  that unfolds a line (not picked)

All are drawn at 1440 px. There is no phone drawing.

## Side by side

Built screenshots are from the real built web app (`pnpm run build:web`, served by the server) on the demo
seed, signed in as the demo owner. Every one passed the shared layout check. The demo workspace is named
"Demo Vault" where the drawings say "Demo Team", its pages differ from the drawings', and its HR policies
have gone **stale** rather than "needs review", so the demo's third rule reads "Status is Stale".

| Screen | Side by side |
|---|---|
| The New filter window, 1440 px (the drawing's width) | [sxs-new-window-1440.png](sxs-new-window-1440.png) |
| A filter's list with the View menu open, 1440 px | [sxs-view-menu-1440.png](sxs-view-menu-1440.png) |
| The New filter window, 1280 px | [sxs-new-window-1280.png](sxs-new-window-1280.png) |
| A filter's list with the View menu open, 1280 px | [sxs-view-menu-1280.png](sxs-view-menu-1280.png) |
| 390 px, the window | [sxs-new-window-390.png](sxs-new-window-390.png) |
| 390 px, the View menu | [sxs-view-menu-390.png](sxs-view-menu-390.png) |
| 390 px, the sidebar sheet | [sxs-sidebar-390.png](sxs-sidebar-390.png) |

More built screens: [Edit filter](built-edit-window-1440.png), [dark mode](built-edit-window-dark-1440.png),
[the slim sidebar's menu](built-slim-bar-1440.png), [another member, who has none of the owner's
filters](built-member-1280.png).

## Parity list

**Built as drawn**

- The Filters group under Types, before Starred: caret, "+" on the head, a row per filter with the
  filter icon, no numbers.
- The New filter window: Name with the filter icon, "Show pages where", rule rows of three selects and
  an ×, "+ Add a rule", "N pages match", Cancel and Save filter (soft tint).
- The list's header with nothing added.
- The View menu's Filter part: a line per rule with the value in bold, "Edit filter…", then Group by,
  Sort by and Show on each row as before.

**Added, not in the drawing**

- An **Updated** rule ("in the last 7, 30 or 90 days"), so the drawing's own "Meetings this month" can be
  made.
- **Edit filter** is the same window with a Delete link (the drawing shows only New filter).
- "New filter" in the slim sidebar's menu.

**Different from the drawing**

- The drawing has a "+" on the **Types** head too. That is not built: there is nothing yet that adds a
  type from the sidebar.
- The built list column is 340 px where the drawing's is about 380 px, and it has a Close button, so a
  long filter name is cut there ("HR policies to revi…") with the count as the number alone. Hovering the
  name reads it whole.
- The demo's View menu shows all four "Show on each row" switches on and a "Page properties" part; the
  drawing has two on. That is the list's own remembered view, not part of filters.
- The View menu's chosen Group by and Sort by rows are the menu's existing style (filled, with "newest
  first"), where the drawing has plain rows with a check. Filters did not change that.
- The Filters "+" sits in its soft square while the New filter window is open, and on hover; at rest it is
  the plain "+".
- The demo sidebar also shows Agents and Sources groups (the demo owner is an admin and the seed has both).
- At 390 px the built window opens over Home, since the sidebar sheet it was opened from closes.
- In the New filter side by sides the All notes list behind the window shows its count alone ("6,080") in
  the narrow column, as the list header does since #143; the drawing shows the longer line.

**Known gaps**

- Filters are personal only. There is no shared or team filter.
- Rules are joined with "and" only: no "or", no groups of rules.
- A rule can't look at a page's own properties yet (only type, team, tag, status, owner and updated).
- A filter deleted in another tab is noticed the next time the filters are read (on a save or a delete
  here, or a reload); until then its list says it could not be loaded.
- "+" on a filter's list makes a page where New note would put it. Nothing makes that page meet the
  filter's rules, so it usually does not show in the list it was made from.
- A team or person in a rule reads "a team that is gone" / "someone who left" once none of the pages you
  can open belongs to that team or was written by that person, whether or not they still exist.
- A page whose text has not reached the server's index yet counts as a draft for a Status rule, where
  its list row may still say otherwise for a moment.
