# Team spaces from the company directory

Picked: **option A**, the space dropdown plus a linked team home (Notion's
linked team page, kept inside the dropdown; no button bar). A team space is a
filter over the one pool of pages. It never decides who can open what:
permissions stay on folders.

Mockups (the contract):

- `mockup-optA-1-team-home.png`: a team member's home (picked A, 1 of 2)
- `mockup-optA-2-exec-dropdown.png`: the exec with the dropdown open (picked A, 2 of 2)
- `mockup-member-optA-teams-above-rows.png`: a member's dropdown, "Teams above yours"
  as rows (picked A of a follow-up pick; B was stepped cards)
- `mockup-fix-optA-pickers-in-place.png`: an admin fixing a team's Part of and Lead in
  Settings › Groups & departments (picked A, pickers in place; B was a "Fix…" window)

Built shots come from `app/apps/desktop/scripts/web-e2e-team-spaces.mjs` on the demo
seed, whose showcase builds Sales › GTM Ops › Deal desk and Sales › Sales Engineering
from the directory's managers. Side by side: `sbs-exec-dropdown.png`,
`sbs-team-home.png`, `sbs-member-dropdown.png`, `sbs-fix-pickers.png`. Phone:
`built-phone-home.png`.

## Where the tree comes from

Each person's manager arrives over SCIM (the enterprise extension's `manager`),
and the server works out each team's lead and the team it is part of
(`app/apps/server/src/groups/tree.ts`, migration 048). An owner or admin can fix one
team's Part of or Lead (`PUT /api/orgs/:orgId/groups/:groupId/placement`, MCP
`set_team_placement`); agents read the tree with MCP `list_teams`. On screen the fix is
two pickers on the open team in Settings › Groups & departments (`GroupsPage.tsx`,
decisions in the pure `groupsModel.ts placementRows`).

A team's Part of follows its lead: the directory puts a team under the team its lead's
manager leads. So fixing only the Lead can move Part of too, and Part of still says
"From your directory" because that is where the new answer comes from. Fix Part of as
well to pin it.

## Parity list

| Mockup element | State |
| --- | --- |
| Dropdown: "Your spaces" with the person's own teams as cards | Built |
| Card second line "All your teams · N people" / "Your team · N people", same line on the switcher | Built |
| "Teams under you" rows, "N teams ›" fold opens the teams inside in place | Built (the fold label counts every team under it) |
| "Teams above yours" rows for a member, nearest first | Built (option A, picked by the owner) |
| Company and My notes cards below the team rows | Built |
| Checkmark on the current card | Not built: the current card is highlighted, as the picked space cards (#129) draw it |
| Count pills on cards and rows | Kept from the picked space cards (#129); the mockup's rows show plain numbers |
| Team monograms in colour | Built (palette slot per team) |
| My notes card second line "Private to you" | Kept as "Personal · only you" from #129 |
| Breadcrumb "Demo Co › Sales" / "Sales › GTM Ops › Deal desk" | Built; crumbs of teams that are your spaces open them |
| Title + properties card: Part of chip "which is part of X", Lead, People faces + "and N more" | Built; faces only for a team you are in, lead, or lead above |
| Roll-up card: Lead, Teams chips, "N across M teams" | Built |
| Knowledge base section with shield, counts and Verified / In review badges | Built from the knowledge base marker (`knowledge_bases`, migration 046): the pages in the knowledge bases of the team and the teams under it, badged Verified / In review / Draft as the knowledge base page says them. A reader who gets published text only sees Verified pages and nothing about the draft; a page never verified is not there for them. Opening such a page still goes to the note view until the web knowledge base page lands |
| Projects (owner, status), Meetings (date, people), Working pages (editor, when) | Built from frontmatter `type`, `owner`, `status`, `date`, `attendees` |
| Roll-up: rows name their team, "What changed this week" with published / new / draft / edited | Built |
| Sidebar: Home, Inbox, Knowledge base, then Projects / Meetings / Documents / People under the team name, "Space settings" at the foot | Deferred: the sidebar stays the picked banded sidebar (#129) scoped to the space; the knowledge base row comes from the knowledge base page thread |
| Phone width | Built: one column, no horizontal scroll |

### Admin fix (picked option A, pickers in place)

| Mockup element | State |
| --- | --- |
| Lede "Teams sit inside each other the way your directory says." | Built |
| Banner "Members, managers and who leads each team come from there." | Built, with the existing Sync tokens link |
| Part of picker, filled from the directory, "From your directory" beside it | Built; "Top level" is the first choice |
| Lead picker with the lead's face inside it | Built; the choices are the team's members plus "No lead" |
| "Fixed by an admin" + "Use directory (name)" after a change | Built for each picker; "Use directory" hands that field back |
| Members list under the pickers | Kept from the picked Groups page, with "Has access to" and Stewards between them |
| A Part of that would put a team inside itself | Refused in plain words ("Deal desk is already inside GTM Ops, …"); the picker keeps its answer |
| Phone width | Built: the pickers stack, no horizontal scroll |

## Known gaps

- A team home reads at most 5,000 pages, newest change first (`HOME_SCAN_MAX` in
  `team-spaces.ts`). A team or roll-up with more than that can drop an older project,
  meeting or knowledge base page from its section, and that section's count. All notes
  still lists every page. The fix is to count and pick each section on its own query.
- Admin fix: a save that is still out keeps every team's pickers disabled until it
  answers, and there is no timeout for one that hangs. If you go back to a team while
  its own save is still out, the team's fresh read can show the old answer until the
  team is reopened. Fixing one team's Lead can move another team's derived Part of;
  that team shows the new answer the next time it opens.
