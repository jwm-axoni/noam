# Note Share + star: option B

The owner picked **Option B: a star beside the title path, "who can see this" avatars and a Share button on
the right.** Starred notes get their own sidebar section (open), and the share button opens a popover with
People and Publish tabs. In a managed space the public link is blocked.

The star is a sidebar pin `{kind: "note", id}` in the caller's own `GET/PUT /api/orgs/:orgId/sidebar-prefs`.
The popover reads one route, `GET /api/resolve-access?resourceType=file&resourceId=<docId>` (the same manage
gate as before), which now also returns the grants behind the answer: `grants`, `managed`, `groups`,
`createdBy`, `viewer`. Writes go through `POST /api/shares` and `DELETE /api/shares/:id`, and Publish
through `/api/notes/:docId/public-link`. Every on-screen decision is in the pure
`app/apps/desktop/src/web/shareModel.ts` (tests: `src/web/__tests__/shareModel.test.ts`). The components
are `src/web/SharePopover.tsx` plus the `star` / `share` slots of `NoteTopBar` (`src/web/WebChrome.tsx`) and
the Starred group in `src/web/WebSidebar.tsx`.

## Mockup (picked)

| Mockup | What it shows |
|---|---|
| [mockup-optB.png](mockup-optB.png) | A managed HR note: star on, avatars + "HR + 2 people", the People tab with the managed notice, Starred in the sidebar |

## Built screenshots

Taken from the real built web app (`pnpm run build:web`, served by the server with `WEB_APP_DIR=dist-web`)
against the demo seed (`pnpm run seed:demo:reset` on a scratch database), signed in as the demo owner.
Every screenshot passed the shared layout check (`app/apps/desktop/scripts/web-e2e-layout.mjs`). The public
link's token is masked in the Publish screenshot.

| State | 1280 px | 390 px |
|---|---|---|
| Managed note, People tab | [built-managed-1280.png](built-managed-1280.png) | [built-managed-390.png](built-managed-390.png) |
| Managed note, Publish tab | [built-managed-publish-1280.png](built-managed-publish-1280.png) | |
| Note outside a managed space, Publish tab (published) | [built-publish-1280.png](built-publish-1280.png) | |
| The bar at phone width | | [built-bar-390.png](built-bar-390.png) |
| A plain member (no manage access) | [built-member-1280.png](built-member-1280.png) | |

The demo vault is Shared with the whole team, so the demo note's button truthfully reads "Everyone in the
vault" and 15 people can open it. The mockup's "HR + 2 people" form is what the same button says when only
groups and a few people reach a note; `shareModel.test.ts` pins it on the mockup's data.

`app/apps/desktop/scripts/web-e2e-share.mjs` drives all of it on the demo seed: the rows, adding someone from
HR, changing and removing them, publishing and unpublishing, unstarring and starring with another tab's pin
kept, a plain member's view, and the bottom sheet at 390 px.

## Parity list

Every element of the mockup, and whether it is built.

| # | Mockup element | Status |
|---|---|---|
| 1 | Breadcrumb "HR / Policies / Remote work" | Built (already there) |
| 2 | Star right after the path, filled yellow when starred | Built: toggles the note's pin; re-reads prefs before the PUT and applies only that one change (`planStar`) |
| 3 | Sidebar "STARRED" group, above Teams, open, star icon + filename stem | Built: open by default, collapsible like the others (remembered per device), hidden when empty; a pin whose note is not in the reader's tree is skipped |
| 4 | Overlapping avatars, up to 3, then "+N" | Built: initials in the person's colour; the note's owner and people shared by name first (`avatarList`) |
| 5 | Share button with a lock icon, labelled by the access summary ("HR + 2 people") | Built (`summaryLabel`: "HR + 2 people", "Everyone in the vault", "Only you", "N people"; "Share" when the caller may not see who has access). Below 700 px the button is the lock only and the avatars step aside, so the bar fits |
| 6 | ⋯ menu after the button | Built (already there) |
| 7 | Popover under the button, portalled to `<body>` | Built; a bottom sheet below 700 px; Escape or a click outside closes it |
| 8 | Tabs People / Publish | Built |
| 9 | Close X | Built |
| 10 | Amber notice "In HR, a managed space. Only HR can be added, and it can't be published." | Built (`managedNotice`), from the server's closest managed space and its owning department |
| 11 | "Add someone from HR…" field | Built: people and groups of the org, or inside a managed space only its owning department and that department's members; picking one adds a Can view share the server stores. Refusals show inline in the server's words |
| 12 | Heading "8 PEOPLE CAN OPEN THIS" | Built (`countHeading`: members whose resolved permission is not none) |
| 13 | Group/department row: "Department · 6 people · from the folder", Can edit dropdown | Built: names the folder it comes from; the dropdown appears only when the server's `canChange` says this caller may change that row, else plain text |
| 14 | Owner row "Owner of this note · HR steward", "Owner" | Built: the steward part shows when the owner stewards a department granted here |
| 15 | Vault owner row "Demo Owner (you) · Vault owner", "Can edit" as text | Built, admins too ("Vault admin") |
| 16 | Person shared by name "Shared by Priya Nair", Can view dropdown | Built, with Remove in the dropdown; when the person gets more or less than the row (another grant, a lock) the line says so |
| 17 | Footer "Publish to web is off for managed spaces" | Built (managed notes only) |
| 18 | Footer "Copy link" (dark) | Built: copies the note's app URL (opens only for people with access) |
| 19 | Publish tab: public link mint / inspect / revoke | Built: "Publish to web", the link with Copy, "Stop publishing"; in a managed space the plain reason and no button; a refusal from the server (e.g. not the owner or an admin) is shown in its words |

### Beyond the mockup

- **A row for the whole team.** When the vault (or a folder) is shared with everyone, an "Everyone in the vault"
  row says so; the vault-wide posture is never changed from a note (that is Vault settings → General).
- **A plain member.** The server's manage gate refuses who-can-access to anyone who is not the note's owner, a
  vault owner/admin or a steward, so their button says "Share" with no avatars, and the People tab explains who
  can see and change access. Copy link still works.
- **One server addition.** `GET /api/resolve-access` returns `grants` (view/edit rows on the note, its folders
  and the vault, with names, member and steward ids, and a per-row `canChange` decided by `canManage` and the
  steward write rule), `managed`, `groups`, `createdBy` and `viewer`, behind the same gate. The client invents
  no server rule. Proof: `app/apps/server/tests/resolve-access-sharing.test.ts`.

Nothing is deferred and nothing is missing.
