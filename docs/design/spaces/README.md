# Spaces: switcher cards, scoped sidebar, count pills

Picked: **B1** (space cards in the top menu, the sidebar's Teams section removed) with switching that
behaves like **A2** (the sidebar is scoped to the picked space). Count pills on every sidebar row.

There are exactly three kinds of space, and members make none of them:

| Kind | What it is | Who makes it |
|---|---|---|
| Company | the vault, everyone in it | the vault's owner |
| Team | a group or department the person is in; its space is the folders that team holds a grant on | owners/admins (Settings, Groups, plus a folder grant) |
| Personal | the person's My notes folder | the server, once per person |

To stop sprawl, only owners and admins add a **top-level folder** (`POST /api/folders` at the root,
a `PATCH` that moves a folder to the root, MCP `create_folder`/`move_folder` at the root: 403
`root_folder_admin_only`). Members still create folders inside any folder they can edit.

Browser proof: `app/apps/desktop/scripts/web-e2e-spaces.mjs` (demo seed).

## Side by side

- `side-by-side-menu.png`: `mockup-optB1.png` vs `built-menu-1280.png`
- `side-by-side-team.png`: `mockup-optA2.png` vs `built-team-1280.png`
- `side-by-side-phone.png`: `mockup-phone.png` vs `built-menu-390.png`

Also built: `built-menu-more-1280.png` (Show more pressed), `built-personal-1280.png` (My notes
picked), `built-member-1280.png` (a plain member's menu).

## Parity list

| Mockup | Built | Note |
|---|---|---|
| Switcher: monogram, space name, "Company space" / "Team space · Demo Vault" | same | the second line truncates at the sidebar's 236 px |
| Menu: account, YOUR SPACES, cards with kind line and count pill | same | |
| Three cards, then "Show 1 more team" | three cards, then "Show N more teams" | the demo owner is in three teams (HR, IT, Sales), so the seed reads "Show 2 more teams"; the current team is never folded away |
| "Only admins add shared spaces. Ask an admin" with "Ask an admin" as a link | members: the same line as plain text | there is nothing for "Ask an admin" to open yet |
| (not drawn) | owners/admins: "Add a shared space…", opening Settings, Groups | an admin is the one who adds them, so the hint would be wrong for them |
| Sign out | same; other vaults, if any, listed under "Other vaults" above it | |
| Menu as wide as the mockup (wider than the sidebar) | 220 px on desktop, 300 px in the phone sheet | the sidebar clips its content, so the menu fits its column |
| Company sidebar has no Teams section | same | |
| A2: Home, Inbox, All notes (active, filled pill), Types, Folders; no Settings, Teams, Factories, Agents | same | |
| A2: All notes list "HR · 5 pages" | same, plus the List · Table · Board switch | the switch came with table and board views |
| A2: Types Policies 4, Docs 1 | same | |
| A2: Folders collapsed, with pills | Folders with pills, folders open | the folder tree's existing open-by-default behaviour is kept |
| A2: new notes land in HR | same (the space's first folder) | |
| Inbox counts only the space's reviews | same (and the Needs review page shows only them) | counted from the loaded feed |
| Count pills: grey, filled accent on the active row | same, light and dark (`built-company-active-sidebar.png`) | pills 20 px tall at 10% ink, the active row tinted 17% with an accent icon, closer to the Tolaria reference |
| (not drawn) | a team list saved from the old Teams section opens as that team's space | before, it stayed open in the company space with no row highlighted |
| Phone mockup (drawn for option A's grouped list) | B1 cards in the phone sheet | the picked option is B1 |

## Known gaps

- A team's space is its FOLDER grants in this vault. A team that only holds note-level grants has
  no space (its pages are still in Folders and search).
- A team space's All notes uses the server's team reach (`notes-list?teamGroupId=`), while its card
  and row counts are the pages under its folders in the tree; a note-level grant to the team inside
  another folder would show in the list but not the count.
- Stars and My notes rows are drawn in the company space only.
- A team that holds a vault-wide group grant lists the whole vault in its space's All notes and Types
  (server reach) while its tree shows only its folders.
- The desktop app still offers New folder at the root to members; the server refuses it and the app says
  so once per path.
- A list picked as "team" before spaces existed still opens in the company space.

## Sidebar bands (follow-up)

The first build had pills but no separation: every group ran together as a list of dropdowns, and
Settings sat in the top block. Two options were mocked against the Tolaria reference
(A divider bands, B section cards); **A** was picked (`sidebar-bands-mockup-optA.png`).

- `side-by-side-bands.png`: `sidebar-bands-mockup-optA.png` vs `built-bands-light-1280.png` and
  `built-bands-dark-1280.png`
- `built-bands-menu-1280.png`: Settings in the space menu, above Sign out

| Mockup A | Built | Note |
|---|---|---|
| Top band: Home, Inbox, All notes, My notes | same | Home moved into the band; it was a separate nav above it |
| Full-width divider under Search and between every group | same, `--border` in both themes | |
| Starred its own band | same | it used to sit under All notes with no line |
| Automations, Agents, Sources, Types, Folders each a band | same | |
| No Settings row in the sidebar | same | |
| Settings in the space menu above Sign out | same; owners/admins see "Settings" (General), members "Your settings" | |
| Name at the foot opens Your settings, with a settings icon (sliders) | same | |

Known gap: with a list open on Home, Home and that list's row can both show as active (older
than this change, easier to see now both live in one band).
