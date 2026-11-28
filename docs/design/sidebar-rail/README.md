# The collapsed sidebar (slim icon bar)

The owner asked for the left sidebar to collapse and leave a bar of just icons. Three ways were drawn
(2026-11-27) and the owner picked **option B, "Top rows only, the rest in one menu"**: the bar shows Search
and the top rows as icons, and ONE more icon opens a small menu with the types and starred pages. Their
reason: it keeps the bar cleaner than an icon per type (option A, tapped first by accident).

The same day the owner asked for the **totals to come off the sidebar rows** (Knowledge base 24, All notes
6,080, every type's count): numbers on every row read as clutter. That is in this change too, and it undoes
the count pills the sidebar had. A list's count is in its own header once the list is open. Inbox keeps its
number, since it says what is waiting on you rather than how big something is.

## How it works

- A **Collapse** button sits at the top of the sidebar, beside the space switcher. Ctrl + \ (⌘\ on a Mac)
  does the same from anywhere, the editor included. The bar's **Expand** button is at its foot.
- The bar is 56 px wide: the space (its monogram, same menu), Search, New note, then Home, Inbox, Knowledge
  base, All notes and My notes. Inbox keeps its number as a small badge. Hovering an icon, or reaching it
  with Tab, shows its name ("Knowledge base", "Inbox · 8"). The names are still there for a screen reader.
- One more icon, **Types and more**, opens a menu beside the bar: Types (each with its icon and color, the
  open one marked), Starred, then Automations, Agents and Sources when the workspace has them.
  A type or a starred page is two clicks away. Arrows walk the menu, Esc closes it and gives focus back.
- The choice is remembered on this device (`localStorage["noam.web.sidebar.rail"]`), like the page width,
  and follows across tabs. Nothing reaches the server or the page.
- Below 700 px nothing changes: the sidebar is already a slide-out sheet, with no Collapse button, and a
  collapsed choice saved on a wider window is ignored there.
- An Automation's review page keeps the full sidebar (it lists that Automation's requests) and has no
  Collapse button. Settings pages draw their rows as icons too.

## What an agent can do

Nothing new, on purpose: this is how one person's own screen is drawn on one device, not a change to the
workspace. There is no page, setting or server state for an agent to change.

Every decision is in the pure, tested `app/apps/desktop/src/web/sidebarRail.ts` (when the bar applies, the
shortcut, the names and where they go); `SidebarRailMenu.tsx` holds the hover names and the menu. Browser proof:
`app/apps/desktop/scripts/web-e2e-sidebar-rail.mjs` (demo seed, 54 checks at 1280 and 390 px).

## Mockups

- [mockup-collapse-button.png](mockup-collapse-button.png): the collapse button (same in all three options)
- [mockup-optB-top-rows.png](mockup-optB-top-rows.png): the picked option B
- [mockup-optA-all-icons.png](mockup-optA-all-icons.png): option A, every row an icon (not picked)
- [mockup-optC-peek.png](mockup-optC-peek.png): option C, the sidebar opens on hover (not picked)

All are drawn at 1440 px. There is no phone drawing, because nothing changes on a phone.

## Side by side

Built screenshots are from the real built web app (`pnpm run build:web`, served by the server) on the demo
seed, signed in as the demo owner. Every one passed the shared layout check. The demo workspace is named
"Demo Vault" where the drawings say "Demo Team", and its pages and types differ from the drawings'.

| Screen | Side by side |
|---|---|
| The bar with its menu open, 1280 px | [sxs-menu-1280.png](sxs-menu-1280.png) |
| The bar, menu closed, a name on hover, 1280 px | [sxs-bar-1280.png](sxs-bar-1280.png) |
| The collapse button and its name, 1280 px | [sxs-collapse-button-1280.png](sxs-collapse-button-1280.png) |
| 390 px, with a collapsed choice saved: the same sheet as before | [sxs-sheet-390.png](sxs-sheet-390.png) |

Also built: [the space switcher opening from the bar](built-switcher-1280.png),
[settings as icons](built-settings-1280.png), [dark mode](built-menu-dark-1280.png).

## Parity

**Built as drawn**

- Collapse button at the top of the sidebar beside the switcher, named "Collapse sidebar" with the shortcut
  on hover, under the button.
- A 56 px bar: the space monogram, Search, a short rule, the five top rows as 18 px outline icons on 36 px
  tiles, the open row on a soft tile, Inbox's count as an accent badge.
- One grid icon after a rule, lit while a row inside it is the open one, opening a 262 px menu just past the
  bar: a TYPES heading, each type with its colored icon and name, the open type on a soft tile, then STARRED.
- The Expand button at the foot of the bar.
- Ctrl/⌘ + \, remembered per device, phones unchanged.

**Different from the drawing**

- **No count pills** in the menu or on the open sidebar's rows, and no count in a hover name (the drawings
  show "Policies 7", "Meetings · 41"). The owner asked for the totals to go after the drawings were made.

- The menu also holds **Automations, Agents and Sources** when the workspace has them. The drawing shows
  only Types and Starred, but the open sidebar has these groups and the bar would otherwise have no way to
  reach an Automation. On the demo data that makes the menu taller than drawn.
- Starred rows show a star, as the open sidebar does. The drawing shows each page's own icon; the sidebar
  does not load a starred page's icon yet.
- A **New note** icon sits under Search (the open sidebar has it beside the switcher; the drawing leaves it
  out).
- Your avatar sits above the Expand button, and opens Your settings as the name at the foot does. The
  drawing has the avatar under the button.
- Hover names are also shown for keyboard focus, and for Search and New note.

**Deferred**

- Each starred page's own icon in the menu (needs the icon on the starred rows' data).
- The menu stays open when something else takes the keyboard (the search palette over it); it closes on a
  click outside, Esc, Tab or a pick.
- On a touch tablet wider than 700 px a hover name can stay after a tap until the next tap.

**Missing**

- Nothing from the picked drawing.
