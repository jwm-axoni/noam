# Noam verification map

The maintained source for verifying what people and agents can do in Noam. Read this index, then use the matching feature file as the recipe. Every recipe starts from the instance `scripts/launch.sh` starts.

## Baseline preconditions

- One instance from `launch.sh` with the demo seed (`VERIFY_NOAM_SEED=demo`, the default), and `doctor.sh` all OK.
- The workspace slug is `demo-vault`; every demo account's password is `demopass1234`. Owner `demo-owner@example.invalid`, admins `marcus@` and `priya@testorg.demo`, member `diego@testorg.demo`.
- Never drive an instance this run did not start. A second run takes its own `VERIFY_NOAM_PORT`.

## Driving conventions

- Sign in through the form (`getByLabel("Email")`, `getByLabel("Password")`, `getByRole("button", { name: "Sign in" })`), then go to the URL.
- A note's URL is `/v/demo-vault/n/<docId>`; look the id up by `rel_path` in the instance's database (`instance.env` → `database_url`).
- Prefer roles and accessible names; the classes below are the ones the repo's own browser scripts rely on.
- Wait for the state you are proving, not a fixed sleep. A screen that says "Loading…" proves nothing.
- A journey that writes uses a note no other journey depends on, or relaunches afterwards.

## Proof and skip reporting

- Capture the action and the resulting state, plus the side effect (a row, a stored Yjs update, a second browser, an MCP answer).
- UI proof: 1280 and 390 px, light and dark, the layout check clean, and a side-by-side against the picked mockup in `docs/design/<feature>/` when there is one.
- Check the same path as a plain member, who must be refused or see less.
- Report a path you could not reach with the command you ran and the precondition that failed. Never report it verified through a different path.

## Feature entry contract

Each feature file has an H1, one paragraph on the user-visible behavior, then exactly four H2s: `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, `Gotchas`.

## Features

- [Reading a page](./reading-a-page.md): sign in, land on Home, open a page from a list, its byline and properties, at four sizes.
- [Agent edits over MCP](./agent-edits-over-mcp.md): an agent token reads and edits a page, the edit lands live in an open browser, a read-only agent is refused. **This is the proof journey the skill was checked with.**
- [Live editing between two people](./live-editing.md): two people on one page, typing reaches the other, a view-only member cannot type.
- [Inbox](./inbox.md): To sort and To approve, filing a page under a type, approving.

## Areas with a browser script already

Each script below is a full journey for its area, kept in step with the picked design. Each seeds and starts its own server, and **wipes** the `DATABASE_URL` it is given. Build first (`pnpm --filter desktop build:web`), create the database once (`createdb -h localhost -p 5439 -U context context_verify_e2e`), then `DATABASE_URL=postgres://context:context@localhost:5439/context_verify_e2e node app/apps/desktop/scripts/<script>`.

| Area | Script | Seed it makes |
|---|---|---|
| Sign-in, notes, live editing, offline cache, access, History, People | `web-e2e.mjs` (it also runs `web-e2e-s2b.mjs`, the page editor) | its own small seed |
| Home, Featured, News | `web-e2e-home.mjs`, `web-e2e-home-ask.mjs` | review |
| Sidebar, spaces, team spaces, collapsed bar, hiding the page list | `web-e2e-sidebar-v2.mjs`, `web-e2e-spaces.mjs`, `web-e2e-team-spaces.mjs`, `web-e2e-sidebar-rail.mjs`, `web-e2e-list-collapse.mjs` | demo |
| Lists, View menu, row menu, filters, types, database pages | `web-e2e-list-header.mjs`, `web-e2e-row-menu.mjs`, `web-e2e-filters.mjs`, `web-e2e-types.mjs`, `web-e2e-database.mjs`, `web-e2e-list-serenity.mjs` (Serenity's quiet rows) | demo |
| Inbox, reviews | `web-e2e-inbox.mjs` (demo, in Graphite), `web-e2e-list-serenity.mjs` (Serenity's quiet Inbox, demo), `web-e2e-inbox-phone-serenity.mjs` (Serenity's phone Inbox and the stray-tap probe, demo), `web-e2e-review.mjs` (review) | |
| Knowledge base, sections, its settings | `web-e2e-kb.mjs`, `web-e2e-kb-sections.mjs`, `web-e2e-kb-settings.mjs` | demo |
| Verification, the verified lock, renames back to review | `web-e2e-verify.mjs` (review + sidebar), `web-e2e-verified-lock.mjs`, `web-e2e-rename-review.mjs`, `web-e2e-verified-serenity.mjs` (Serenity's byline) (demo) | |
| Page: title, menu, cover, width, properties, relationships, page info, comments, paste, slash menu, export | `web-e2e-page-title.mjs`, `web-e2e-page-menu.mjs`, `web-e2e-cover.mjs`, `web-e2e-width.mjs`, `web-e2e-relations.mjs`, `web-e2e-comments.mjs` (demo); `web-e2e-props.mjs`, `web-e2e-info.mjs`, `web-e2e-paste-blocks.mjs`, `web-e2e-slash.mjs`, `web-e2e-export.mjs` (review) | |
| Share and star | `web-e2e-share.mjs` | demo |
| Ask: rail, floating card, selection, helper, on the Mac | `web-e2e-ask.mjs` (review); `web-e2e-page-ask.mjs`, `web-e2e-select-ask.mjs`, `web-e2e-helper.mjs`, `web-e2e-mac-ask.mjs`, `web-e2e-verified-serenity.mjs` (Serenity's quiet drawer and its folded sources) (demo) | |
| Settings: yours (Glass too), admin pages, features, governance, connections, system, usage | `web-e2e-settings.mjs`, `web-e2e-settings-admin.mjs`, `web-e2e-features.mjs`, `web-e2e-governance.mjs` (review); `web-e2e-connections.mjs`, `web-e2e-admin-connections.mjs`, `web-e2e-analytics.mjs`, `web-e2e-system.mjs`, `web-e2e-glass.mjs` (demo) | |
| Automations (factory review) | `web-e2e-factory.mjs` | review |
| Mac app screens (Tauri stand-in) | `web-e2e-mac-shell.mjs`, `web-e2e-mac-folders.mjs` | demo |

"demo" is `server/scripts/demo/seed-demo-org.ts --reset`, "review" is `server/scripts/web-e2e-review-seed.ts`. When a feature changes, its script changes in the same PR; a verifier still writes a probe of its own on top (see the skill's Evidence section).
