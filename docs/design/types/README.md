# Page types

The owner picked **option B, "A type is its set of properties"** (2026-11-26): no rule builder. A type is
a name and its properties, and the ones that define it are marked required. Fewer controls, and agents can
read the same thing to know what a page of a type should carry.

## How it works

- **A type is set up once for the workspace**, by an owner or an admin. It has a name (40 characters at
  most) and up to 20 properties. Each property has a name, what it holds (text, number, date, checkbox,
  tags, people or pages), and whether it is required.
- **A page is of a type in one of two ways.** It says so (`type: meeting`), or it says no type and has a
  value for every required property. A page with a date and participants is a meeting, whether or not
  anyone set its type.
- **Nothing is written into the page.** Which type a page counts as is worked out when a list is read, so
  setting a type up, changing it or deleting it changes no page's text, approval or history.
- When a page fits more than one type, the type that asks for the most properties wins. A tie files it
  under neither. A type with no required property files nothing by itself.
- A page that says `meeting` and a type named "Meeting" are the same type, so there is one row.
- **Where it shows:** the sidebar's Types group, the type's list and its count, each list row's icon, a
  saved filter's "Type is" rule, review rules per type, and the knowledge base's page icons.
- **The sidebar's Types head has a "+"** for owners and admins. It opens the New type window. A new type
  shows in the group before it has a page (in the company space).
- **On a type's list the header gains nothing.** The View menu starts with a **Type** part: one line that
  says what files a page there ("Filed by **date, participants**"), then **Edit type…** for owners and
  admins. Everyone else sees the line without the button.
- **The window** has the type's name, one line that says when a page becomes one, the properties, "+ Add
  property", and two dashed lines with page counts: how many pages have every required property and would
  be filed, and how many have only some. The counts come from the server, over the pages the person can
  open, a beat after the draft stops changing.
- **A type is not renamed.** Pages say its name, so a new name is a new type.
- **Delete** is in the window: a quiet link, then "Delete this type's setup? No page is changed."
  Pages that say the type keep it. A type no page has is gone from the sidebar.
- **"+" on a type's list** makes a page that starts with `type:` and the type's properties as empty
  fields.
- Below 700 px the window fits the screen and a property's name takes its own line.

## What an agent can do

- `list_types`: the workspace's types, each property with what it holds and whether it is required, and
  in words what files a page under it. Any token of the workspace.
- `save_type`: make one, or replace one's properties by its name.
- `delete_type`.

Saving and deleting need what the window needs: a workspace owner's or admin's own token, or an agent
token one of them made for the whole workspace. A service identity cannot change types. An agent that has
read a managed space in the same run cannot save a type either: a type's name and property names are shown
to everyone, and that run's words stay inside the managed space.

Every decision on the web is in the pure, tested `app/apps/desktop/src/web/typesModel.ts`; `Types.tsx`
holds the window. On the server the rule is `app/apps/server/src/pagetypes/match.ts` and every list reads
a page's type through `pagetypes/store.ts`. Browser proof: `app/apps/desktop/scripts/web-e2e-types.mjs`
(demo seed, at 1440, 1280 and 390 px). Server proof: `app/apps/server/tests/page-types.test.ts`.

## Mockup

- [mockup-optB-properties.png](mockup-optB-properties.png): the picked window, drawn at 1440 px. There is
  no phone drawing.

## Side by side

Built screenshots are from the real built web app (`pnpm run build:web`, served by the server) on the demo
seed, signed in as the demo owner. Every one passed the shared layout check. The demo sets up one type,
Meeting, with the drawing's four properties, and three pages that say no type: two with a date and
participants, one with only a date. So the built window's dashed lines read "2 pages" and "1 page" where
the drawing has 38 and 3. (The Inbox's demo data has since added a new page with only a date, so today's
demo reads "2 pages" on both lines.)

| Screen | Side by side |
|---|---|
| The type window, 1440 px (the drawing's width) | [sxs-window-1440.png](sxs-window-1440.png) |
| The type window, 1280 px | [sxs-window-1280.png](sxs-window-1280.png) |
| 390 px, the window | [sxs-window-390.png](sxs-window-390.png) |
| 390 px, the sidebar sheet | [sxs-sidebar-390.png](sxs-sidebar-390.png) |

More built screens: [the View menu's Type part](built-view-menu-1440.png), [at 1280 px](built-view-menu-1280.png)
and [on a phone](built-view-menu-390.png), [New type](built-new-window-1440.png),
[dark mode](built-window-dark-1440.png), [the slim sidebar's menu](built-slim-bar-1440.png),
[a member, who cannot edit types](built-member-1280.png).

## Parity list

**Built as drawn**

- The window: the type's icon and name as the title, the line "A page becomes a Meeting when it says
  `type: meeting`, or when it has the required properties below. Agents set the type when they create a
  page.", the PROPERTIES label, one bordered row per property with its icon and name on the left and what
  it holds and "required" on the right, "+ Add property", the two dashed lines with page counts on the
  right, Cancel and Save.
- The first dashed line: "Has both required properties → filed as Meeting".
- The "+" on the sidebar's Types head.

**Different from the drawing**

- **The second dashed line.** The drawing says a page with one of the properties "stays in the Inbox with
  'Looks like a Meeting'". The Inbox only holds a person's own new pages (see `docs/design/inbox/`), so the
  line says "Has only some of them → not filed; new ones wait in the Inbox".
- **The gear on the Types head is not built.** An existing type is opened from its own list: View, then
  "Edit type…". That keeps the sidebar head to one button and matches how a filter is edited.
- **The rows can be edited**, which the drawing does not show: the name is a field, "what it holds" is a
  small select, "required" is a switch that reads "optional" when off, and each row has an ×.
- **Property names are shown as pages write them** (`date`, `participants`) where the drawing capitalises
  them ("Date", "Participants"). A name has to match the page's own, letter for letter.
- **Save is the soft tinted button**, not solid black (the owner's rule since the drawing).
- **A quiet Delete** sits left of Cancel on a type that is set up.
- The sidebar is today's: no numbers on the rows, no Views, Folders or Archive, a Filters group, outline
  icons. The drawing predates those calls.
- The window opens over whatever is on screen (here the Meetings list and Home), where the drawing has an
  empty page behind it.
- The demo workspace is named "Demo Vault" where the drawing says "Demo Team".

**Added, not in the drawing**

- New type: the same window with a Name field, opened by the "+".
- The Type part at the top of a type list's View menu.
- "New type" in the slim sidebar's menu.
- A new page made from a type's list starts with the type's properties as empty fields.

**Known gaps**

- Only owners and admins set types up. There is no per-team type.
- A type is not renamed, and has no icon or colour of its own yet: its icon is the one its name gets.
- What a property holds is told to agents and shown in the window, but the page's Properties panel does
  not use it yet (it still guesses from the value).
- A property's name matches exactly: `Date` is not `date`. The dashed lines show the effect before saving.
- The open page's own heading icon still reads only the page's `type`, so a page filed by its properties
  shows its type's icon in lists but the plain page icon in its heading. The desktop app does the same.
- A type nobody has a page of is listed in the company space only, not inside a team or My notes.
- The window does not suggest property names already used on pages.
- A page that fits two types equally is filed under neither, and nothing tells its author.
- "Has a value" reads plain values and lists. A link written bare (`related: [[Project X]]`) or a text value
  spread over several lines is not counted yet; in quotes or as a list it is.
- Agents' search and query tools, the Ask and an Automation's source picker still go by the `type:` a page
  says. They find a page filed by its properties through a saved filter, or by the properties themselves.
- While a type is set up it is found in any case (`meeting` is "Meeting"). Delete its setup and a value keeps
  its case again, as before: the open list follows the pages' own spelling in the window that deleted it, but a saved filter made as
  "Type is Meeting" then misses pages that write `meeting` until it is edited.
- A value pages say that could never be a type's name (one with a slash, say) has no "Edit type…".
- In the window a required switch that is off reads "optional" while its name for screen readers ends in
  "required" (the pressed state tells them apart).
