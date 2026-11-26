# Vault settings: option A, one page per item

On 2026-11-26 the owner picked **Option A: one settings page per item** for the vault admin settings.
The Vault settings nav lists one row per item (General, Members, Groups & departments, Managed spaces,
Service identities, Egress allowlist, Governance, Features, Billing) and each row opens its own page.

This folder covers **PR 1 of 2**: the nav plus General, Members and Groups & departments. A row whose
page is not built yet gets no row, so the nav never shows a dead link.

## Mockups (picked)

| Mockup | What it shows |
|---|---|
| [mockup-optA-general.png](mockup-optA-general.png) | General: name, icon, who can open notes by default, sign-in methods (read-only), delete |
| [mockup-optA-members.png](mockup-optA-members.png) | Members: invite, join code, the people table, a row menu open |
| [mockup-optA-groups.png](mockup-optA-groups.png) | Groups & departments: the list beside the open HR department |
| [mockup-phone-groups.png](mockup-phone-groups.png) | Phone (390 px): the open department, stacked |

## Built screenshots

Taken from the real built web app against the demo seed (`pnpm run seed:demo:reset`), signed in as the
demo owner, at 1280 px and 390 px. Each one also passed the shared layout check
(`app/apps/desktop/scripts/web-e2e-layout.mjs`). `app/apps/desktop/scripts/web-e2e-settings-admin.mjs`
drives the same pages on its own seed.

| Mockup | Built |
|---|---|
| General | [built-general-1280.png](built-general-1280.png), [built-general-390.png](built-general-390.png), [built-general-confirm-1280.png](built-general-confirm-1280.png) (the confirm before a mode change clears item settings) |
| Members | [built-members-1280.png](built-members-1280.png), [built-members-menu-1280.png](built-members-menu-1280.png), [built-members-390.png](built-members-390.png) |
| Groups & departments | [built-groups-1280.png](built-groups-1280.png) |
| Phone, Groups | [built-groups-390.png](built-groups-390.png) (open group), [built-groups-list-390.png](built-groups-list-390.png) (the list before it) |

## Parity

Every element of the mockups is either **built** or **deferred** with its reason. Nothing is missing.
Deferred means the layout keeps a place for it (read-only, or a note) or leaves it out, because no
server endpoint backs it yet. No page shows made-up data.

### Nav

| Element | State |
|---|---|
| Back to notes, Your settings, Profile and appearance | built |
| General, Members, Groups & departments rows, with icons | built |
| Governance, Features rows (existing pages), in the mockup's order | built |
| Managed spaces, Service identities, Egress allowlist, Billing rows | deferred: their pages come in PR 2; no row until then |
| `/settings` lands on the first row | built (General; it used to be Features) |

### General

| Element | State |
|---|---|
| Breadcrumb, "All changes saved" status, title, lede | built |
| Vault name field | deferred (shown read-only): nothing renames the collection name the sidebar shows (`PATCH /api/vaults/:id` takes only `rootFrozen`) |
| Icon: the letter monogram | built (read-only, the sidebar's own monogram) |
| Icon: colour swatches, "Letter: D" picker | deferred: nothing stores a vault icon |
| Who can open notes by default: Shared / Read-only / Private | built: `GET/PUT /api/orgs/:orgId/team-access`; a change that would clear item or group settings is confirmed with exact counts first |
| "3 folders and 5 notes have their own access." | built (counted from `team-access`, plus a line for group and department grants) |
| "Review them" link | deferred: the web has no page that lists per-item access yet |
| Sign-in methods, Read-only pill, "Set by whoever runs this server" | built (`GET /api/auth-methods`) |
| Email and password row, the mail-service note | built |
| Single sign-on row | built (On / Not set up, and the sign-in button's name) |
| "New people get an account on first sign-in: Off" | deferred: no endpoint reports `OIDC_JIT` |
| Google row | built |
| Account sync row, "Last change 4 min ago", "Manage in Groups & departments" | built (`GET /api/orgs/:orgId/scim-tokens`, newest `lastUsedAt`) |
| Delete vault card and button | built: owner only (admins see why not), the vault's name must be typed, then `DELETE /api/orgs/:orgId` |

### Members

| Element | State |
|---|---|
| Breadcrumb, Invite people button, title, lede | built (the button focuses the invite field) |
| Invite by email: addresses, role, Send, "expire after 48 hours" | built: Better Auth `invite-member`, then `POST /api/invitations/:id/send` when the server has mail; otherwise the invite link to copy |
| Join code, Copy | built (`GET /api/orgs/join-code` after making this vault the session's active one) |
| New code | deferred: no endpoint makes a new join code |
| "Anyone with the code joins as a member." | built |
| Members N / Invitations N tabs | built; Invitations lists pending ones with Copy link and Cancel |
| Search members, All roles, All departments | built |
| "11 kept in sync by your identity provider", per-row sync icon | deferred: which people SCIM manages is only readable with a SCIM token, not a session |
| Table: name, email, (you), role picker, department chip | built; roles follow the server's rules (nobody edits themselves or the owner; only the owner edits an admin) |
| Last active | built from `GET /api/orgs/:orgId/activity` (each member's newest unexpired session); "Not signed in" when they have none |
| Row menu: header, Change role… | built (as "Make admin" / "Make member") |
| Row menu: Move to department… | deferred: department membership is written only by the identity provider over SCIM |
| Row menu: Remove from vault | built, with a confirm step (`DELETE /api/orgs/:orgId/members/:userId`) |

### Groups & departments

| Element | State |
|---|---|
| Breadcrumb, title, lede | built |
| New group button | deferred: no endpoint creates, renames or deletes a group, or edits its people |
| Synced banner with last change | built (shown when a SCIM token exists or a group has an `externalId`) |
| "Sync tokens" link | deferred: the SCIM tokens page is not in this PR |
| Departments and Groups lists with people counts | built (`GET /api/orgs/:orgId/groups`) |
| Open group: colour, name, Department pill, Provisioned pill | built (provisioned = has an `externalId`) |
| Has access to: folder and note chips, "+1" | built (`team-access` group rows, named from `GET /api/vaults/:id/access-tree`) |
| Stewards line, steward chips with ×, Add steward | built (`PUT /api/orgs/:orgId/groups/:id/stewards`, departments only) |
| Members · N, "Add or remove people in your identity provider", Steward badge | built |
| "Manual groups (like Leadership) can be edited here" | deferred: same reason as New group |
| Phone: back to the list, stacked group | built (below 700 px the list and the open group are two steps) |

## Known differences

- Colours for groups and departments come from the colorblind-safe participant palette, keyed by the
  group's id, so they are stable but not the mockup's exact colours.
- The demo emails use the demo seed's own domain rather than `example.com`.
