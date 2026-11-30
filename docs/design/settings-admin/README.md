# Vault settings: option A, one page per item

On 2026-11-26 the owner picked **Option A: one settings page per item** for the vault admin settings.
The Vault settings nav lists one row per item (General, Members, Groups & departments, Managed spaces,
Service identities, Egress allowlist, Verification (was Governance), Features, Billing) and each row opens its own page.

This folder covers both PRs. **PR 1** built the nav plus General, Members and Groups & departments.
**PR 2** adds Managed spaces, Service identities, Egress allowlist and Billing (so the nav now has every
row), the Sync tokens list on Groups, and the PR 1 review follow-ups (an org-scoped join-code route, a
re-check of team-access right before General saves, Groups opening the department that has access rows
or stewards, and General's note counted in the confirm's units).

## Mockups (picked)

| Mockup | What it shows |
|---|---|
| [mockup-optA-general.png](mockup-optA-general.png) | General: name, icon, who can open notes by default, sign-in methods (read-only), delete |
| [mockup-optA-members.png](mockup-optA-members.png) | Members: invite, join code, the people table, a row menu open |
| [mockup-optA-groups.png](mockup-optA-groups.png) | Groups & departments: the list beside the open HR department |
| [mockup-phone-groups.png](mockup-phone-groups.png) | Phone (390 px): the open department, stacked |
| [mockup-optA-managed.png](mockup-optA-managed.png) | Managed spaces: the rules, the folder table, the HR edit drawer open |
| [mockup-optA-service.png](mockup-optA-service.png) | Service identities: the agents table, a token just minted (shown once), revoke |
| [mockup-optA-egress.png](mockup-optA-egress.png) | Egress allowlist: models, who uses each, which spaces allow it, recent refusals |
| [mockup-optA-billing.png](mockup-optA-billing.png) | Billing: plan, members, next invoice, payment method, invoices, cancel and transfer |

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
| Groups, Sync tokens | [built-groups-synctokens-1280.png](built-groups-synctokens-1280.png) |
| Managed spaces | [built-managed-1280.png](built-managed-1280.png), [built-managed-drawer-1280.png](built-managed-drawer-1280.png), [built-managed-stop-1280.png](built-managed-stop-1280.png) (Stop managing asks first), [built-managed-390.png](built-managed-390.png) |
| Service identities | [built-service-1280.png](built-service-1280.png), [built-service-token-1280.png](built-service-token-1280.png) (a token just minted, its value redacted in the image), [built-service-390.png](built-service-390.png) |
| Egress allowlist | [built-egress-1280.png](built-egress-1280.png), [built-egress-log-1280.png](built-egress-log-1280.png), [built-egress-390.png](built-egress-390.png) |
| Billing | [built-billing-1280.png](built-billing-1280.png), [built-billing-390.png](built-billing-390.png): the preview server has no payment provider, so this is the plain "not set up" state; the paid and free states are covered by `billingModel.test.ts` |

## Parity

Every element of the mockups is either **built** or **deferred** with its reason. Nothing is missing.
Deferred means the layout keeps a place for it (read-only, or a note) or leaves it out, because no
server endpoint backs it yet. No page shows made-up data.

### Nav

| Element | State |
|---|---|
| Back to notes, Your settings, Profile and appearance | built |
| General, Members, Groups & departments rows, with icons | built |
| Verification (was Governance), Features rows (existing pages), in the mockup's order | built |
| Managed spaces, Service identities, Egress allowlist, Billing rows, with icons | built (PR 2) |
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
| Join code, Copy | built (`GET /api/orgs/:orgId/join-code`, owner/admin, org-scoped: no set-active call) |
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
| "Sync tokens" link | built (PR 2): jumps to the Sync tokens card on this page |
| Sync tokens: name, Create token, the token shown once, the list, Revoke | built (PR 2): `/api/orgs/:orgId/scim-tokens` mint/list/revoke; the plaintext lives only in page state |
| Departments and Groups lists with people counts | built (`GET /api/orgs/:orgId/groups`) |
| Open group: colour, name, Department pill, Provisioned pill | built (provisioned = has an `externalId`) |
| Has access to: folder and note chips, "+1" | built (`team-access` group rows, named from `GET /api/vaults/:id/access-tree`) |
| Stewards line, steward chips with ×, Add steward | built (`PUT /api/orgs/:orgId/groups/:id/stewards`, departments only) |
| Members · N, "Add or remove people in your identity provider", Steward badge | built |
| "Manual groups (like Leadership) can be edited here" | deferred: same reason as New group |
| Phone: back to the list, stacked group | built (below 700 px the list and the open group are two steps) |

### Managed spaces (PR 2)

| Element | State |
|---|---|
| Breadcrumb, "Mark a folder as managed", title, lede | built: the button opens a folder picker and `PUT …/managed-folders/:folderId` with every list following the allowlist |
| Rules card: No public links, Shared only with its department, Export by owners/admins, AI only through approved models | built (text; the server enforces them) |
| Table: folder, owning department chip, notes, models allowed, tools allowed | built (`GET …/managed-folders`, notes counted from `access-tree`). A space inside another managed space shows what EVERY space on its chain allows (the server needs them all) and says "Inside <space>" |
| "None — AI can't read this folder" | built |
| Row "⋯" | built as an Edit button (the only row action is the drawer) |
| Drawer: Managed pill, owning department picker and its note | built (a native select, so no colour dot inside it) |
| Models / tools allowed here: one switch per allowlist name, who uses it | built ("Used by" = the web Ask's configured model and live service tokens); all on, or an empty allowlist, is saved as "follow the allowlist" (null); a name an outer managed space refuses is greyed out with "Not allowed in <space>" |
| "Only models already on the egress allowlist are listed." | built |
| Stop managing, Cancel, Save | built (`DELETE` / `PUT …/managed-folders/:folderId`); Stop managing asks first, saying what will be allowed again |
| Footer: "A space can only narrow…", refusals this week, View log | built (View log opens the Egress allowlist's Log tab) |

### Service identities (PR 2)

| Element | State |
|---|---|
| Breadcrumb, New service identity, title, lede | built: name, at most View/Edit, a group to act as, folders (`POST …/service-identities`) |
| Agents table: badge, name, model and tool chips, can reach, at most, tokens, last used | built (`GET …/service-identities` + each identity's tokens) |
| Description line under the name ("Answers questions in the help desk") | deferred: no field stores one |
| Can reach: a note chip ("Handbook") | built: Can reach lists the group, the scoped folders AND what the identity's agent is given in a page's Access panel (`GET …/service-identities/:id/grants`, over `loadAgentGrants`: a note, a folder or the whole vault, with "Given in Access · View/Edit" as its tooltip) |
| "<name> · tokens" card, Create token, Revoke identity | built (`POST …/tokens` with model and optional tool; `DELETE …/service-identities/:id`, with a confirm) |
| Token created, shown once, Copy, declared model | built: the plaintext lives only in page state, gone on reload (the e2e checks it) |
| Token table: prefix, model, tool, created, last used, Revoke | built (`DELETE …/tokens/:tokenId`, with a confirm) |
| Footer note about My notes and unapproved models | built |

### Egress allowlist (PR 2)

| Element | State |
|---|---|
| Breadcrumb, Add model or tool, title, lede | built: each add or remove re-reads `GET …/egress-allowlist`, applies that one change to the fresh list (`applyDelta`) and sends ONE full `PUT`, then shows the server's answer, so a change made in another tab is kept |
| Models N / Tools N / Log N tabs | built |
| Table: name, used by (Ask, agents), managed spaces that allow it, Remove | built; Remove asks first when something uses the name; a nested space counts only when every managed space above it allows the name too |
| Used by: "Weekly digest factory" | deferred: no factory sends content to a model yet. The only shipped factory generator, `builtin:assemble`, declares `model: null`, so no factory can appear under a model's Used by |
| "Added: <name> · <date>" | deferred: the PUT replaces the whole list, so each row's stored date and author reset on every save |
| Info banner linking to Managed spaces | built |
| Recent refusals: when, Refused pill, what and where, who and why | built (`GET …/egress-audit`, the newest five refusals, sorted by time) |
| Log tab | built (every audit row, allowed and refused) |

### Billing (PR 2)

| Element | State |
|---|---|
| Server with no payment provider | built: "Billing isn't set up on this server." (what the preview shows) |
| Plan card: plan, status pill, price, members of limit with meter, next invoice | built (`/api/billing/config`, `/orgs/:orgId`, `/mine`) |
| Change plan / Upgrade | built (portal for a live subscription, checkout for a free vault; https URLs only) |
| Payment method card number, expiry, Update | deferred: the provider keeps the card; no endpoint exposes it. Built as "Open billing portal" |
| "Invoices go to <email>", Change | deferred: same reason |
| Invoices list with PDF links | deferred: no endpoint lists invoices; they are in the billing portal |
| Billing owner line | built |
| "Transfer billing" | built as "Transfer to another vault": the server moves a subscription between vaults the owner owns, not between people |
| Cancel subscription | built: owner only, at period end, with a confirm |

## Known differences

- Colours for groups and departments come from the colorblind-safe participant palette, keyed by the
  group's id, so they are stable but not the mockup's exact colours.
- The demo emails use the demo seed's own domain rather than `example.com`.
