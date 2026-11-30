---
name: verify-noam
description: Launch a real Noam instance (server + web app + demo workspace), drive it in a browser or over MCP the way a person or an agent does, and capture proof. Use before calling any Noam change done, for a verifier pass on a PR, to reproduce a bug, or to check a screen against a picked mockup.
---

# Verify Noam

Noam's primary surface is the **web app the server serves** (the browser client is the product; the Mac app runs the same screens). The second surface is **MCP** at `POST /api/mcp`, which agents use. This skill starts one isolated instance of both, drives it, and leaves evidence behind.

Everything here runs from the repository root. Helpers are in `.claude/skills/verify-noam/scripts/`; call them with `bash` or `node`, never copy their logic inline.

## Before you start

- Postgres 16 must answer on `localhost:5439` with role `context` / password `context` and `CREATEDB` (`cd app/apps/server && pnpm run db:up` on a machine with Docker; in a cloud container without Docker, start a local Postgres 16 on that port). Nothing here starts or stops Postgres, since other runs may share it.
- Playwright 1.63 and its Chromium. On a fresh machine: `cd app/apps/desktop && pnpm exec playwright install chromium`.
- `sh scripts/setup-cloud.sh` once in a fresh cloud container (gitleaks, for the commit hooks).

## Launch

```bash
bash .claude/skills/verify-noam/scripts/launch.sh
```

It installs dependencies if `app/node_modules` is missing, creates and migrates a scratch database (`context_verify_<port>`, **wiped** by the seed), runs the demo seed (about a minute: the "Demo Workspace", 15 people, ~6,000 notes, knowledge bases, factories, agents, comments, approvals), rebuilds `dist-web` when it is older than HEAD or any changed source file, and starts the real server serving it. It prints `launch: READY http://127.0.0.1:4510 ...` only after the demo owner can actually sign in.

- A second instance side by side: `VERIFY_NOAM_PORT=4520 bash .../launch.sh` (its own database, state folder and WS port). Each instance is one port; never drive another run's port.
- `VERIFY_NOAM_SEED=quick` seeds 10 notes (fast, but most feature journeys need the full demo). `VERIFY_NOAM_SEED=none` keeps the database as it is.
- `VERIFY_NOAM_BUILD=1` forces a web rebuild.
- The server runs with Ask, the freshness sweep, factory triggers and source polling off, so seeded states hold still. A journey that needs one of them starts its own server the way the matching `web-e2e-*.mjs` does.

Accounts (password `demopass1234` for all): `demo-owner@example.invalid` (owner), `marcus@testorg.demo` and `priya@testorg.demo` (admins), `diego@testorg.demo` and eleven more members (`lena`, `tomas`, `yuki`, `fatima`, `noah`, `amara`, `sofia`, `kai`, `hana`, `oliver`, `zoe` at `testorg.demo`). The workspace slug is `demo-vault`.

## Doctor

Run this first, and again whenever anything looks off:

```bash
bash .claude/skills/verify-noam/scripts/doctor.sh
```

Read-only. Checks the recorded server process is alive, `/health` answers and the port is ours (our log names it), the bundle served is this checkout's `dist-web`, the checkout has not moved since launch (no new commit, and no uncommitted change under `app/`: the server runs `tsx` with no watcher, so an edit after launch is not what it serves), the demo owner can sign in, and the workspace has notes. Any `BAD` line means relaunch (cleanup, then launch) before you prove anything.

## Drive

**Browser, one screen four ways.** `drive.mjs` signs in, opens a note or path, and screenshots it at 1280 and 390 px in light and dark, running the shared layout check (`app/apps/desktop/scripts/web-e2e-layout.mjs`) before every shot and failing on any page error, console error, sideways scroll, or a screen still saying "Loading".

```bash
node .claude/skills/verify-noam/scripts/drive.mjs --note "HR/Policies/Remote work.md"
node .claude/skills/verify-noam/scripts/drive.mjs --path /v/demo-vault/review --name inbox
node .claude/skills/verify-noam/scripts/drive.mjs --note "HR/Policies/Remote work.md" --as diego@testorg.demo --only 390-dark
node .claude/skills/verify-noam/scripts/drive.mjs --path /v/demo-vault/review --name inbox \
     --mockup docs/design/inbox/mockup-optA-chips.png     # adds <name>-sxs-<variant>.png
```

Flags: `--note <path in the vault>`, `--path <url path>`, `--as <email>`, `--name`, `--only <1280-light,...>`, `--mockup <png>`, `--wait <css selector>`, `--full`, `--allow 403` (a member's expected refusals). The last line it prints is JSON with each file and its sha256.

Routes worth knowing (`app/apps/desktop/src/web/routes.ts`): `/v/demo-vault` Home, `/v/demo-vault/n/<docId>` a note, `/review` Inbox, `/kb` knowledge base, `/recent`, `/settings/<tab>`, `/settings/me`. Stable handles: `getByLabel("Email")`, `getByRole("button", { name: "Sign in" })`, `.cm-content` (the editor), the `aria-label`s on rail tools and menus. Prefer roles and labels over coordinates.

**A whole journey.** For an interaction (typing, a menu, a save, two users), write a probe of your own next to the evidence, modelled on the feature's `web-e2e-*.mjs` (each one's header says what it seeds and drives) and on `features/`. The feature scripts start their own server and **wipe** the database they are given, so point them at a scratch db: `DATABASE_URL=postgres://context:context@localhost:5439/context_verify_e2e node app/apps/desktop/scripts/web-e2e-inbox.mjs` (after `pnpm --filter desktop build:web`).

**MCP, as an agent.** `mcp.mjs` mints an agent token for the seeded "Docs steward" (preset `editor`, kept in the state folder) and sends one JSON-RPC call:

```bash
node .claude/skills/verify-noam/scripts/mcp.mjs tools/list
node .claude/skills/verify-noam/scripts/mcp.mjs read_note '{"docId":"<id>"}'
VERIFY_NOAM_MCP_PRESET=reader node .claude/skills/verify-noam/scripts/mcp.mjs edit_note '{...}'   # should be refused
```

Any other method name is sent as `tools/call`. The tool list is pinned by `app/apps/server/tests/mcp-tool-inventory.test.ts`.

**The database**, for side effects: `instance.env` in the state folder holds `database_url`. Read it with `psql`; never write to it to make a journey pass.

**The Mac app** (Tauri) cannot be driven from a Linux container. `app/apps/desktop/scripts/web-e2e-mac-shell.mjs` drives the same screens with a Tauri stand-in; say so when that is all a proof covered.

## Evidence

Screenshots and probe output go to `$VERIFY_NOAM_EVIDENCE` (default `${TMPDIR:-/tmp}/verify-noam-evidence`); cleanup copies the server log there and never deletes it. For a PR, copy what the reviewer needs into the project's shared folder or the PR, never into the repository unless the change is a design doc.

What counts as proof here, from how Noam has actually been verified:

- **The real path.** Sign in through the form and click what a person clicks. No test-only endpoints, no setting React state, no stubbed server routes except the two Ask routes when the run has no model key (say so).
- **Action and result.** Capture the screen before and after, and the side effect: the row in Postgres, the stored Yjs update growing, the second browser seeing the edit, the MCP response.
- **UI changes: 1280 and 390, light and dark**, the layout check clean on every shot, no sideways scroll, and a side-by-side against the mockup the owner picked (`docs/design/<feature>/`, whose README holds the parity list). Name every difference you see in words. "Matches" without a side-by-side is not a proof.
- **Permissions both ways.** Whatever an owner can do, check a plain member (`diego@testorg.demo`) is refused or sees less, in the UI and in the API answer.
- **A verifier writes its own probe.** Re-running the writer's script proves only that the script passes. Drive at least one path the writer's script does not, and write the verdict as P0 / P1 / P2 findings tied to a line: a verdict line with the head SHA, then findings, then what you checked and found fine.
- **Tests too.** `pnpm test` from `app/` runs everything; the server suite needs Postgres and wipes its database, so give it `DATABASE_URL=.../context_verify_tests`. One known failure on main: `tests/persistence.test.ts > loadDocDiff ... caches a doc's state vector` (listed in `.factory/project.json`).

## Cleanup

```bash
bash .claude/skills/verify-noam/scripts/cleanup.sh             # stop the server, keep the db for a rerun
bash .claude/skills/verify-noam/scripts/cleanup.sh --drop-db   # also drop context_verify_<port>
```

It stops only the process group launch.sh recorded (never by name), copies the server log into the evidence folder, and removes the state folder. Run it after every failed attempt too. Set `VERIFY_NOAM_PORT` to clean up a second instance.

## Feature map

`features/README.md` lists the mapped features and, for each area, the browser script that already drives it. When a screen changes, update its feature file in the same pull request.
