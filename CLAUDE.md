# Noam

**Context** is the permanent internal codename; **Noam** is the brand. A local-first desktop "second
brain" where notes are plain `.md` files on disk that an AI can edit directly **and** that teammates
edit together in real time. Every OSS competitor does one or the other; the whole product is the
*bridge* between them.

- All product docs live under `docs/` (only this `CLAUDE.md` and `AGENTS.md`, which holds the PR review guidelines automated reviewers read, stay at the repo root).
- Docs index: `docs/Noam.md` · live build status: `docs/STATUS.md` · branding policy: `docs/BRANDING.md`
- Specs (source of truth for design): `docs/specs/00`–`04` + `docs/specs/REQUIREMENTS.md` (the 12-requirement yardstick)

## System landscape (what lives where)

Three pieces; this repository holds the first two.

- **Desktop app** (`app/apps/desktop`) — the product people install. Releases are cut by
  the manual-dispatch `Release` workflow into a draft GitHub Release; publishing it is what
  installed apps auto-update from (per-user toggle + a managed IT policy can disable
  checks). macOS releases use Developer ID signing and Apple notarization. See
  `docs/RELEASE.md`.
- **Backend server** (`app/apps/server`) — self-hostable Node + Postgres source. There is no
  managed instance operated by this project; every user deploys their own server to their own
  cloud environment and enters that server's URL in Settings. Self-host/deploy guide:
  `docs/DEPLOY.md`.
- **Website** — lives outside this public repo, at [noamapp.io](https://noamapp.io); that is
  the only mention this repo gets.

**Boundary rule:** this repository is intended for publication. Never commit anything about private
infrastructure — hosting/provider accounts, deploy config for anyone's specific instance, domains/DNS,
dashboards, billing, or secrets.

## The one idea to hold in your head

`.md` files on disk are the **durable source of truth**. A per-note Yjs **`Y.Text` holding the raw
markdown string** is the **live source of truth** while a note is open/syncing. A bidirectional bridge
keeps them equal — both directions apply as CRDT *operations* (never whole-file overwrites), so a human
typing and an AI rewriting a paragraph **merge** instead of clobbering.

Two invariants everything depends on:
- **Key by `doc_id`, never by path.** A note's identity is a stable UUID shared across the `.md` file,
  the Yjs doc, the SQLite row, and the Postgres `notes`/`files` row. Renames/moves must never fork a note.
- **The server stores binary Y.Doc only.** Markdown never travels the wire — only opaque binary Yjs
  updates. Each client re-derives its own `.md` files and search index.

## Repo layout

Monorepo at `app/` (pnpm workspaces + Turborepo; pnpm pinned via `packageManager`, activate with
`corepack enable`); all docs and specs live under `docs/`.

```
app/
├── apps/desktop/   Tauri v2 app. Rust core (src-tauri/) + React/Vite/TS UI (src/)
└── apps/server/    Node/TS: Hono HTTP + Hocuspocus WS + Postgres + Better Auth + MCP
docs/               Noam.md (index) · STATUS.md · specs/
```

**Division of labor:** Rust owns *all* disk I/O and a derived SQLite index. The React/TS layer owns the
note buffer via the md↔CRDT bridge and all networked sync. The UI never touches the filesystem directly —
it calls typed Rust commands (`src/lib/ipc.ts`) and hits the server over HTTP (`src/lib/api.ts`).

## Build & run

Prereqs: Node ≥ 22, Rust/cargo, Docker (for Postgres). Run `pnpm install` once from `app/`.

**Server** (from `app/apps/server/`):
```bash
cp .env.example .env      # change JWT_SECRET for anything real
pnpm run db:up            # Postgres 16 in Docker, host port 5439
pnpm run migrate          # apply migrations/*.sql in order
pnpm run dev              # tsx watch; HTTP :3010, Hocuspocus WS :3011, GET /health
```

**Desktop** (from `app/`): `pnpm run dev:desktop` (= `pnpm --filter desktop tauri dev`; Vite on :1420).
Build: `pnpm run build:desktop`.

## Test

- Everything: `pnpm test` from `app/` (= `turbo run test`, both workspaces; desktop's task is
  content-hash cached, server's never is — `apps/server/turbo.json` sets `cache: false` because it
  mutates the shared Postgres).
- Server (`app/apps/server`): `pnpm test` (vitest). **Requires `db:up` + `migrate` first.** Runs serially
  against a shared Postgres (`fileParallelism: false`).
- Retrieval evals (`app/apps/server`): `pnpm run eval:retrieval` (also part of `pnpm test`). A gold question
  set over the demo workspace, asked through web search, MCP `search_notes` and the Ask; prints recall@5/10,
  MRR, Ask citation accuracy and latency as a table to paste into a retrieval PR, fails below its recorded
  floors, and asserts pages a person cannot read are never retrieved or cited. See
  `tests/evals/retrieval/README.md`.
- Desktop TS (`app/apps/desktop`): `pnpm test` (vitest, node env). The bridge suites (`echo`, `concurrent`,
  `rewrite`, `roundtrip`) are the crown jewels — they gate correctness of the whole product. The sync
  `integration` test is env-gated (`CONTEXT_IT=1`, needs a live server).
- Desktop Rust: `cargo test` in `src-tauri/` (unit tests inline per module + `tests/index_integration.rs`).

> ⚠️ Running `pnpm test` in `apps/server` wipes the dev DB (users/orgs/vaults). Re-seed afterward.

## Architecture by layer

### Desktop — Rust core (`app/apps/desktop/src-tauri/src/`)
Commands registered in `lib.rs`; `AppState` (`state.rs`) is one `Mutex` over `{ vault, index, watcher }`.
Errors: single `AppError(String)` (`error.rs`).
- `vault.rs` — path safety (`resolve_in_vault` rejects `..`/absolute/escape); ignores `.context/`, `.git`, dotfiles.
- `tree.rs` — recursive walk to nested `TreeNode`; surfaces `.md`/`.html` only.
- `notefile.rs` — **atomic writes** (temp + rename), `sha256_hex`.
- `parse.rs` — `parse_note` → title / tags / `[[wikilinks]]` / frontmatter. `derive_title`
  (frontmatter `title:` → first H1 → stem) is the **index/search/wikilink** title — `index.rs`
  resolves links by basename *then* title and `notes_fts` has a title column — while the **UI
  displays the filename stem** (`src/lib/notePath.ts noteLabel`); that asymmetry is deliberate
  (`aliases` would unify it later). New notes are created **empty** (`notefile.rs create_note`).
- `index.rs` — SQLite at `<vault>/.context/index.sqlite` (WAL): `notes` (id=`doc_id`, path UNIQUE),
  FTS5 `notes_fts`, `tags`/`note_tags`, `links`, `folders`, `yjs_updates`, `yjs_snapshot`. Notes keyed by
  `doc_id`; `rebuild` preserves ids and never wipes the CRDT tables; `rename_note` rewrites paths by id so
  backlinks survive moves.
- `watcher.rs` — `notify` recursive watcher, 150ms-debounced (1000ms ceiling), emits ONE batched
  `files-changed {changes: [{path, kind}]}` per drain. `kind` is `modified` | `removed` | `tree`, derived
  from an existence check rather than forwarded from `notify` (whose event kinds and rename pairing we
  deliberately ignore); a rename therefore arrives as an unpaired `removed` + `modified` in one batch.
- `attachments.rs` — path-validated binary I/O under `attachments/`; never enters the note/CRDT pipeline.
- `keychain.rs` — `keyring` crate, service `com.noam.app`; trait-based so tests use a fake.
- `agents.rs` — the Ask panel's local agents (Claude Code, Codex, Pi). Detection searches the **login
  shell's** PATH (`$SHELL -l -i`), because a Finder-launched macOS app only has launchd's bare PATH; the
  merged PATH is passed to the child so npm `#!/usr/bin/env node` shims find `node`. Rust owns argv and
  every flag removes tools; each run gets an empty scratch cwd and streams stdout over a Tauri `Channel`
  (not an event). Edits come back as a `<noam_edits>` block parsed by `src/lib/ask/localAgents.ts` into
  ordinary review proposals.

Tauri events to the UI: **`vault-opened`** and **`files-changed`** (the only two).

### Desktop — the bridge (`src/lib/bridge/`)
Pure TS with dependency-injected I/O so it runs under vitest in Node. `adapter.ts` wires production I/O.
`noteBridge.ts` = one `Y.Doc` with a single `Y.Text("content")` per note. Transaction origins:
`ORIGIN_DISK`, `ORIGIN_EDITOR`, `ORIGIN_REMOTE`.

**Loop avoidance — two guards you must never break:**
1. `onTextChange` ignores `disk`-origin transactions (don't write back what we just read in).
2. `lastWrittenHash`: egest hashes the bytes *before* writing; ingest drops any file read whose hash
   equals it (our own echo).

- **Ingest (disk→CRDT):** debounced 150ms; diff current serialization vs file (diff-match-patch), apply as
  `Y.Text` insert/delete under `disk` origin. A large diff ratio (>0.6, e.g. an AI whole-file rewrite)
  takes a recovery snapshot first.
- **Egest (CRDT→disk):** debounced 300ms; set echo hash, atomic write (Rust re-indexes on write).
- CRDT persistence: every `doc.on("update")` appends to the SQLite log; compact into a snapshot past ~64 updates.

### Desktop — sync (`src/lib/sync/`)
- `docSession.ts` (`syncManager`) — owns the registry, current `DocSync`, presence, attachments.
- `syncManager.ts` (`DocSync`) — `HocuspocusProvider` over the bridge's `Y.Doc`; doc name
  `vault:<vaultId>/note:<docId>`. Token is a **function** re-minted per (re)connect via `POST /api/sync-token`;
  403 → `no-access`. WS URL derived from the server URL (`deriveWsUrl`): ALWAYS same-origin
  `ws(s)://<server>/sync`, like the vault channel's `/vault-sync`. (It used to bump an explicit
  `:3010` to the dedicated `:3011`, which broke every single-port self-host — the Compose bundle
  publishes only 3010 — so content never uploaded while structure synced fine, #79.)
- `startup.ts` (`decideSeed`) — **split-brain rule**: when signed in, pull from server FIRST, then seed a
  local orphan only if the doc is still empty. Reversing this causes permanent divergence.
- `registry.ts` — reconciles local vault ↔ server vault/folders/notes, persists the doc-id map to
  `.context/config.json`, materializes server-only notes create-only (`write_note_if_missing`) and then
  fills them in from THIS device's local CRDT when it has one (`InboundHost.materializeContent` →
  `NoteBridge.writeThrough`); with no local CRDT the file stays 0 bytes and hydrates lazily on open or
  from the vault channel's backfill. Each path it creates is remembered for exactly one watcher echo
  (`consumeMaterialized`), so the app's own placeholder is never mistaken for an external edit.
- `tokenRefresh.ts` — re-mint 60s before JWT expiry. `attachments.ts` — content-hash (sha256) diff, upload/download.
- **External writers are first-class** (`handleLocalFileChanged` in `docSession.ts`): a watcher event for a
  non-open note routes to the sync layer — unmapped/structural changes trigger the debounced registry pull
  (register + upload), mapped notes get a debounced `ContentUploader` run with `force` + `ingestFromFile`
  (diff-merge the file into the CRDT via `NoteBridge.ingestNow`, echo-guarded fast-path skips our own egest
  echoes; the `divergedDocs` set forces a connect for out-of-band merges by resident bridges / cold applies).
  `NoteBridge.hydrate` also ingests the file on reopen when it moved on while the doc was closed.
- **Disk deletes ARE propagated** (`SyncManager.drainDiskDeletes`, #93), after a `DISK_DELETE_GRACE_MS`
  (2.5 s) window that filters everything which merely looks like a delete: a `modified` for the same path
  cancels it (an editor's unlink-and-rewrite save, a rename-back), the file is re-checked on disk
  (`ipc.noteExists`), and a pending delete whose doc text hashes equal to an unmapped file that appeared in
  the same window is a RENAME — `registry.renamePath` + `ipc.rebindNoteId` keep the `doc_id` (a batch that
  queued a delete also defers its registry pull, or the new path would register as a second note first).
  Survivors write the doc's text to `.context/trash/<stamp>/` (`ipc.writeTrashCopy`) and then call
  `registry.deletePath` — the SAME soft delete the sidebar's Delete makes, never `ipc.deletePath` (the file
  is already gone). Three refusals: a doc that is not `isPushed` (its only copy may be local), a session
  that is not yet live (`liveSince` = vault channel `synced` + one completed pull, so a missing file at
  startup re-materializes instead), and more than `max(5, ceil(mapped * 0.2))` deletes in one window —
  which abandons the whole batch and reports it, because an unmounted volume looks exactly like a bulk
  delete. The ingest side is guarded too: a 0-byte file never clears a populated doc
  (`allowTruncateFromDisk`, default false).
- **`ready.empty` is filtered against disk** (`SyncManager.settleServerEmpty`): the server names every
  readable doc it holds no CRDT for on each connect, but a doc whose LOCAL file is empty too has nothing
  to push — it is marked pushed + badged synced and never queued (a vault with 307 zero-byte `_Index.md`
  stubs used to "re-sync 307 notes" on every reload). Files over `MAX_NOTE_BYTES` (10 MB, the server's
  `MAX_NOTE_MB`) fail once, permanently, without a socket (`permanentFailures`) instead of being rejected
  by the server on every reconnect.
- **`ready.behind` is the other authority** (`SyncManager.handleServerBehind`, #98): the server's backfill
  diff (`loadDocDiff`) treats a client whose state vector *covers* the server's as up to date — unequal is
  not behind — and flags `clientAhead` when the client holds ops the server never received; those docs are
  named on `ready.behind` and queued for a push exactly like `ready.empty` ones. Before this, 40 notes with
  unflushed local edits re-downloaded a 2-byte empty diff on every connect ("Syncing 40/40" on each
  reload) and the edits never left the device.
- **`ready.revoked` is the third doc list** (`docSession.handleServerRevoked`): on every connect the
  server names the docs the client's own hello manifest claims that are NOT in its readable set
  (`vault-channel.ts revokedFromManifest`, `REVOKED_CAP` 2000, pure set arithmetic, no query) — bounded
  by what the client holds, never by the vault. It fires ahead of `setStatus("synced")`, because that
  flip arms the pull the authority is meant to cover; that ordering is what cleans up a member whose app
  was closed when the owner went Private, on their next launch. A revoked file leaves the disk only when
  all seven hold: both listings 200; the server ANSWERED the tombstone question; `isLive()`; an ACL
  signal ≤60 s old (`ready.revoked` or `reauth`); the group fits `revokeCap = max(20, ceil(mapped*0.5))`
  OR the server NAMED this doc; the access-check agrees where the cap lift is what saved it; and the doc
  is `pushed` or the file is empty. The named list is NOT a second opinion — `/api/notes` and
  `revokedFromManifest` both call `listReadableDocsInVault`, so it only catches a racy short answer; the
  real cross-check is `POST /api/vaults/:id/access-check` (`InboundPlan.needsAccessCheck`, measured on
  the revoked group BEFORE any refusal → `registry.confirmRevocations`, chunked in slices of
  `ACCESS_CHECK_MAX` — mirrored in `lib/api.ts`, pinned by `accessCheckBound.test.ts`), and a
  disagreement, an unanswered id, a throw on ANY slice or the 30 s `ACCESS_CHECK_TIMEOUT_MS` abort
  LEAVES the whole group (a refused id also leaves the named set via
  `InboundHost.revocationRefused`). The named set unions across the session
  (`handleServerReauth` never clears it; `onServerDrop` feeds the live path) and a truncated list keeps
  its 2000 as the allow-list. `folderLift` needs an authoritative pass that named nothing, and folder
  removal is empty-only. Removal is OUTRIGHT via Rust `delete_file` (`rel_path_is_ignored` FIRST, so
  `.context` AND `.context/config.json` are refused, then a directory refusal; `deletePath` stays the
  sidebar's recursive one) — unless this user AUTHORED the note, which goes to
  `.context/trash` (`authored`, learned in `syncStructure`, persisted in `.context/config.json` as
  `{ userId, docIds }` and honoured only for that user; item-Private still beats authorship). A revoked
  removal also `docStore.drop`s + `ipc.clearYjsDoc`s, so `ready` stops re-naming it. The deletion cap is
  never lifted.
- **Paths compare case-insensitively everywhere** — notes (`samePath`) AND folders in `planInbound`, like
  the server's `lower(path)` unique indexes and the outbound `registry.ts` adoption. A vault whose disk
  said `Projects/community` while the server said `Projects/Community` (with empty server folders under
  it) used to create and remove the same directories on alternate pulls, each pass re-triggering the next
  through the watcher's `tree` event: one idle client pulled the full registry every ~1.5 s (#98).

### Desktop — GitHub vault sync (`src/lib/github/` + Rust `github.rs`)
A vault can live in a GitHub repo (Settings → GitHub). Sign-in is the OAuth **device flow** (no client
secret; client id committed in `controller.ts`, overridable by `VITE_GITHUB_CLIENT_ID`; scope `repo`; the OAuth app must NOT expire tokens, since refreshing needs a secret); Rust does the two github.com POSTs (no
CORS there) and stores the token in the keychain as `github:token`. Everything else is TS against
`api.github.com`: `engine.ts` pulls the branch tree, `plan.ts` decides per path from three
`path → git blob sha` maps (base / disk / GitHub), `merge.ts` is a line diff3, and each pass ends in
ONE commit (blobs → tree on the head's tree → commit → fast-forward-only ref update; a moved branch
re-plans). The base lives device-locally in `.context/github.json` and is saved only after a pass.
Rules that matter: disk writes and trashes are **compare-and-swap on the blob sha** under the
`note_writes` lock (an editor egest mid-pass wins; the file waits for the next pass); deletes go to
`.context/trash`; a pass that would delete more than `max(5, 20%)` on either side stops
(`BulkDeleteError`) until the user says "Sync anyway"; a collision keeps ours in place and writes
GitHub's as `<name> (GitHub conflict).<ext>`. Only paths the sidebar surfaces are managed —
`paths.ts isSyncablePath` and Rust `is_syncable_rel` are ONE contract. GitHub writes reach an open
note through the watcher like any external editor, never through the CRDT, which is why a team vault
should link GitHub on one device only (two devices would both ingest the same remote change).

### Desktop — React (`src/`)
`store.ts` is a Zustand **UI view-state mirror only** (vault, tree, open note, auth/session, org members,
sync status, locks, prefs). Editor is CodeMirror 6 + `y-codemirror.next` (`yCollab`) — the buffer *is* the
markdown. In `collab` mode CM6 history/onChange are dropped so Yjs owns undo. Graph view is a hand-rolled
canvas force sim (no deps). Live-preview and inline-HTML rendering sanitize aggressively (drop
script/style/iframe, strip `on*`/`javascript:`). The editor's horizontal inset lives on **`.cm-line`**
via `--editor-pad-x`, never on `.cm-content`: `drawSelection()` reads the first line's padding and is
blind to the content element's, so a centring pad there made every full-line selection rect overrun the
margins — block replace widgets (which are `.cm-content`'s direct children) get the inset back through
the shared `cm-block-inset` class.

**Phone shell (iOS).** `lib/shellMode.ts` picks `desktop` | `phone-compact` (<700 px: iPhone, folded
iPhone Duo, Split View) | `phone-regular` (unfolded Duo, iPad); a desktop OS is always `desktop` unless
`localStorage["noam.dev.shell"] = "phone"`. `components/mobile/MobileShell.tsx` wraps the same note
surface in a slide-out side panel + sheets (Obsidian-style) or a sidebar layout, and `lib/mobilePanels.ts` `MOBILE_PANEL_HOMES` gives
every dock panel a home (typed `Record<PanelType, …>`, so a new panel must get one). Outside the shell,
open a panel with `requestMobilePanel`, never the dock. See `docs/MOBILE.md`.

**Presence (Phase 1 of the human-agent track).** `lib/presence/roster.ts` is the pure roster + decay
state machine (10 s heartbeat from `vaultSyncEngine`, 30 s stale, 90 s removal, immediate removal on the
server's `gone` frame; `docId: null` means online with no note open, NOT gone; invisible peers are never
shown). Frames carry the server-minted per-socket `connId`, and the roster keeps one slot per connection
under a userId: `gone` removes THAT connection, and the peer leaves only when their last one is gone —
otherwise the UI falls back to their most recent other device. Without that, one device closing hid the
same user's other device until its next heartbeat. Per-connection, not a per-process refcount, because
behind Redis the other device may be on another instance. The store keeps `participants` + `selfParticipantId` from `GET /api/orgs/:orgId/participants`;
`docSession.setParticipantIdentity` publishes the registry color + `participantId` in awareness and on
the vault channel, and receivers resolve `participantId` against their own registry copy (registry-signed
display), falling back to the asserted strings only for unknown ids. `lib/presence/color.ts` holds the
8-color colorblind-safe palette (no reds/oranges; `NOAM_VIOLET` reserved; `textOn` picks label text;
`__tests__/paletteCvd.test.ts` re-derives the CVD and contrast claims from the constant). The People panel
is the `presence` dock panel. `components/review/` + `lib/review/` are the suggestion diff loop (Phase 2 UI,
flag `noam.flags.suggestionsV0`, no proposal source until ADR 0001); its single-key grammar fires only with
focus inside a review zone and never from `.cm-editor` or a contenteditable.

Live preview reveals markdown at **two scopes** (`lib/editor/reveal.ts`): LINE for the markers that
shape a line (`#`, `>`, the task dash, block widgets) and TOKEN for inline ones (`**`, `==`, `%%`,
`` ` ``, `[]()`), where `tokenOwner` finds the inline node a marker delimits and only a selection
touching THAT node unfolds it. A blurred editor has no active line at all. Obsidian-flavoured syntax
lives in `lib/editor/ofm/` — note the node names `OfmComment*`, because `@lezer/markdown` already owns
`Comment`/`CommentBlock` and `configure()` silently skips a duplicate name. The editor's `#tag` rule
(`ofm/hashtag.ts`) and Rust's `TAG_RE` (`parse.rs`) are ONE contract: change one, change both, or a
tag becomes visible but unsearchable.

The **page editor** (S2b, `lib/editor/pageEditor.ts` + the pure `pageBlocks.ts`) hides block `^id`s at
LINE scope, draws hover handles (grip + "+") over the S2a block model, and moves a block as ONE transaction
(`planBlockMove`, re-parsed before it is applied; Ctrl/Cmd+Shift+Alt+Arrow moves by keyboard). The "/" menu
(picked option B: list + live preview) is the pure `slashItems.ts` — groups Basic / Layout / Media / Noam
(workflows join Noam), each item's icon, description and the exact Markdown it writes (`savedAs`, shown
under "Saved as" in the `slashPreview.ts` pane beside the list; no pane below 700 px). Every block writes
plain Markdown: Toggle = `> [!note]- Title` (a callout whose `-` folds it when the note opens,
`folding.ts collapsedCalloutEffects`), Callout = `> [!note] Title`, N columns = a `::: columns` fence with
`+++` between columns (`ofm/columns.ts`: a line-scan StateField draws it side by side, stacked below
700 px, raw while a selection touches any of its lines; livePreview's block widgets skip a drawn fence).
`insertMenu.ts` keeps the six kinds the gutter "+" and the phone sheet offer; `fileCard.ts` and
`relatedRecords.ts` are the attachment card and the ```` ```noam-related ```` view. Below 700 px there is
no hover gutter. Browser proof: `scripts/web-e2e-slash.mjs` (review seed).

Above the body sit two more block decorations, both React inside a CM6 widget (`lib/editor/noteHeader.ts`;
`updateDOM` returns **true** so the host node — and the focused `<input>` — survives a remote keystroke,
and the title widget's `eq()` compares only `{path, readOnly, hasFrontmatter, mode}`, never doc content):
- **The inline title** is the note's *filename*. Committing it is a **rename** (`store.renameNoteFileExact`,
  the no-dedup half of `renameNoteFile`), never a CRDT edit; an illegal or taken name is refused inline
  (`lib/editor/titlePlan.ts`) instead of being silently suffixed.
- **The Properties panel** replaces the frontmatter range. Every edit is a **minimal span replacement**
  (`lib/frontmatter/parse.ts` gives doc-absolute spans, `edit.ts` plans the changes) dispatched as an
  ordinary editor transaction, so it reaches the `.md`, the index and Yjs undo exactly like typing.
  YAML outside the supported flat subset is **never rewritten** — it renders as source under a banner.
  Per-vault types live in `.context/types.json`; the Visible/Hidden/Source mode is a device-local pref.
  `frontmatterView(state)` is the single authority for which of the three renderings the region gets —
  two block replaces over one range would throw.

`AccessPanel` treats the vault mode as **unknown until fetched** (`teamAccess: TeamAccess | null`;
`lib/teamAccessCache.ts` seeds the paint from localStorage but can never authorise a write, which
waits for the real GET) — falling back to Private flashed the opposite of the truth on every open of
a shared vault. `lib/accessMode.ts` `effectiveTeamMode` is the single authority for both the row
badges and the detail pane's tri-state, mirroring `permissions/resolver.ts` at the org level.

### Web client pages (`src/web/`)
The browser shell's non-note pages share the sidebar's page links (`.web-side-nav`) and a top bar
that names the page instead of a note (`NoteTopBar page`, no ⋯ menu, no note rail). **Inbox**
(`/v/:vault/review`, picked option A "one Inbox with To sort and To approve chips", mockup + parity list in
`docs/design/inbox/`, `Inbox.tsx`; it replaces the earlier Needs review list + preview page) is the MIDDLE
list column (380 px, `has-inbox`), and a row opens the real page beside it (`WebApp.tsx inboxKept`; picking a
list, the column's Close button or any page that is not a note puts the list back; on `/review` itself the
page column says "Pick a page on the left to read it here."). Its header is its name and count, nothing else,
then three soft chips: All, To sort, To approve. **To sort** reads `GET /api/vaults/:vaultId/to-sort`
(`useToSort`, in the open space's scope): the person's own new pages with no type. A row is the page's name,
how long ago, the start of its text, who made it ("You", or the agent's chip and "via MCP") and a strip:
"Looks like a **Meeting**" with Change and File it, or "No type yet" with Choose type. File it is the ordinary
`PUT /api/notes/:docId/property` with key `type`; Change / Choose type is a menu of the workspace's types
(the suggested one first) that files in one step and ends in "Leave it without a type"
(`PUT /api/notes/:docId/inbox { dismissed: true }`, this person's list only, the page untouched). The server's
index trails a write by about 2 s, so a filed page stays hidden for 15 s (`HIDE_MS`) and the type counts are
re-read 3.5 s later. **To approve** is the existing `GET /api/orgs/:orgId/needs-review` (`useNeedsReview`):
first the pages someone sent for approval, told by the feed's `request` (a page that went stale keeps that
state while its request stands), each with "<name> sent this for approval" and what they said; someone who
may approve it (`canApprove`) gets "Waiting on you" with Open and Approve and publish (an inline "Publish this
version?" first, then the approvals POST signed with the live revision the approval GET reports), everyone
else an In review pill and Open. After them come the pages that are only due a check (Overdue, Stale, Not
approved, Due soon), each saying why in plain words, with Snooze and Still accurate through
`POST /api/notes/:docId/review`. All is the pages to sort and the sent ones together, newest first, then the
checks; a page in both lists is drawn once, as its approval. The sidebar's Inbox number is the To approve
count alone (`inboxBadge`; the owner's call, 2026-11-27: pages to sort never add to it), in the space's scope. Below 700 px the Inbox takes the
screen on `/review` and an opened page covers it. Titles show the filename stem (`noteLabel`), never the
server's `title`. Every decision is in the pure `inboxModel.ts` (pills and reasons stay in `reviewModel.ts`).
Both lists are re-read each time the Inbox opens, and only the newest request may land. A list that could not be read says so on its chip (and on All) instead of reading as empty (`loadErrorText`), and To sort is read once more 3.5 s after the pages change, since a page's type is read off text that reaches the server a moment after the page does (a page the web makes with a type is kept out of the list for that moment). Not built from the
drawing: the change count on a row, the header's sort / view / "+", "from the Ask box", and a banner on the
opened page (a knowledge base page's own buttons are in its top bar). Browser proof:
`scripts/web-e2e-inbox.mjs` (demo seed, whose showcase adds three new pages with no type, two of them made by
agents, and sends two policies for approval) and `scripts/web-e2e-review.mjs` with server
`scripts/web-e2e-review-seed.ts` (pages only due a check; the script starts the server with
`FRESHNESS_SWEEP_MINUTES=0` so the seeded states hold); both run in Graphite, since Serenity draws the quiet column.
**The quiet column** (Serenity, wider than 700 px only, the refresh's PR 3b: option 2 "Quiet column", parity list in
`docs/design/serenity-refresh/README.md`; every other theme, and Serenity at 700 px and under, a narrow desktop window
included, draws the above unchanged; Serenity's phone Inbox is the next paragraph). One width rule decides it:
`web.css` holds the whole look in one `@media (min-width: 701px)` block, and React reads `NoteListColumn.tsx
useQuietList` = `listViewModel.ts quietList(preset, phone)` with `phone` from `sidebarRail.ts useRailPhone`
(`(max-width: 700px)`, where `main`'s own Inbox and list layout switches). The
Inbox and the page lists sit on the paper with hairlines, the row in hand a soft fill with a 2 px ink edge. An Inbox
row is its name, time and ONE reason line (`inboxModel.ts quietReason`: "Looks like a **Meeting** · You", "**Priya
Nair** sent this for approval: “…”", "**In review** · …" when it waits on someone else, "**Overdue** · last checked
200 days ago"), what the old row said in its tooltip (`quietRowTitle`); no strip words, pills, agent chips or "Waiting
on you". The actions are words (the main one `--verified-ink`), shown on the selected, hovered or focused row and
while it confirms (CSS `:hover, :focus-within`), always on touch (a tablet wider than 700 px); Tab from a row's name goes into them. The selected
row draws them under its line; any other row draws them over the right end of its reason line on its own opaque fill,
at its own height, so a hover never moves the list under the pointer (review round 1: a collapsing row once slid
another row's File it under a click), and only its main action plus a "⋯" holding the one beside it (the same menu
or button; `is-secondary` / `is-more` in `Inbox.tsx`; "Open" is left out since the row opens the page), so the reason
keeps 194 px of a 380 px column and 154 of a 340 (review round 2). The chips are a tablist (`inboxTabStep`: arrows,
Home, End). A row's menus (Change, Choose type, Snooze) are `main`'s `MenuButton`; off the quiet column `Inbox.tsx`
makes exactly `main`'s calls and classes, with one exception in every theme and width: Publish ignores a repeated
Enter (`ignoreHeldEnter`), so an Enter held on "Approve and publish" opens "Publish this version?" and never confirms
it. In Serenity, crossing 700 px redraws the column, so a row menu left open closes, and so does an open publish
question. The
chosen tab's underline paints 2 px on the hairline (the run reads it off the screenshot's pixels).
Browser proof: `scripts/web-e2e-list-serenity.mjs` (demo seed; with `WEB_E2E_MAIN_WEB` it also proves, against a
build of `main`, that Graphite and Paper & Ink match at 1280 and 390, that in Graphite at 390 (touch) and 699 (mouse)
and Paper & Ink at 390 Escape in a row menu, a menu pick and File it do what `main`'s do, and that Serenity at 390 with
touch and 699 with a mouse, light and dark, matches for All notes, a type's list and the knowledge base list; it
checks the 700 px line both ways with a page open, a hovered row, an open menu and a phone row's open choices; it waits
for room on the shared Postgres before it starts and waits for its servers to exit on every way out).
**The phone Inbox** (Serenity, 700 px and under only, the refresh's PR 3c: board option 3 "Peek sheet" + row actions
option A "opens inside the row", mockup `docs/design/serenity-refresh/phone-row-actions-options.html`, parity list and
write-count table in that README's "Phone Inbox"; every other theme, and Serenity at 701 px and up, draw the Inbox as
`main`). React decides it (`Inbox.tsx usePhoneInbox` = `inboxPhoneModel.ts phoneInbox(preset, phone)`) and sets
`.is-phone`, which scopes the whole look at the end of `web.css`. The sidebar's Inbox over an open page opens it as a
bottom sheet (`inboxOpensAsSheet`; `WebApp.tsx inboxSheet`): the page above dimmed and `inert`, a handle named "Close
Inbox", no header, Tab kept inside, Escape, the handle, the dim, Ctrl/⌘ K, Back or another page close it, picking a row
closes it and opens that page, both lists are read again when it opens, toasts show above it. On `/review` with no page
it is the full-screen list. A row is its name, time and one reason line (`inboxModel.ts quietReason`), then its action
line, the trigger first: "Change ⌄ · File it", "Choose type ⌄", "Snooze ⌄ · Still accurate", "Approve and publish"
(asks "Publish this version?" first, held-Enter guard kept), nothing on a page waiting on someone else; every target 44
px. A trigger opens the row's choices as chips under that line (`phoneActions`); a chip only selects, and the write is
the confirm that then appears beside the trigger ("File as Meeting", "Leave it without a type", "Snooze 7 days",
`confirmLabel`). No popup or sheet menu, no overlay. A row sent for approval says who sent it, not what they said
(`quietReason(row, now, { said: false })`, as the phone board draws it). The rules that keep a stray tap from writing
(`inHand`, `rowWrites`, `placeSettled`, `pressGate`): while a row is open the other rows' write buttons are grey and do
nothing; a row whose write is out takes no tap (its words `inert` and drawn quiet, `aria-busy`; its name, reason and time keep
their colours, review round 3) and cannot be opened; a written
row stays where it was, done and inert, at the height it had when the write landed (`min-height`) and with the choices
it had open, but only in the list it was written from while that list is on screen (`settlesHere`; a write that lands
after a tab switch draws nothing); and the one rule of time, the owner's call in review round 1 of PR #272: a pointer
press that BEGINS (its pointerdown's own `timeStamp`, never when a handler got to it: review round 5) under 400 ms
(`LAYOUT_SETTLE_MS`) after what is drawn under it changed writes nothing in the Inbox (`Inbox.tsx gate`): a write word
that ends up under a point where, less than 400 ms earlier, something else was, does not act. What changed is
OBSERVED, never listed by cause (`inboxUnderFinger.ts watchUnderFinger`, the comparisons pure in `inboxPhoneModel.ts`, review rounds 2 and 3): (a) the rows, a `ResizeObserver` on every row's and on
what sits above the list's whole box and a `MutationObserver` on the list's rows; (b) the Inbox's place on the screen, read every
frame (`placeMoved`: its box, its list's box, the window and the visual viewport at its scale, so a resize, rotation,
on-screen keyboard, zoom or a bar above the list); (c) what lies over its write words (`coverChanges`: each word's
points on an 8 px screen grid hit-tested whenever anything outside the Inbox changed or animates, and at every press,
so a toast, the sidebar sheet, the Search window or any layer coming, moving or going). (a) and (b) hold every press
(`moved`), (c) only presses inside the part of the screen the layer came to, moved over or left (`movedOver`); the
Inbox's own scroll of opened choices into view is stamped where it happens, and a person's scrolling stamps nothing.
The watcher runs only while the phone Inbox is on the screen (`InboxColumn` `shown`, from WebApp's `listInFront`, the
`list-up` class's own expression, or the sheet; review round 4): hidden behind an opened page, closed, unmounted or at
701 px and up, no frame callback or observer is left, and showing again counts as a move. The sheet's focus trap moves
focus on every Tab (`drawer.ts cycleTabTarget`) round the sheet's stops and, while a toast shows, its Dismiss after the
last one; the shared `drawer.ts tabStops` skips anything in an `inert`, `hidden` or `aria-hidden` subtree and anything
invisible or of no size (a written row's inert words made Tab leave the sheet).
Once the sheet or the list went, and when the phone Inbox comes or goes with the Inbox on screen (a rotation past
700 px), a press does nothing on the page beneath (`WebApp.tsx pageGate`, window capture listeners, on at every width);
from 400 ms a press acts on its first activation, and a key is never held. A press is judged by the moves of its own time (stamped up to 50 ms after it began); one stamped later, while it is held, does not cancel it when its click lands on the very button it began on, and a press that began on a word that could not write then (muted or busy) never writes. Presses are kept one to a pointer. One clock, `performance.now`, injected into
`pressGate`, which takes "press began at" and "moved at" as numbers; a press lasts only from its primary-button
pointerdown to its own click (`clickOfPress`: a click with `detail` 0, or another pointer's, is judged by no press and
acts; review round 6); a move is stamped when it happened, never earlier
(a resize at its event's time, a layer at the outside change that brought it, the sheet closing or a page opening
right after React commits it, else when an observer sees it). Browser proof:
`scripts/web-e2e-inbox-phone-serenity.mjs` (demo seed; with `WEB_E2E_MAIN_WEB` it proves Serenity at 701 and 1280 and
Graphite and Paper & Ink at 390 and 1280 match `main` element for element, replays every stray-tap gesture on `main`'s
build counting writes as they are sent (never more than `main`, never one from a single stray tap), times presses
around the 400 ms line with touch and a mouse, holds each write while its row and a neighbour are tried and presses
land 50 to 450 ms after it, re-reads that take out or add a page above the finger, holds writes across a tab switch
(into tabs that list the page too), replays every source of "what is under the finger" (a resize, rotations, zoom, the
column moving, the tabs growing, an overlay, the sidebar sheet, the Search window, a toast leaving on its own, by its
Dismiss or under a second one) with presses timed from the change, plus an idle minute and the person's own scroll,
and checks that Serenity's phone rows send and say what `main`'s row menus do; contrast read off the screenshot's
pixels, a busy row's included; the watcher's frame callbacks and observers counted in seven states against fresh
pages; Tab and Shift+Tab round the sheet with written, busy rows and toasts, and the other drawers' Tab against `main`;
a timed replay is rerun only for a press seen on the other side of 400 ms, never past a write to the wrong row or a
setup press that wrote another page; every write, setup presses included, is checked by its page; a press begun at
about 380 ms on a page kept busy 30 ms, so its handler runs past 400, writes nothing;
`WEB_E2E_ONLY=class,reread,slow,under,busy,life,focus,drawers,clicks` runs those cases alone).
**Home** (`/v/:vault`; its look is the Serenity refresh's PR 2: option A "Morning Briefing" on the desktop,
option B "Reading Room" below 700 px, mockups + parity list in `docs/design/serenity-refresh/README.md`; the
content model came from option B "Portal" and homepage option A "Featured + News", `docs/design/home-featured/`;
also where sign-in and `/` land when there is no last note) reads `GET /api/orgs/:orgId/home`. A **welcome
card** greets the reader by their own clock ("Good morning, Elena." / afternoon / evening, `homeGreeting`, no
name part when the name is missing or an email), then ONE line: the admin's banner message, else the default
welcome (`welcomeLine`; an admin on a Home nobody saved is told what to put there). The banner's **title is not
drawn on Home** (it stays in the Edit home panel and the API); the "Shown to everyone · edited by" footnote sits
quietly at the card's foot. Under the card, Featured then News on the left and **Find your way** in a 320 px
right column (grouped tiles, two per row), which drops under them when Home itself is under 900 px (a container
query on `.web-home`, so the page list beside Home counts too). **Featured** are up to three elevated cards
(cover, title, two-line excerpt, team bottom left, a blue Verified pill bottom right only when `verified`; no
"Featured" chip, no owner avatar), **News** one grouped card of rows ("team · date", a chevron and a whole-row
link only on a post that opens something; the All news page keeps its tinted megaphones). The top bar reads
"Home · Company space" (`homeTrailSub`, a team's or My notes' own name otherwise; the words after "Home" hide
below 700 px), and **Edit home** (or "Set up Home") sits on its right for owners/admins: `HomePage` portals it
into a slot `WebApp` passes as the page's `action`. Below 700 px there is no card: a plain greeting, then
"<workspace> · <weekday, month day>" (`homeDateLine`), the admin's message (never the default line), Featured as
a list (thumbnail, title, excerpt, "team · owner" `featuredMeta`, Verified pill), News by date (a short date
column, title, body, team) and Find your way as two columns of link lists; rows are at least 44 px tall. The
layout holds under every colour theme; only the wash and the cards' elevation are Serenity's (`--home-wash`,
`--home-card-bg`, `--home-answer-bg` in `theme-presets.css`; the amber "Approved text used" pill is
`--home-approved-text-*` in `tokens.css`). Nothing lands on Home by itself: the old What's new stream is the
**Recent changes** page (`/v/:vault/recent`, Everything / Verified / My teams over `GET …/whats-new`), reached by
one quiet line; `/v/:vault/featured` and `/v/:vault/news` list everything (`routes.ts HOME_SUB_PAGES`,
`homeHref`, a `Home ›` trail in the top bar). Every decision (greeting, lines, cards, news rows, feed rows, which
tiles show, https-only web links) is in the pure `homeModel.ts`; the sections are `HomeSections.tsx`. A card or
link the reader cannot open comes back `restricted` and is not drawn; image covers resolve through the vault's
blob list. Owners/admins (`canEdit`) edit it in the **Edit home** side panel (`HomeEditor.tsx`, picked option A:
Banner / Links / Featured / News tabs, one full `PUT /home` carrying `ifUpdatedAt`, so a save over an
agent's change is a 409 put in plain words); the draft ↔ PUT rules live in the pure `homeEditModel.ts`.
A link's or post's "Opens" field takes a note name from the open vault or an https URL, and a loaded note
link is sent back verbatim while its text is untouched, so a link to another vault or to a note this admin
cannot open survives a save. The panel is portalled to `<body>` (the page column clips fixed children).
Browser proof: `scripts/web-e2e-home.mjs` (review seed) and `scripts/web-e2e-home-serenity.mjs` (demo seed:
the columns at 1280 / 768, the phone's lists, 4.5:1 text in Serenity and Graphite, the proof screenshots).
The welcome card carries the **Ask bar** (`HomeAsk.tsx`; first picked as option B in `docs/design/home-ask/`,
restyled by the Serenity option A): a pill box with the sparkle and a filled accent "Ask →" button (a small
arrow below 700 px), the same `GET …/ask/status` and `POST …/ask` as the rail's Ask, with NO `docId` (Home has no
open note). Not set up or a refused model is a plain notice under a disabled box, with no suggestions; the
suggested questions are a short generic static list (vault-specific ones would need an admin-set list on the
server). The answer opens in a soft card under the bar (plain text with a left accent rule below 700 px); the
greeting's line and Edit home stay, only the footnote steps aside (`bannerChrome`). Over the newest answer a
small "<helper name> · from N approved pages" line (`answerByline`, the helper's name from Your helper), then
the text, where `[[wikilinks]]` open notes and carry NO source number (the owner's pick), then the sources **by
name** as quiet rows (filename stem + folders, never a number badge or a revision id) with their Approved, Not
approved, or "Approved text used" pill (when the note's own `GET /api/notes/:id/approval` says `draft`, at most 8
look-ups per answer); "Ask a follow-up…" keeps the earlier turns in the card and sends them as `history`. A date on a phone News row is read out too. With the page list open beside it, a Home under 520 px wide tightens its gutters and the Ask button is its arrow alone. Every decision is in the pure
`homeAskModel.ts`. Browser proof: `scripts/web-e2e-home-ask.mjs` (review seed; the browser answers the two Ask
routes itself, then the real server's "not set up").
A Home nobody has set up still greets everyone with the default welcome (and "Set up Home" in the top bar for owners/admins), and the
demo seed (`scripts/demo/seed-demo-org.ts`) writes a full Home (three Featured pages, three News posts)
through `writeHomeSettings`. The demo
seed also runs `scripts/demo/showcase.ts`: a small generic handbook of typed notes in team folders,
five teams with folder grants (one view-only), four identity-provider departments (one steward, a SCIM token, a pending invitation, sign-ins spread over weeks), backdated edits and approvals plus a governance policy
and a real `sweepOrg`, two factories (a recipe each and six requests between them, run through the real worker and review, `scripts/demo/factoryShowcase.ts`), two agents, two connected sources, the Sales knowledge base and the company's (35 full wiki pages in HR, Finance, Onboarding, IT & Security and Teams sections, written as Markdown under `scripts/demo/kb/company/` with cover banners, diagrams, tables and callouts; most verified, three drafts changed since, three overdue and two never published; pictures are original art from `scripts/demo/assets/kb/make_images.py`; `scripts/demo/kbShowcase.ts`), the owner's My notes, an egress allowlist of made-up model and tool
names narrowed in the HR and Legal managed spaces, two service identities with a token each (plaintext
thrown away) and a few refused egress-log rows, so
every web screen has data on the preview. Bulk notes are spread over five weeks that end a month ago,
so Recent changes leads with the recent work, none of them is "new" in the owner's Inbox and none is due a
review yet; the showcase then adds three new pages with no type (two made by agents) and sends two policies
for approval, which is what the Inbox shows.
**Vault settings → Features** (`/v/:vault/settings/features`, picked option B: preset cards, an editable
preset table, Preview as, plus option A's per-feature table under Advanced) is reached from the Settings item in
the space menu (above Sign out), which sends owners/admins to General (the role comes from `GET …/features/me`); on a settings URL the
sidebar shows the settings list instead of the tree. It reads `GET /api/orgs/:orgId/features`, the groups and
the members, and every change is one `PUT …/features` of the sections it touches, whose answer replaces the
screen; Preview as reads `GET …/features/preview`. Features are what people SEE, never what they can open.
Every decision is in the pure `featuresModel.ts`. Browser proof: `scripts/web-e2e-features.mjs` (review seed +
a member in a department).
**Vault settings, option A** (picked: one page per item, mockups + parity list in `docs/design/settings-admin/`):
the nav is `routes.ts VAULT_SETTINGS_ROWS` in the mockup's order (all nine rows are built; a row whose page
does not exist gets NO row, never a dead link); `/settings` lands on General. **General** (`GeneralPage.tsx`): name and icon read-only (nothing stores them), the
whole-vault mode through `GET/PUT …/team-access` — any change that would clear item settings or group
grants is confirmed with exact counts first and then sent with `clearGroupGrants` — the server's sign-in
methods read-only (`/api/auth-methods` + `…/scim-tokens`), and Delete (owner, name typed). **Members**
(`MembersPage.tsx`): Better Auth invite/list/cancel plus `/api/invitations/:id/send` (else a copyable
link), the join code (`GET /api/orgs/:orgId/join-code`, owner/admin, org-scoped; the old
session-active `GET /api/orgs/join-code` still works, both through `orgs.ts getOrCreateJoinCode`), role and removal through
`/api/orgs/:orgId/members/:userId` under the server's rules, department from the groups list, last active
from `…/activity`'s sessions. **Groups & departments** (`GroupsPage.tsx`, `/settings/groups[/:id]`;
below 700 px the list and the open group are two steps): membership read-only (it comes from SCIM),
"Has access to" from `team-access` group rows named by `access-tree`, stewards through
`PUT …/groups/:id/stewards`, the team's Part of and Lead as two pickers in place (picked option A,
`docs/design/team-spaces/`: `GET/PUT …/groups/:id/placement`, "Fixed by an admin" + "Use directory (name)",
a loop refused in plain words; `groupsModel.ts placementRows`), and a Sync tokens card (mint/list/revoke `…/scim-tokens`, the plaintext
shown once from page state); it opens the first department with access rows or stewards. General
re-reads `team-access` and re-plans right before a save (`generalModel.ts recheckChange`): changed counts
show the new confirm, and a 409 `group_overrides_present` is put in plain words. **Managed spaces**
(`ManagedPage.tsx`): the rules, the managed folders table, Mark a folder as managed, and a drawer
(portalled, `AdminBits.tsx Drawer`) for the owning department and the per-space model/tool switches
(all on, or an empty allowlist, = `null`, "follow the allowlist"; a list only narrows it) through
`PUT/DELETE …/managed-folders/:id` (Stop managing asks first). A space nested in another managed space shows
what EVERY space on its chain allows (`managedModel.ts chainAllowed`, as `egress/policy.ts` checks them all),
and the drawer greys out what an outer space refuses.
**Service identities** (`ServicePage.tsx`): the agents table, New service identity, and the open
identity's tokens; a minted `svc_` token's plaintext is held only in page state (`OnceToken`), never
re-read. Can reach = its group, its scoped folders and its agent's Access-panel grants
(`GET …/service-identities/:id/grants`). **Egress allowlist** (`EgressPage.tsx`, `?tab=log`): Models / Tools / Log, every change re-reads
`GET …/egress-allowlist`, applies its one add/remove to that fresh list (`egressModel.ts applyDelta`; Remove always asks first, `removeConfirmText`) and
sends ONE full `PUT` (which replaces the list, so a stale copy would undo another tab's change), used-by (the Ask's model, live service tokens) and Recent refusals from
`…/egress-audit`. The three load through one `egressData.ts loadEgressContext`. **Billing**
(`BillingPage.tsx`): `/api/billing/config` `enabled: false` shows "not set up" and nothing else; otherwise
plan, members, next invoice, the provider's portal (card and invoices live there), checkout, cancel at
period end and transfer (owner). Every decision is in the pure `generalModel.ts` / `membersModel.ts` /
`groupsModel.ts` / `managedModel.ts` / `serviceModel.ts` / `egressModel.ts` / `billingModel.ts`. Browser
proof: `scripts/web-e2e-settings-admin.mjs` (review seed + members, a department, a group, a SCIM token,
an allowlist and a refused audit row).
**Vault settings → Governance** (`/v/:vault/settings/governance`, picked option A: one full page) is the second
settings row. It reads `GET /api/orgs/:orgId/governance`, the groups, every vault's folders and
`GET …/managed-folders`, and every edit (interval table, stale criteria, feed recipients, the never-approved flag,
the AI mode) is ONE full `PUT …/governance` built by an immutable updater, whose answer replaces the screen and
whose `sweep` counts become the status line. A days field commits on blur or Enter and refuses a bad number in
place without saving (every days setting is a whole number from 1 to 3650, on the page and in `governance/policy.ts`;
migration 058 moved stored 0s to 1), and a refusal clears a "Saved" status line. Removing a folder or type rule
asks first in a small confirm window, "Remove the rule for <name>?" with Keep / Remove rule (`AdminBits.tsx
ConfirmWindow`, option C in `docs/design/remove-confirm/`; a bottom sheet below 700 px), and the boxes in each
column line up at one size whatever their words. The right-hand preview is the CALLER's own Needs review feed (`useNeedsReview`, reloaded
after each save), not another person's. Every decision is in the pure `governanceModel.ts`. Browser proof:
`scripts/web-e2e-governance.mjs` (review seed + a managed HR space, a group, and notes aged 200 days).
Above the folder table sits **By note type** (type, how it stays accurate, every, verified by): rows edit the
policy's `types` inside the same one full PUT (every updater carries the stored `types`, so nothing drops them).
**Note verification** (picked option A, mockup `docs/design/verification/`, `Verification.tsx`): a `GET /api/notes/:id/verification` + approval read
per open note draws the byline badge under the title ("Verified · <date>", or In review / Overdue / Obsolete …),
and the rail's check-shield (⋯ "Verification…" at phone width) or the badge opens one setup window, portalled to
`<body>`, a bottom sheet below 700 px. Verify PUTs a page rule ONLY when it differs from what applies now (never
pinning an inherited rule), then confirms: approval steps approve (sha256 of the editor text) when allowed, else
"Still accurate". An empty verifier list says who actually gets the review (`inheritedVerifiersText`: the
inherited rule's people, else the note's owner, the folder/vault rule's group by name, or vault owners and
admins). "Use type default" PUTs `rule: null`; only owners/admins get the verifier picker (non-admins
send none, the server keeps an admin's list); server refusals show inline in its own words. The Inbox lists a page
sent for review under To approve, and a page due a check carries its rule line ("HR · Approval steps"). Every decision is in the pure
`verificationModel.ts`. Browser proof: `scripts/web-e2e-verify.mjs` (review + sidebar seeds, a group, a member).
**The verified lock** (picked option A, mockup + parity list in `docs/design/verified-lock/`): on a governed
page that is not in My notes or a knowledge base, the byline reads avatar, "By <owner>", "·", then a filled blue
check-shield and "Verified" (`VerificationByline`); its tooltip says "Verified <Mon D, YYYY>" / "by <who> · next
check <date>" / "Click for details". Every other state keeps the tinted chip, including "Changed since verified ·
waiting on <reviewer>" for an `edited_after_verified` review. When the GET says `locked`, the editor is read-only
(the LiveNote `locked` prop drives the editability compartment), and editors (`canEdit`) get an "Edit" button in the
top bar. It opens a confirm, portalled, a bottom sheet below 700 px, whose "Edit page" POSTs
`/verification/edit` and turns the button into "Done". Unlocking changes nothing on the server except an audit row.
The unlock belongs to that page: opening another page (or coming back) clears it. While it holds, the web's
HTTP writes to that page (`setNoteIcon`, `setNoteProperty`) send `editVerified: true` (`editVerifiedFor`); a
`verified_locked` refusal anywhere else (a sidebar row, a database row, the Inbox) says to open the page and
choose Edit, and on the open page it points at its Edit button (`verifiedLockedText`). Done right after typing
reads the verification again once the server's window has passed (`recheckAfterDone`).
The page goes back to review only when the text really changes (see Verified lock below). The page is editable
for the moment between opening and the verification GET answering. Every decision is in the pure
`verifiedLockUi` / `verifiedTooltip` / `bylineAuthor` / `editConfirmText` in `verificationModel.ts`. Browser proof:
`scripts/web-e2e-verified-lock.mjs` (demo seed; 1280 and 390 px, light and dark).
Under Serenity (PR 3a, picked option C, `docs/design/serenity-refresh/`) the byline is the board's size (13 px, a
22 px avatar, the owner's name in ink), the soft blue shows only on hover or focus, the tooltip is a light card, the
other states' chips take the palette's `--state-*` colours, and on a verified page that opens read-only the
properties row under the title steps aside behind a hairline (the rail's Properties tool keeps them; Edit brings
the row back). CSS only, in `web.css`. Browser proof: `scripts/web-e2e-verified-serenity.mjs` (demo seed).
**Your settings** (`/v/:vault/settings/me`, picked option B: one full page, for everyone) is opened by the
person's name (with a settings icon) at the foot of the sidebar and by the space menu's settings item ("Settings" for
owners/admins, which goes to General; "Your settings" for everyone else, which comes here; a non-admin on a Vault settings URL is redirected here). Profile saves the name
through Better Auth `update-user` (email read-only; the participant colour is derived server-side and
not settable). Appearance is the device-local `lib/theme.ts` mode (Light / Dark / Match my system). It also holds Sidebar icons (`web/sidebarIcons.ts`, `localStorage["noam.web.sidebarIcons"]`: Plain, the default, one grey; Colour, each type's own), and under the Serenity colour theme the app is set in Inter and the sidebar draws no lines between its groups (`docs/design/serenity-refresh/`).
**Glass** (picked option 2, a slider; `docs/design/serenity-refresh/`) sets how much the Serenity chrome lets
through, from Solid (opaque, no backdrop filter) to Clear: one device-local level 0–100 (`localStorage["noam.glass"]`,
`lib/glass.ts`) that the pre-paint script in `index.html` writes as `--glass-filter`, `--glass-alpha-fixed` and
`--glass-alpha-share` on `<html>` for `serenity-chrome.css`; Medium (65), the default, is the palette's own frost, and
under another colour theme or Reduce transparency the row stays, off, saying why. Browser proof:
`scripts/web-e2e-glass.mjs` (demo seed).
**My notes** is the item-private personal space: while `features/me` enables `personal_space` the web
POSTs the idempotent `/api/vaults/:id/personal-space` once per vault open, draws a "My notes" row under
All notes (a `mine` list over `notes-list?folderId=`), and offers "Move to a team…" in the ⋯ menu of a
note inside it (a PATCH to a top-level folder; never another `My notes - …`). Password goes through
Better Auth `change-password` and keeps other sessions. Every decision is in the pure
`mySettingsModel.ts`. Browser proof: `scripts/web-e2e-settings.mjs` (review seed). Its second row,
**Your helper** (`/settings/me/helper`), is the Ask mascot's page (see Your helper below).
**The sectioned sidebar** (picked layout A, three columns: sidebar | note list | note, then the picked
sidebar v2, mockups + parity list in `docs/design/sidebar-v2/`) replaces the old bare tree. `WebSidebar.tsx`
draws Home, Inbox, Knowledge base, All notes and My notes as one top band, then Types, Starred,
Automations (factories), Agents and Sources each as its own band under a full-width divider
(picked option A "divider bands", `docs/design/spaces/README.md`; Settings is never a sidebar
row). Types is the only list of places and starts open, and so does Filters right under it (the person's
saved filters, see Filters below); every other group starts folded, and a click is
remembered per device (`noam.web.sidebar.collapsed`). There is NO folder tree, Folders band (the Mac app has one, see below), Views or
Archive row on the web: folders stay as plumbing (paths, grants, Move to…, the knowledge base's sections).
**Knowledge base** is ONE row, never a tree: it opens the front page of the knowledge base of the space
you are in (see Knowledge base front page below); My notes has no such row. **Rows carry no totals** (the
owner's call, 2026-11-27, undoing the count pill on every row): a list's count is in its own header once it
is open, and Inbox alone keeps a number, the pages waiting to be approved or checked.
The section order is the drawing's (`sidebarModel.ts DRAWN_SECTIONS`); a saved `order` is no longer
followed (nothing on the web reorders sections), a saved `hidden` still is. Agents are the registry's `kind: "agent"` rows (`GET …/participants`);
Sources are `GET /api/sources?orgId=` with a "5m ago" note (tooltip "Synced 5m ago"), listed only for owners/admins (others never call it; a 403
leaves the section out); both rows are static for now (no page to open). The
hidden sections come from `GET …/sidebar-prefs`, Factories, Agents and Sources show only while `features/me` enables
`factories_section` / `agents_section` / `sources_section`, and a section whose list endpoint fails is simply not drawn. A type, All notes
or My notes opens the middle list (`GET /api/vaults/:id/notes-list`, keyset "Load more", only the newest request lands),
remembered per vault (`noam.web.list.<vaultId>`); a note opened from it keeps the list beside it, and
below 700 px the list takes the screen only right after it is chosen (`list-up`) and steps behind
whatever opens next. Picking a list from the Inbox or Settings goes to Home, where the column shows.
Every browser run checks the layout before each screenshot (`scripts/web-e2e-layout.mjs`: a select's
chevron needs 24 px of room, no cut-off control text, nothing past the right edge). Features decide what shows, never what
opens. Every decision is in the pure `sidebarModel.ts`. **Spaces** (picked B1 cards + A2 scoping, mockups +
parity list in `docs/design/spaces/`): the top switcher (`WebChrome.tsx SidebarTop`) lists the person's
spaces as cards, three then "Show N more teams". There are exactly three kinds: the company (the vault),
each team the person is IN whose `/teams` row names folders in this vault (`memberCount`, `folders`, own
teams only), and My notes. The pick is remembered per vault (`noam.web.space.<vaultId>`); a team or My
notes scopes the sidebar to Home, Inbox, Knowledge base (a team's own; none in My notes), All notes,
Types and the person's Filters (`notes-list` and `/types` take `teamGroupId`/`folderId`, so a filter lists
only that space's pages; the inbox feed is filtered to the space's
paths) and New note lands in its first folder; teams are spaces, never a sidebar section. Every decision is in the pure `spacesModel.ts`. Browser proof: `scripts/web-e2e-spaces.mjs` (demo
seed). **Team spaces from the directory** (picked option A, mockups + parity list in
`docs/design/team-spaces/`): the switcher's teams come from `GET /api/orgs/:orgId/team-spaces` (the team tree;
the flat `/teams` list only if that read fails): own teams as cards ("All your teams · N people" for a lead
with teams under them, "Your team · N people"), "Teams under you" rows for a lead whose "N teams ›" fold opens the
teams inside in place (`spaceMenu`; the current team's chain is always open), "Teams above yours" rows,
then the company and My notes. A tree team ROLLS UP its subtree (its roots are every subtree folder,
lists pass `subteams=1`, New note lands in its OWN first folder, `Space.home`) and opens to its linked
home (`TeamHome.tsx`, decisions in the pure `teamHomeModel.ts`) instead of a list: breadcrumb trail
in the top bar, a Part of / Lead / People card (a roll-up: Lead / Teams / "N across M teams"), and
Knowledge base, Projects, Meetings and Working pages ("What changed this week" for a roll-up) from
`GET /api/vaults/:vaultId/team-spaces/:groupId/home`. Browser proof: `scripts/web-e2e-team-spaces.mjs` (demo seed). Browser proof for the sidebar: `scripts/web-e2e-sidebar-v2.mjs`
(demo seed; server `scripts/web-e2e-sidebar-seed.ts` is still what `web-e2e-verify.mjs` seeds with). The web's
tree data asks `GET /api/notes?flags=hidden`; rows flagged `hidden` (index pages and
folder companions, by `noam_kind`, never by filename) stay in that data so links and URLs still
resolve to them, but quick open and the note counts leave them out.
**Knowledge base front page** (picked option B "Wiki front page", `/v/:vault/kb`, `KnowledgeBaseHome.tsx`,
full width, no list column): "<Space> knowledge base", a line with the page and section counts, a search box
(pages whose name, preview, section or tags hold every typed word, not the whole text; Enter opens the first; search only, it does not ask),
one card per SECTION with its four most recently verified pages and "See all N", then Recently verified;
"+ New page" in the top bar for someone who writes drafts there. A section is the first folder under the
knowledge base (`kbHomeModel.ts sectionOf`; a page right under it is in General), cards biggest first and
General last, a section's icon guessed from its name (`sectionIcon`). "See all" or a page opens the middle
list (`ListSelection { kind: "kb" }`) grouped by section with the section scrolled into view; that list's
rows come from the same ONE read as the front page, `GET …/knowledge-base/:folderId/tree`, so a
published-only reader sees published pages and their approved text, and it sorts in the browser. It opens
calm, as drawn: name, preview and time, with tags, status and owner off until View turns them on
(`listViewModel.ts KB_LIST_VIEW`; only this list offers Group by Section). A space with no knowledge base
shows "Set up the knowledge base" to owners/admins (`POST …/knowledge-base`) and a plain line to everyone
else. Every decision is in the pure `kbHomeModel.ts`.
**Sections on the front page** (picked option A "On the front page", mockups + parity list in
`docs/design/kb-sections/`, `KbSections.tsx`): someone who manages the knowledge base (`canManage` on its
`knowledge-bases` row) gets a dashed "Add section" card after the last section, which opens a name box in
place, and a ⋯ menu on each section card: Rename (a small window) and Delete section, off with "Move its N
pages out first" until the section is empty. A section IS a folder right under the knowledge base, so the
three writes are the ordinary folder routes (`POST /api/folders`, the folder PATCH, and
`DELETE /api/folders/:id?ifEmpty=1`, see below) and every refusal is the server's, put in plain words by its
`code` or status. Names are checked first (`sectionNameProblem`: 60 characters, no `/ \ : * ? " < > |`, no leading or
trailing dot, no `.md`/`.html` ending (a section never shares a path with a page's file), never "General",
never a taken name). A section with no page yet shows only to managers
(`kbSections(tree, { withEmpty })`, "No pages yet."); everyone else's page is unchanged, and General has no
menu (it is not a folder). Change icon is not built: a section's icon is still guessed from its name. No
new agent tool: `create_folder` / `move_folder` / `delete_folder` already do all three, and
`list_knowledge_base`'s description says so. Browser proof: `scripts/web-e2e-kb-sections.mjs` (demo seed).
**Outline icons** (picked "outline icons with a colour you pick"; never an emoji or a picture, the owner's
call): a row, a card and the open page's own heading draw ONE lucide icon in one colour (`PageIcon.tsx`,
decisions in the pure `iconModel.ts`): the page's own `noam_icon: lucide:<id>` + `noam_icon_color` when it
has one, else its TYPE's icon and colour (`typeDefaultIcon`; a type nobody knows keeps one spare colour by
its name), else the plain gray page; an emoji icon falls back to the type's. So a new page starts with its
type's icon with nothing written. The heading's icon is read from the text in the editor
(`pageFaceModel.ts readPageFace`), so an agent's change redraws it. **Change icon** (the row menu, or a click
on the heading's icon; `IconPicker.tsx`, a bottom sheet below 700 px) opens on the drawing's 24 icons with about
120 more below by subject (`iconModel.ts ICON_GROUPS`, a list that scrolls inside the picker; all of them are
bundled, so nothing is fetched to draw it), "Find an icon…" over lucide's whole set (96 at most, listed icons
first) and seven colours. A colour is drawn in one of two shades (`ICON_SHADES`: the span carries `--icon-light`
and `--icon-dark`, the stylesheet picks by `data-theme`), each at least 3:1 on every preset's surface; each pick is one `PUT /api/notes/:docId/icon`, the row
redrawn once the server accepts it, and "Use the type's icon" clears it. Rows keep their chips on ONE line:
two tags (soft tinted chips, no outline), the rest behind "+N" with the names in its tooltip, the time and
owner giving way first (`listViewModel.ts rowChips`), the preview two lines at most. A list name of 12
characters or more ("Knowledge base") is never cut in a narrow column: the sort shows as its icon alone
(`longTitle`).
**Factory review** (`/v/:vault/factories/:id[/r/:rid]`, picked option B "Draft as a document") opens from a
factory row in the sidebar's Automations section; the sidebar then shows that factory's requests in three
groups (To review, In progress, Done) with Retry on a failed one and a New request form (title only,
`submittedVia: "ui"`, a fresh idempotency key per submit). The page shows one request's trace
(`GET …/requests/:rid`): the trail (submitted → each attempt → the review), the draft rendered read-only
through the editor's reading mode (never as raw HTML), and the sources it read as the factory owner,
with each one's approval state and which text was used. Approve publishes into the output folder;
Reject takes an optional reason and can save the draft as an eval case (a reason is then required).
Both send the draft's `expectedRevision`. A draft or source the viewer cannot read comes back
`restricted` and is never drawn; the footer only offers a decision when `canReview` and the draft is
readable. The page re-reads every 3 s while a request is queued or running. Every decision is in the
pure `factoryReviewModel.ts`. Browser proof: `scripts/web-e2e-factory.mjs` (review seed + a factory
created over HTTP, with `FACTORY_WORKER=on`).
**Ask** (picked option A, a rail panel "on this page") is the note rail's fourth tool (`AskPanel.tsx`). It
reads `GET /api/orgs/:orgId/ask/status` (not set up / model not allowed → a plain notice, box disabled) and
sends `POST …/ask` with the open `docId` and the earlier answered turns as `history`. Answers are text
(`[[wikilinks]]` open notes, `**bold**` only); other pages it read are chips. Suggested changes are a
numbered word-level diff (`DiffText`), and Apply is ALL of them as ONE editor transaction through
`LiveNote`'s `editHandle` (so Yjs undo and live sync), only while the editor is editable and its text's
sha256 still equals every suggestion's `revision` and the edits still plan (`planAskEdits`, the server's
`planEdits` ported); otherwise it is refused in plain words and nothing is written. One conversation per
(vault, page) for the whole signed-in app (`askThreads.ts`, held by `AskShared.tsx useAskThreads`), shared
with the floating card below. Every decision is in the pure `askModel.ts`. Browser proof:
`scripts/web-e2e-ask.mjs` (review seed; the browser answers the two Ask routes itself because the run has
no model key, with suggestions planned against the note's real live revision).
**Streamed answers** (picked option B "a quiet status line", mockups + parity list in
`docs/design/streaming-answers/`): every server ask on the web (rail, floating card, Home, selection) goes
through `ApiClient.askStreamed` (`Accept: text/event-stream`, read by `lib/askStream.ts`; a refusal or a
server that answers JSON is read as before). While a turn is in flight its line reads "<helper> · reading N
pages" (the open page left out, names in the tooltip) then "<helper> · writing", with Stop; the text writes in
with a soft caret (still under reduced motion), and the list keeps the newest text in view only while the
reader is at its end (`readerFollows`; someone who scrolled up is left there; never animated), and when the
answer settles it goes to the end only for a reader who was there (`scrollOnSettle`; a new question always
does; Home's answer never moves the page). Suggestions,
chips, Home's cards, `changes` and `suggestionsWithheld` come from `done` only, so the finished turn is
today's, and a stream's events land only while their turn is still being answered (`landStream`, the
reducer's `stream` action: whichever of Stop, an error and `done` lands first wins). An `error` event or a
broken stream drops the text and fails in today's words; Stop aborts the request (and the model call) and
keeps the text under "Stopped", never as history. **What stops a request:** Stop, Start over (offered while
a server answer is written too, `startOverOffered`; off while this Mac's own tool answers, which cannot be
stopped, `startOverEnabled`), and signing out (a full page load); on Home, also
closing the answer, a new question and leaving Home. Closing the card or the rail, leaving the note or
switching workspace does NOT: the (vault, page) conversation lives as long as the signed-in app, and the
answer is there on return, as on the JSON path. The selection box keeps "Thinking…" until `done`; Stop in the
rail or card is a shared turn action there (`SHARED_TURN_ACTIONS`), so the box stays to say it stopped. **The
answerer is the person's helper** (the owner's call in PR #263): the line, the rail panel's header (the
person's `AskMascot`, still, 18 px, where the sparkle was) and every message that names the answerer on the
server route ("… couldn't be reached", "This page changed after … read it", "Stopped before … finished") use
`askStreamModel.ts answererName` (the helper's name, "Peekaboo" while prefs load or failed). No turn stores
those words: a failure is kept as the server's code (`AskTurn.failure`, `refusal`) and put in words when drawn
(`turnErrorText`, `applyRefusalText`, the name passed in as a word, never replaced into a sentence), so a name
that arrives later renames the whole turn. The Mac's local
route keeps its tool's name, shows no Stop or status and does not stream (`AskTurn.local`). The model line
under the box still names the model. Every decision is in the pure `askStreamModel.ts`; the browser runs'
stand-in is `scripts/web-e2e-ask-stream.mjs`.
Under Serenity it is the quiet drawer (PR 3a, picked option B, `docs/design/serenity-refresh/`; `quietAsk`): 280 px
wide, headed "Ask", the question a soft bubble, the answer plain text with no name label once it has answered (the helper's line with its status and Stop shows
only while it reads and writes; a CLI on this Mac is still named, `askWhoShown`), and the chips become one folded "N sources" line per answer (`answerSources`,
`AskShared.tsx FoldedSources`) that opens to every page by name, the open page first as plain text, each other one
a link with #254's "Sections used" popover beside it (`sectionsHead("name")`). The box is a one-line pill
(`askPlaceholder`) with a round send button. The floating card, its phone sheet and the box under a selection (its
request as the bubble, its actions after what came back) share it; every other colour theme keeps the chips. A
source name's popover opens to its left and stays above the box you type in (`popoverPosition` honours `floor` on
that side too).
**Ask about this page** (picked option B1, a floating pill like Notion's, mockups + parity list in
`docs/design/ask-b/`, `PageAsk.tsx`): on every note (never Home, settings or the inbox) the mascot ALONE floats
at the bottom right, like Notion's floating head (the owner's call in PR 2): no circle, pill, background,
border or ring, only a soft drop shadow that follows its shape; 56 px in a 60 px hit area (48 in 52 below
700 px), at least 16 px from the edges, and the note column keeps bottom room so its last line scrolls clear.
It is named "Ask about this page" (`aria-label`, `aria-keyshortcuts`, no `title`); on hover or keyboard focus
the mascot grows ~18% up and left (a small bounce, none under reduced motion; never while the card is open, the hit area unchanged) and
a speech bubble beside it says "Ask Peekaboo anything" (the helper's name, `helperBubbleText`) + the shortcut
(`pageAskShortcutHint`: ⌘J on Apple platforms, else Ctrl J), gone while the card is open and not animated
under reduced motion; a rounded focus ring shows on `:focus-visible` only. It opens a ~350 px card above it
(a bottom sheet below 700 px). Ctrl/⌘ J toggles it from anywhere on a note, the editor included (CM6
binds nothing to it); a dialog that owns the keyboard keeps it, and with the rail's Ask open it focuses the
panel's box instead. The pill hides while the rail's Ask is open (one Ask on screen). The card and the rail
are the SAME conversation (`useAskThreads`, one status read via `useAskStatus`), drawn by the shared
`AskTurnView`/`Changes` (`AskShared.tsx`), so "Open in panel ↗" just opens the rail. Its five page actions
are plain questions through the same `POST …/ask` with the open `docId` (prompts in the pure
`pageAskModel.ts`, each naming the page so retrieval finds its neighbours); "What changed since I last read
it" adds `since: "last_read"` and shows the "N edits" the reads route counted (hidden when 0 or unknown).
`noteReads.ts useNoteReads` records a view of the open note after 1.5 s while the tab is visible (a note
loaded in a background tab is not read), again on leaving (another note, `pagehide`, the tab hidden;
keepalive); the changes action first awaits that visit's open (`flush`, sent at once if pending), since the
server freezes the baseline on it. The mascot (`AskMascot.tsx`, default design 2 "Peekaboo"; designs
1/3 are still drawings, one-line switch `ASK_MASCOT_DESIGN`) is alive through the pure, clock-injected
`mascotMotion.ts` (glances, blinks, ducks, taps, follows a pointer within ~320 px through ONE shared
listener, the front card wakes on pill hover / card open / every 15–30 s; `think` while asking, `happy`
for 1.6 s after); nothing is scheduled under reduced motion or while the tab is hidden. Its colours are
custom properties ON the mascot (`--mascot-front` = `--accent`, ink on Paper & Ink and the grey palettes
without a chosen accent; `--mascot-back` a softer mix; `--mascot-gap` the surface; `--mascot-eye`,
`--mascot-pupil`), set INLINE from the pure `helperModel.ts mascotVars(color, theme)` (`web.css` keeps only
a fallback). Browser proof:
`scripts/web-e2e-page-ask.mjs` (demo seed; the browser answers the two Ask routes, the read tracking is the
real server's, and it draws the mascot across every preset in both modes).
**Your helper** (picked option A, a Personalize window, plus option B, a settings page; mockups + parity list
in `docs/design/ask-helper/`) personalizes that mascot per PERSON (`GET/PUT /api/me/helper`, so it follows
them to every workspace): a name (default "Peekaboo", the mascot's own name; migration 051 moved rows still named the old default "Pip"; trimmed, ≤ 24), a card colour ("Match my theme" or six fixed
colours, each ≥ 3:1 on every preset surface in light and dark), an accessory (None or seven original SVG
drawings drawn INSIDE the Peekaboo back card's group, so they duck and peek with it; `MascotAccessory`) and
how it talks (Friendly / To the point / Analyst / Your own: typed text ≤ 1000, or "Use a page instead…").
`HelperPrefs.tsx` (`HelperPrefsProvider` per signed-in user, `useHelperPrefs`, `useMascotTheme`) loads it
once and a save replaces the shared copy, so every mascot (floating button, card header, phone sheet)
changes at once; the card greets "Hi, I'm Peekaboo. What can I help with on this page?" and its box says "Ask Peekaboo
anything…" (`helperGreeting` / `helperPlaceholder`). The window (`HelperEditor.tsx HelperWindow`, portalled,
a bottom sheet below 700 px) opens from a "✎ Personalize" chip on hover/focus of the card's mascot (always
shown on touch and phone): Done is ONE PUT then close; Esc or a click outside closes without saving, asking
first only when the draft differs (`closeDecision`); Reset puts the defaults in the draft. Nothing saves
before the saved copy has loaded: while the GET is out, or after it failed (a Retry, and Close in the window),
Done/Save are off (`canSaveHelper`), and when it lands every field the person has not touched takes the saved
value (`draftOnLoad`), so neither surface can PUT a draft built on the defaults. Esc inside the "Use a page"
picker closes the picker only. The page
(`HelperSettingsPage`, `/v/:vault/settings/me/helper`, the second row under YOUR SETTINGS,
`routes.ts PERSONAL_SETTINGS_TABS`) shows the preview left and two cards, and saves with a Save button. A
failed save shows the server's words and keeps the draft. The tone is applied server-side; the Ask request
is unchanged. Every decision is in the pure `helperModel.ts`. Browser proof: `scripts/web-e2e-helper.mjs`
(demo seed; the browser answers the two Ask routes and checks the request keeps its shape, and delays or
fails `GET /api/me/helper` to prove the load gate).
**Your settings › Connections** (picked option B, mockups + parity list in `docs/design/connections/`,
`MyConnectionsPage.tsx`, `/v/:vault/settings/me/connections`, the third row under YOUR SETTINGS, tab
`my-connections`): the AI tools that act as the person in this workspace (`GET /api/orgs/:orgId/connections/me`):
each browser sign-in (an MCP OAuth client: Claude Code, Codex, Claude Desktop…) and each older personal token,
with Disconnect behind an inline confirm (`DELETE …/connections/me/{signin|token}/:id`, the answer replaces the
list). "Add a tool" gives copy-ready setup pointed at the server's own `/api/mcp` (Claude Code's `claude mcp add` + `claude mcp login`,
Codex's `config.toml` block + `codex mcp login`, Claude Desktop's custom connector address, any other MCP tool
that signs in). No token is minted here: personal tokens are retired. Every decision is in the pure
`myConnectionsModel.ts`. Browser proof: `scripts/web-e2e-connections.mjs` (demo seed plus a seeded sign-in).
**Ask on this Mac** (the same page's third card, option B, Mac app only: `WebApp`'s `localAsk` host, which only
`DesktopWebApp` passes): "Who answers when you Ask" is The company's Claude / Claude Code / Codex, kept on this Mac
(`localStorage["noam.mac.askWith"]`). With a CLI picked, found (`detect_local_agents`) and allowed by the
workspace (`ownToolsAllowed`; a failed read counts as company only), a note's Ask (rail, floating card, selection)
runs that CLI through the classic runner (`lib/ask/localAgents.ts createLocalAgentBackend`, `agents.rs`) on the
open note as the editor holds it (`LocalAskRunner.openNote`), never `POST …/ask`; its `<noam_edits>` come back as
the web's suggestions signed with the sha256 of that text, kept only while they plan in order (`localReply`), so
Apply is the usual `applyAskTurn`. The status the surfaces read is set up and named ("Claude Code · runs on this
Mac", `onThisMac`); while the choice or policy loads nothing may be sent (`pending`). Every question re-reads the
policy first (`LocalAskRunner.recheck`, so an admin's switch to company only stops the next one in an open session),
the chosen CLI answers or the turn fails in plain words (never a silent switch to the server; the Published side of a
knowledge base page hands it the published text, answers only), a run past `LOCAL_ASK_DEADLINE_MS` (5 min) is cancelled, and the
card's "Look again" and an admin's policy save refresh the route too (`refreshLocalAskFacts`). "What changed since I
last read it" (hidden on the Mac route) and Home's Ask stay on the server. Every decision is in the pure `localAskModel.ts`. Browser proof:
`scripts/web-e2e-mac-ask.mjs` (demo seed, a Tauri stand-in that answers like the CLI).
**Vault settings › Connections** (picked option B + "Whose AI people can use" option A, mockups + parity list in
`docs/design/connections/`, `AdminConnectionsPage.tsx`, `/v/:vault/settings/connections`, the row after Service identities):
one read, `GET /api/orgs/:orgId/connections`. Two groups of cards (Sign-in and people: company SSO, Account sync,
Google, Email and password; AI: Anthropic, Company agents) with the server's real status; SSO and Google open a
drawer with this server's redirect / tile addresses to copy and the env lines to set (sign-in is read at startup, so
it is not typed into the page); Account sync and Company agents open their own settings pages. Anthropic's drawer
stores the Ask's key (`PUT/DELETE …/connections/ai/key`, never read back, last four shown). "Whose AI people can
use" is two radios and Save; "Only the company's AI" asks first with the live sign-out counts. With it on, Your
settings › Connections shows a lock notice and no setup to copy (`ownToolsAllowed`). Every decision is in the pure
`adminConnectionsModel.ts`. Browser proof: `scripts/web-e2e-admin-connections.mjs` (demo seed).
**Ask on a selection** (picked option B2, mockups + parity list in `docs/design/ask-b2/`): the comments
selection toolbar (`lib/editor/comments.ts`, `CommentCallbacks.onAsk`) gains a sparkle **Ask** after Comment,
only while the page's Ask is set up and its model allowed (`selectionAskOffered`, which the web reads with the
status alone each time the toolbar is drawn); the toolbar itself only shows for one non-blank range (`comments.ts`).
On a desktop it opens a box UNDER the selection: a CM6 block widget after the selection's last line
(`lib/editor/selectionAsk.ts askBoxField`) whose persistent host element `SelectionAsk.tsx` portals React into;
the selection itself collapses and is drawn as a mark. Chips (Rewrite clearer, Make shorter, Fix spelling and
grammar, Turn into a list, Explain this; a view-only note gets Explain this / Summarize this) and an "Ask about
the selection…" box send through the SAME `POST …/ask` with the open `docId` and `selection` (the exact
selected text; the server checks it is in the note), into the SAME (vault, page) conversation, whose turn
carries the quote (`AskTurn.quote`, shown above the question in the rail and the card). Proposed edits are
drawn as TRACKED CHANGES, decoration only (struck red mark over what goes, green `<ins>` widget of what comes;
`trackedRanges` maps the planned ops back onto the original text through one composed ChangeSet), so nothing
reaches the Markdown, Yjs or a teammate before **Keep**, which is the rail's Apply (`applyAskTurn`: ONE
transaction through `editHandle`, revision + plan re-checked). The ranges map through edits; an edit that
touches one drops the drawing, and any edit makes Keep refuse ("This page changed after Claude read it…").
Discard (also Esc or a click outside while a change is pending, and the box going away with its note or
view) rejects the turn and removes the drawing; Apply/Reject on the same turn in the rail or card is not an
outside click (`SHARED_TURN_ACTIONS`). Try again rejects it and re-asks about the selected range AS IT IS NOW
(`retrySelectionRequest` over `SelectionAskSession.currentQuote`), so a teammate's edit inside it never leaves
every retry on a `selection_not_in_note`; a deleted range asks for a new selection. A no-edit answer is text in
the box with the "Used" source chips (`CitedChips`). Read-only: answers only, never Keep nor the rail's Apply
(`AskPanel` passes `canApply` from the editor), with a plain note. Below 700 px the toolbar is Copy
| Comment | Ask (kept 16 px in from the edges, `comments.ts phoneTooltipSpace`) and Ask opens the page card's bottom sheet with the selection pinned as a quote above the
box (`PageAsk` `quote`), the selection chips, and the shared diff with Apply/Reject; inline tracked changes are
desktop only. Every decision is in the pure `selectionAskModel.ts`. Browser proof:
`scripts/web-e2e-select-ask.mjs` (demo seed; the browser answers the two Ask routes, suggestions planned
against the note's real live revision).
**Ask citations' sections** (#204, picked option B "page chip, sections on hover or tap", mockups, side-by-side images
(`scripts/citations-side-by-side.mjs`) and parity list in `docs/design/ask-citations/`): the rail's and the floating
card's source chips and Home's source cards stay as they were; a source whose citation has `passages` shows them on
hover or keyboard focus in a portalled popover, or, on touch and below 700 px, in place under it on the first tap (a
second tap opens the page at its top). The popover opens above every row of chips, inside the rail or card (to the left
of a Home card), else below them but above the box you type in, else on the roomier side shortened to fit
(`askCitationsModel.ts popoverPosition`), so it never covers its own chip; about five sections show and the rest scroll
inside it. Each section is its heading trail without the first `headingPath` segment (the server's title) and the
passage's quoted `excerpt`; two same-named sections with different quotes stay two. A click on a section, or on the chip
itself (its best section), calls `requestSectionJump` then opens the page. Keys (`AskSources.tsx`): Escape belongs to a
popover only while focus is on its chip or inside it (it closes the popover and refocuses the chip before the card's or
the selection box's Escape sees the key); a popover opened by hover takes no key and closes as soon as focus moves
anywhere; Tab / Shift+Tab from inside it go on from the chip's place in the page; arrows, Home and End keep the focused
section in view (inside the popover's list, or the sheet for the in-place list). A surface that closes on an outside
press treats only the popover of ITS OWN source as inside (`inSourceSections(target, surface)`, matched by
`data-sections-trigger` / `data-sections-for`). `lib/editor/sectionJump.ts` (on the live editor, the reading view and
`KbPublishedDoc`) finds the section in THAT view's text with the pure `lib/editor/sectionTarget.ts locateSection`: block
id first, then the heading trail over `@noam/contracts/blocks` with headings named by the chunker's own `headingText`
(re-exported by `@noam/contracts/excerpt`), of several such headings the one whose passage the excerpt quotes, else
nothing and the page stays at its top. It reads only the candidate section(s) the way the server reads a passage
(`@noam/contracts/chunks sectionUnits`, each unit one `plainLine`, joined by spaces) and lights the lines where the
server could have cut the cited excerpt: starting at a word, either quoted whole up to a word's end or cut there by
the same `cutExcerpt` (#256), so a changed digit or word inside the quote lights nothing; a budget cut inside a
word or before punctuation, and an excerpt with nothing to search (`…`), light nothing. It scrolls to the heading, or to the passage when it is more than `SCROLL_TO_PASSAGE_LINES` (12) lines below it, keeps
it there for `SETTLE_MS` until the reader moves the page, and draws the light as a line decoration that fades; never the
selection, the text or Yjs. Jumping within the OPEN page is not built (the server sends it whole, so it never has
sections). Every decision is in the pure `askCitationsModel.ts` and `sectionTarget.ts`. No MCP tool: agents already get
`headingPath`/`blockId`. Browser proof: `scripts/web-e2e-ask-citations.mjs` (demo seed).
**Share + star** (picked option B, mockups + parity list in `docs/design/share-star/`) sit on the note top
bar (`NoteTopBar` `star` / `share` slots). The star right after the path is a sidebar pin `{kind:"note", id}`
in the caller's own `sidebar-prefs`: each toggle re-reads prefs and applies only its one add/remove
(`shareModel.ts planStar`; a never-saved layout is saved in the order the sidebar draws, so nothing
reshuffles), and the sidebar's **Starred** group (after Types, folded by default, hidden when empty) lists only
pins whose note is in the reader's tree. On the right, avatars (3, then "+N") and a button labelled by the
access summary ("HR + 2 people", "Everyone in the vault", "Only you") open `SharePopover.tsx`, portalled to
`<body>` (a bottom sheet below 700 px): People (the managed-space notice, "Add someone…" — inside a managed
space only its owning department and its members — the count, and rows for groups/departments, the note's
owner, vault owners/admins and people shared by name) and Publish (`/api/notes/:docId/public-link`; none in
a managed space, and only while `features/me` enables `public_links`, visibility only). It reads ONE route,
`GET /api/resolve-access?resourceType=file`, which also returns `grants` (view/edit rows on the note, its
folders and the vault), `itemPrivate`, `summary`, `ownerStewardOf`, `managed`, `groups`, `createdBy` and
`viewer`, same gate. Three server rules (proof `tests/resolve-access-sharing.test.ts`): **membership is an
admin's to read** — `memberIds`/`stewardIds`/`managed.ownerMemberIds`/`groups` go to owners/admins, a
steward gets their own departments only, a note's creator gets counts (`memberCount`, `reach`) and the
server-computed `summary` ("HR + 2 people"), never who is in a group nor a group not on the chain;
**`canChange`/`canRemove` are the write routes' decisions** — `canManage`, the steward rules of `POST`/`DELETE
/shares`, and for a team row the same `egressCheck` `POST /shares` runs (dry, `audit: false`), so a non-owning
group's row in a managed space is remove-only for a non-admin; **a grant that lets nobody in says so** —
an org deny on the chain (item-Private, every My notes note) makes every org/group row `effective: "none"`,
`reach: 0` as the resolver does, an org lock caps an edit row at `view`. The People tab draws a team/group row
only when its `reach` > 0 (plus a "Private" line), draws each changeable grant of a person (the note's own
first), and confirms before changing or removing a folder's row from one note. The vault posture row is
never changed from a note. A caller the manage gate refuses (403) sees "Share", no avatars and a plain
explanation. Writes are `POST /api/shares` / `DELETE /api/shares/:id`, refusals shown
in the server's words. Every decision is in the pure `shareModel.ts`. Browser proof:
`scripts/web-e2e-share.mjs` (demo seed; the showcase shares the managed HR "Remote work" by name and stars
three notes for the owner; it also checks a My notes note and the folder-row confirm).
**Page info** is the rail's sixth tool, after Properties (`PageInfoPanel.tsx`, from the picked properties/page-info mockup;
needs a note): "On this page" is the editor's own outline (`lib/editor/outline.ts` `extractOutline`, which
`LiveNote` publishes for its bound AND reading views, so a fenced `#` is not a heading and neither is a `#` line inside the frontmatter; a click moves the
cursor there) and "Linked from" is `GET …/notes/:docId/backlinks` (no context snippets yet). Indents and
labels are in the pure `pageInfoModel.ts`. Browser proof: `scripts/web-e2e-info.mjs` (review seed).
**Comments** (picked option B, mockups + parity list in `docs/design/comments/`) are the rail's eighth tool,
after the Verification shield, with an open-thread count (`NoteRail commentCount`; the ⋯ menu at phone width).
`lib/editor/comments.ts` draws the yellow highlights (`setCommentRanges`, mapped through edits between pushes)
and the selection toolbar: a CM tooltip BELOW the selection (the highlight-colour bar sits above), Bold +
Link only while editable, Comment always, then Ask when the page's Ask is on (see Ask on a selection), Copy | Comment (| Ask) below 700 px. `LiveNote`'s `comments` prop places
each thread (`commentsModel.ts placeAnchor`: the stored Yjs positions, `commentAnchors.ts relFor/resolveRel`,
while they still span text; else the server's `findQuote` rule; else orphaned), 300 ms after typing stops and
right after a reading view's re-render, and reports placements back. `CommentsPanel.tsx` (`useNoteComments`:
re-read on the vault channel's `comments` frame for the open doc, only the newest read lands) draws Open /
Resolved, Newest / Page order, the composer, cards, replies with the "@" picker (the vault's members, stored as
user ids), Resolve/Reopen and per-comment Edit/Delete, every refusal in the server's words; below 700 px the
drawer is a bottom sheet for this tab only. Every decision is in the pure `commentsModel.ts`. Mentions notify
nobody yet. Browser proof: `scripts/web-e2e-comments.mjs` (demo seed; the showcase puts three threads on HR
"Remote work", one by the "Docs steward" agent over MCP, one resolved).
**Properties** on the web (from the picked properties-expanded mockup) are the shared `PropertiesPanel` in its
`expandable` layout (`NoteHeaderOptions.propertiesLayout`): one quiet row ending in Expand by default, and once
expanded the bordered table with "Properties N · Collapse", "Show as YAML" (flips the web's properties mode to
source, like the ⋯ menu item) and + Add property. Which notes are expanded is device-local per doc id
(`prefs.ts readPropertiesExpanded`, never the desktop's collapse pref). A `date` value is the `DatePicker`
button with "in 10 days" (portalled month grid, Monday first, Today / +1 week / +30 days / Clear), writing
`YYYY-MM-DD` through the panel's usual span edit; the desktop's table keeps its native date input. Dates are
calendar days, never instants (`datePickerModel.ts`). Browser proof: `scripts/web-e2e-props.mjs` (review seed).
**The list header** (picked option A "One View menu", mockups + parity list in `docs/design/list-header/`,
`NoteListColumn.tsx`): the middle list's header is its name and count, then the sort in use, search, **View**
and "+". View is ONE menu: Group by (None, Date updated, Tag, Status, Owner), Sort by (Last updated, Title A to
Z, Date created) and Show on each row (Tags, Status, Preview text, Owner, then "Page properties": the frontmatter keys
the list's rows carry, `rowPropertyKeys`, eight at most, never `type` or `tags`; a switched-on one is a quiet "key value"
chip ahead of the team and tags, `rowProps` + `rowChips`, six at most; the rows are read with `properties=1` once the menu
has been opened in a list or while one is on; not in the knowledge base list, whose read has no properties). Only the sort reaches the server
(`notes-list?sort=`, "Title A to Z" as `sort=name`, `listViewModel.ts serverSort`); grouping, search (title, preview text, tags, over the rows loaded) and row fields happen
in the browser, and a grouped list asks for 200 rows at a time. A page with two tags shows under both; tag and
owner groups are biggest first, the "No …" group last; a group heading folds. A row draws the page's own
OUTLINE icon in its colour (`noam_icon: lucide:<id>` + `noam_icon_color`, lucide's `DynamicIcon`), else a
plain page outline (an unknown icon name too), and never an emoji (the owner's call). The choice is device-local
per list (`noam.web.listView.<vaultId>.<listKey>`, the key carrying the space inside a team or My notes). In a
column 380 px or narrower (the desktop's 340 px) the count is the total alone, the full line its tooltip (a
container query on `.web-list-col`). "+" asks `newPageFolder`: a type's page goes where that type's pages live,
All notes and My notes use where New note would put it (`newPageHome`: the space's folder, My notes, the root in
the company space) and never guess from the rows, so an empty My notes cannot drop a page at the shared root; a remembered space that is
still loading (`spacePending`) or a rows folder outside the space (`rowsFolderIn`) makes "+" wait or fall back to the space's folder. The
menu takes focus on open, arrows walk it, Esc returns focus to its opener. In Serenity wider than 700 px (the quiet
column, PR 3b; `useQuietList`) a row is its icon, name, shield and time on one line and one preview line, and a list starts with Tags, Status and
Owner off (`QUIET_LIST_VIEW`; a saved view keeps its switches); View shows them on the line under it (`rowMeta`). A
name of 9 characters or more gives the sort its icon alone in a narrow column (`longTitle(title, quiet)`; 12 in the
other themes). Every decision is in the pure
`listViewModel.ts`. Browser proof:
`scripts/web-e2e-list-header.mjs` (demo seed, whose showcase gives ~20 notes tags and an icon).
**The row menu** (the picked list header mockup's right-click state, mockup + parity list in
`docs/design/row-menu/`, `RowMenu.tsx`): a right-click, the menu key or Shift+F10 on a row of the middle list
opens a menu at the pointer (portalled, pulled back inside the window; a bottom sheet after a 500 ms press
below 700 px, where a short tap still opens the page): Open in new tab, Show related pages (the Properties panel, see Relationships below), Add to / Remove from Starred (the top
bar's `toggleStar`), Rename, Change icon (the icon picker, see Outline icons above), Duplicate, Move to…,
Copy link, Export… (the existing `ExportDialog`) and Delete.
Rename and Move are the ordinary note PATCH (a rename keeps the folder and the doc id; a slash, an empty name
or a taken name is refused in the window), Delete is the ordinary soft delete behind a confirm, and Duplicate
is `POST /api/notes/:docId/duplicate`, whose copy then opens. The menu adds no permission: every refusal is the
server's, put in plain words. The open note stays open, and deleting the open note goes to Home. Every decision
is in the pure `rowMenuModel.ts`. Browser proof: `scripts/web-e2e-row-menu.mjs` (demo seed).
**Filters** (picked option C "New filter window" + option C "Inside the View menu", mockups + parity list in
`docs/design/filters/`; the word is Filters, never views): a person's OWN saved lists of pages, a way of
looking and never a grant. The sidebar's **Filters** group sits right under Types, before Starred, starts
open, has a "+" on its head (`.web-sec-headrow`) and one row per filter with no number; it is drawn even with
no filter yet (the "+" is where the first one is made), in every space, and left out only while the read is
out or on a server without filters (`Filters.tsx useSavedFilters`: `upsert`/`remove` show a save or a delete at
once, drop any read already out, then read again). "+" opens the window (`FilterDialog`, portalled, the row
menu's `useDialog`): Name, "Show pages where", rule rows of three native selects and an × (off with one rule),
"+ Add a rule" (the next field not used yet), "N pages match" (`POST …/filters/count`, 250 ms after the rules
stop changing, only the newest answer lands, in the space's scope) and Cancel / Save filter. A rule looks at
Type, Team, Tag, Status (Needs review / Stale / Draft / Approved, the list's own four), Owner ("Me" first) or
Updated ("in the last" 7 / 30 / 90 days); every rule must hold; 1 to 8 rules. A taken or empty name is refused
in the window with nothing sent; a saved NEW filter opens as the list (`ListSelection { kind: "filter", id,
name }`, `notes-list?filterId=`, still narrowed to a team or My notes by `scopedListQuery`). **The list's header
gains nothing** (the owner's call: the top stays clean): on a filter's list the View menu starts with a
**Filter** part, one line per rule with the value in bold (`ruleLine`), then "Edit filter…", which opens the
same window on that filter with a quiet Delete link behind an inline confirm. An edit re-reads the list (its
rules ride in `refreshKey`); a rename follows into the remembered selection; a filter that is gone falls back
to All notes (a delete switches the list in the same step, so a gone filter is never read). The slim bar's one
menu lists the filters after Types, with "New filter". Below 700 px a rule's value takes its own line and the
fields are 16 px. Agents: `list_filters` / `save_filter` / `delete_filter` and `list_notes` `filterId`. Every
decision is in the pure `filtersModel.ts`. Browser proof: `scripts/web-e2e-filters.mjs` (demo seed, whose
showcase saves three filters for the owner).
**Page types** (picked option B "A type is its set of properties", mockup + parity list in
`docs/design/types/`, `Types.tsx`): a type the workspace set up has a name and up to 20 properties, each with
what it holds (text, number, date, checkbox, tags, people, pages) and whether it is required. A page that
says `type:` is that type; a page that says none and has a value for every required property counts as it,
without its text changing (the server's rule, see **Page types** under Server). `usePageTypes` reads
`GET …/page-types` once per workspace (`canEdit` = owner or admin). The sidebar's Types head gets a "+" for
owners and admins ("New type" in the slim bar's menu too), and in the company space the group also lists the
set-up types no page has yet (`typesModel.ts withEmptyTypes`). On a type's list the header gains nothing: the
View menu starts with a **Type** part, one line ("Filed by **date, participants**") and, for owners and
admins, "Edit type…". Both open the window (`TypeDialog`, the filter window's frame): the type's name (typed
only for a new one; a type is not renamed), the line that says when a page becomes one, PROPERTIES rows (name,
what it holds, required/optional, ×), "+ Add property", two dashed lines with the server's counts
(`POST …/page-types/preview`, 250 ms after the draft stops changing: pages it would file, and pages with only
some of the required properties), Cancel / Save, and for a set-up type a quiet Delete behind a confirm (no
page is changed). A new type opens as its list; "+" on a type's list seeds the page with `type:` and the
type's properties as empty keys (`typeSeedKeys`, `viewsModel.ts seedFrontmatter`). A save or delete re-reads
the type counts and every list. Agents: `list_types` / `save_type` / `delete_type`. Every decision is in the
pure `typesModel.ts`. Browser proof: `scripts/web-e2e-types.mjs` (demo seed, whose showcase sets up Meeting
and three pages that say no type).
**Database pages** (picked option A "Database is a page type, views as tabs", mockups + parity list in
`docs/design/database/`, `DatabasePage.tsx`; this is where the table and board went after the List · Table ·
Board switch left the list header). A database is an ORDINARY page whose frontmatter says so, and its rows
are the pages of ONE type, each a normal page with its own permissions, history and approval; the database
holds no rows of its own. Its settings are flat `noam_*` keys the `.md`, MCP and every client agree on:
`noam_kind: database`, `noam_database_type` (which pages are its rows), `noam_database_view` (`list | table |
board`, how it opens), `noam_database_columns` (a comma-separated line: the properties shown, in order),
`noam_database_group` (the property a board's lanes come from) and `noam_database_sort` (`name | updated | a
property`, a leading `-` = Z to A). The page's text under the frontmatter is its description. `LiveNote` reads
them off the editor's text (`databaseModel.ts readDatabase`, in the same observer as the cover and the icon),
draws a quiet "Database page" kicker over the title, hides the keys from Properties, goes full width, and
mounts `DatabaseView` under the text (`database` render prop, given the settings and a `write` that is ONE
editor transaction). The view: tabs List / Table / Board, then one quiet row (Filter = a text filter over the
loaded rows, "Sort: X", Properties in list and table or "Group by: X" on the board) and a soft "+ New". Rows
are `notes-list?type=&properties=1` (200 at a time, Load more), the database page itself left out; Table =
the properties as sortable columns (the picked ones, else the set-up type's own, else what the rows carry),
Board = lanes of one single-valued property, each move ONE `PUT /api/notes/:docId/property` drawn over the
fetched rows (`pending`) until a row shows it; List = name and up to three values. "+ New", "+ New row (a new
page)" and a lane's "+ New" make an ordinary page of the type (`newPageWith`: beside the other rows, else
beside the database; the lane's value filled in; the type's properties as empty keys) and open it. **What a
person clicks is theirs**: the tab, sort, properties and grouping are kept on the device
(`noam.web.database.<docId>`), so flipping a tab never edits the page; when they differ from the page a quiet
Reset and, for editors, "Save for everyone" appear, and Save is one `planSetLook` edit. A database with no
type yet shows a small setup card to editors (pick a type or name a new one). **New** in the sidebar is one
"+" with two items, Page and Database; Database opens a small window (name, "Rows are pages of type") and
makes the page in the space's folder. Database pages never show in the Inbox's To sort. Every decision is in
the pure `databaseModel.ts` (`viewsModel.ts` keeps lanes, moves and sorting; `ListViews.tsx` draws the table
and the board). Agents: `create_database`, `update_database`, `set_page_property`. Not built from the
drawing: "+ Add view" (extra named views), a rule-based Filter, and a Databases group in the sidebar. Browser
proof: `scripts/web-e2e-database.mjs` (demo seed, whose showcase adds "Projects tracker" over the nine
project pages).
**Relationships** (picked option A "Properties side panel", mockup + parity list in
`docs/design/relationships/`, `PropertiesSidePanel.tsx`): the rail's fifth tool, Properties (two sliders;
`drawer.ts` `"properties"`, needs a note; the ⋯ menu at phone width). A relationship is an ORDINARY frontmatter
property whose values are page links, written the way Obsidian reads it (`related_to: ["[[Booking travel]]",
"[[Company cards]]"]`); it is NOT the desktop's older `noam_relationships` (the `noam-related` view still
reads those, and the panel does not show them). The panel is the shared `PropertiesPanel` in its `panel`
layout (name left, value right, no box, "+ Add property"; the narrow-container stacking is switched off), a
rule, one group per relationship (**Area**, **Belongs to**, **Related to** always, then what the page's type
marks as `pages`, then every other property that holds only links, then ones just named here), a full-width
outlined "+ Add relationship", a rule, and "Linked from" (`PageInfoPanel.tsx LinkedFrom`, shared with Page
info). A group lists its pages as cards (the page's own icon via `GET …/page-faces`, name; a link nobody
here can open reads "Not found") and ends in a dashed **Add** box, which opens a search over the tree's pages
(`pickerRows`: not this page, not ones already there, not hidden kinds; arrows, Enter, Esc); Remove shows on a
hovered or focused card (always below 700 px). Every change is ONE editor transaction planned against the
editor's text at the click (`planAddTarget` / `planRemoveTarget` over `lib/frontmatter/edit.ts`; the last
page out removes the property), so it reaches the `.md`, Yjs undo and teammates like typing. A new
relationship's name becomes its key (`Depends on` → `depends_on`, `relationNameProblem` refuses a taken or
reserved one in the window) and nothing is written until its first page. A link is the page's file name, or
its whole path when another page shares the name (`linkFor`). Relationships are drawn ONCE: the row under the
title and the panel's property list leave them out (`NoteHeaderOptions.hideEntry`, `isRelationEntry`).
`LiveNote` publishes its view (bound or reading) through `propertiesHandle.ts` and bumps it when the
frontmatter or editability changes; a knowledge base page's Published side publishes a detached, read-only
view of the approved text (`KbPublishedDoc`), so the panel shows the published properties and offers no
change, as it does for anyone who can only read. Unsupported YAML makes the panel read-only with "Show as
YAML". "Show related pages" in the row menu (after Open in new tab) opens the page with the panel open. A
list row's property chip shows a link as its page name (`listViewModel.ts plainLink`). Every decision is in
the pure `relationsModel.ts`. Agents: `list_relationships`, `add_relationship`, `remove_relationship`. Not
built: a "Has" inverse per relationship (Linked from covers incoming links) and auto-filing by relationship.
Known gap: renaming the target breaks the link, as with any wikilink. Browser proof:
`scripts/web-e2e-relations.mjs` (demo seed, whose showcase relates three HR policies to existing pages).
**Page covers** (picked option A, a full-width banner, mockups + parity list in `docs/design/cover/`,
`PageCover.tsx`): the banner runs edge to edge across the note column, 220 px, under the top bar; editors get
Change cover / Reposition / Remove on hover (one "Cover" button and a bottom sheet below 700 px) and "Add
cover" above the title of a page without one. A cover is the page's own frontmatter, the desktop's existing
presentation keys (`noam_cover: preset:<id>` or an `attachments/…` path, `noam_cover_y` 0–100), so agents set
it with `edit_note`; every write is `planPresentationPatch` dispatched as ONE editor transaction (Yjs undo),
unsupported YAML is refused, and the `noam_*` keys are hidden from Properties (`NoteHeaderOptions.hiddenKeys`).
A web URL is never drawn: Link stores the server's copy through `import-url`, uploads are named
`attachments/cover-<hash>.<ext>` (that is how "Used in this vault" finds them). The built-in covers are ONE
catalog, `@noam/contracts/covers` (plain CSS, drawn by the web, the desktop's `InlineTitle` and the public page;
the desktop's original four are `legacy`, drawn but not offered on the web). Every decision is in the pure
`coverModel.ts`. Browser proof: `scripts/web-e2e-cover.mjs` (demo seed, whose showcase gives seven notes a
cover from `server/scripts/demo/assets/`, original drawings).
**The collapsed sidebar** (picked option B "Top rows only, the rest in one menu", mockups + parity list in
`docs/design/sidebar-rail/`): a Collapse button beside the space switcher (`SidebarTop`), or Ctrl/⌘ + \ from
anywhere (the editor included), folds the sidebar to a 56 px bar; the Expand button is at the bar's foot. One
device-local choice (`web/sidebarRail.ts`, `localStorage["noam.web.sidebar.rail"]`, `useSidebarRail` over
`useSyncExternalStore`, like the page width); `railApplies` says when the bar is what the sidebar draws: never
below 700 px (the sidebar is a sheet there, and a saved choice is ignored) and never on an Automation's review
page (its sidebar is that Automation's requests). The bar is the sidebar's OWN rows drawn narrow by the
stylesheet (`.is-rail` on `.web-workspace` and the `<aside>`): the space monogram (same menu, which opens past
the bar, so the aside is `overflow: visible` there), Search, New (a page or a database), Home, Inbox (its count kept as a badge),
Knowledge base, All notes and My notes, the settings rows on a settings page, the avatar. Row names stay in the
DOM for screen readers (clipped; only text whose parent already carries the name in `aria-label` is hidden) and show on hover or keyboard focus
(`SidebarRailMenu.tsx useRailTips`: any element with `data-rail-tip`, or `data-tip` in the open sidebar too; one
portalled tip placed by the pure `railTipPosition`). Every group below the top rows sits in ONE icon's menu
(`RailMenu`, "Types and more", portalled, just past the bar's edge): Types with icon and colour, Starred,
then Automations, Agents and Sources, the open row marked and focused, arrows and Esc like the other menus. No
agent tool: it is a per-device display choice. Every decision is in the pure `sidebarRail.ts`. Browser proof:
`scripts/web-e2e-sidebar-rail.mjs` (demo seed).
**Hiding the page list** (picked option A "Edge tab", mockups + parity list in `docs/design/list-collapse/`;
the owner turned down anything new in the top bar): beside an open page, hovering the seam on the middle
list's right edge draws a soft line and a round ‹ tab (`ListEdge.tsx`, `NoteListColumn` `hide` prop); a click
or Ctrl/⌘ + Shift + \ tucks the list away (the column goes to 0 px and draws only its tab, so the list stays
mounted), and the same seam's › tab brings it back. One device-local choice (`web/listFold.ts`,
`localStorage["noam.web.list.folded"]`, `useListFold` over `useSyncExternalStore`); `listFoldApplies` says when
it holds: only with a list beside an open note and never below 700 px. Picking a list in the sidebar shows it
again. No agent tool: a per-device display choice. Browser proof: `scripts/web-e2e-list-collapse.mjs` (demo seed).
**Settings › System** (picked option B "one System row with tabs", mockups + parity list in
`docs/design/system-health/`, `SystemPage.tsx`, `/v/:vault/settings/system?tab=overview|problems|audit|monitoring`):
the row after Features. Overview (a yellow line naming what needs a look, status Healthy unless the server says
trouble, CPU / Memory / Storage / Uptime tiles, CPU and storage over 30 days), Problems (period and kind, a drawer
with what it means, what to do, Copy for support and Download the last 24 h log), Audit log (period, who, area,
Download CSV, Load more) and Connect monitoring (the `/metrics` address, metrics tokens shown once, server logs,
storage and crash email alerts, the agent tools). An admin whose server view is off (`serverWide: false`) gets the
Audit log alone and the reason in plain words; a member never reaches the page. Every decision is in the pure
`systemModel.ts`. Browser proof: `scripts/web-e2e-system.mjs` (demo seed, whose showcase adds 29 days of samples,
five problems and ten admin changes, `server/scripts/demo/systemShowcase.ts`).
**Settings › System › Search index** (issue #201, picked option B "a fifth System tab" + option A's Index
progress bar, parity list in `docs/design/meaning-search/`, `SearchIndexTab.tsx`, `?tab=search`): the
workspace's meaning-search provider (Off / Built-in local / External endpoint, model and key) through
`GET/PUT …/embeddings/settings`, which owners/admins always get, and the server-wide counts (progress bar,
four stats, per-collection backfill table, Re-index) from `…/embeddings/status` + `…/system/passage-index`,
which only a server admin gets (a 403 `system_admin_required` shows a plain note in their place). Switching the
embedder and turning it off ask first; a paused one shows its grace days and Resume. Every decision is in the
pure `searchIndexModel.ts`. Browser proof: `scripts/web-e2e-search-index.mjs` (demo seed, a stand-in
`/embeddings` endpoint; installs pgvector halfway through `WEB_E2E_PG_SUPERUSER_URL` when it is missing).
**Page and usage analytics** (picked option B for the page + option A for the admin view, mockups + parity
list in `docs/design/analytics/`): the note top bar gains two thumbs (`PageActivity.tsx HelpfulThumbs`, the
`NoteTopBar` `feedback` slot; the same thumb again takes the vote back, a "no" opens an optional "What was
missing?" box, ≤ 500 characters) and the rail gains an **Activity** tool after Page info (`drawer.ts`
`"activity"`, `ActivityPanel`): the last 30 days' views, people and helpful share with a bar per day, Who viewed
(only for the page's creator and owners/admins, which the server decides), Recent activity (edits, comments,
agent reads) and the notes left with a "no". **Settings › Usage** (`UsagePage.tsx`, `/settings/usage`, owner/admin)
is one page: Active people, Page views (vs the window before), Pages edited, Agent reads, active people per day,
Spaces, Most viewed pages and Needs attention (≥ 3 said not helpful, or no views in 90 days), over 7 / 30 / 90 days,
with Download CSV (formula-looking cells defused). Counts only: no person is named, every My notes is one "My
notes" row, and the page lists name only pages this admin can open. Every decision is in the pure
`analyticsModel.ts`. Browser proof: `scripts/web-e2e-analytics.mjs` (demo seed, whose showcase adds 30 days of
views, votes and agent reads, `server/scripts/demo/analyticsShowcase.ts`).
**Page width** (picked option A, mockups + parity list in `docs/design/page-width/`): a ↔ button before the
⋯ menu (`NoteTopBar` `width` slot, none below 700 px) flips every note between the 660 px column and full
width, and Your settings › Appearance › Page width sets the same choice. One device-local setting
(`web/pageWidth.ts`, `localStorage["noam.web.pageWidth"]`, `usePageWidth` over `useSyncExternalStore`);
`LiveNote` sets `--editor-measure` from it (`100%` = the editor's own 88%-of-the-pane cap, so a margin
stays). Nothing reaches the note or the server. Browser proof: `scripts/web-e2e-width.mjs` (demo seed).
**Space settings › Knowledge base** (`/v/:vault/kb/:folderId/settings`, picked option B "Plain settings",
mockups + parity list in `docs/design/kb-settings/`, `KnowledgeBaseSettingsPage.tsx`; only the Knowledge
base tab for now): the space menu shows "Space settings" (above Settings) in a team or company space whose
knowledge base the caller manages (`canManage` on `GET …/knowledge-bases`, `kbSettingsModel.ts
spaceSettingsTarget`). Four rows with the defaults filled in (reviewer chips + "+ Add" from the directory,
who reads, who writes drafts, re-check count + unit), a closed Advanced box (overdue, rules per page type,
the pages with their own rule), and one explicit Save that PUTs the whole settings. Every decision is in the
pure `kbSettingsModel.ts`. Browser proof: `scripts/web-e2e-kb-settings.mjs` (demo seed; the showcase gives
the People department a knowledge base at `HR/Knowledge base`, run as its steward).
**Space settings › Verified pages** (picked option A, mockups + parity list in `docs/design/rename-review/`,
`SpaceVerifiedPage.tsx`, decisions in the pure `renameReviewModel.ts`): a tab after Knowledge base
(`SpaceSettingsTabs`, routes `/kb/:folderId/settings/verified`, and `/space/verified` /
`/space/team/:groupId/verified` for a space with no knowledge base, `routes.ts spaceVerifiedHref`). One choice,
"When someone renames a verified page": Send it back to review (default) / Keep it verified, saved on pick
(`GET/PUT /api/vaults/:vaultId/rename-review`); people who can't change it see it disabled with a plain line.
The space menu's "Space settings" goes to the knowledge base's settings, else here for a space admin
(`spaceSettingsEntry`). The rename window (`RowMenu.tsx RenamePageDialog`, the row menu and the page's ⋯)
reads the page's verification and, when `renameNeedsReview`, says the new name goes to the reviewer; the
byline of a page a rename sent back shows "Renamed from **<old>** on <day>." (`renamedBar`), and its Inbox row
"<who> renamed it from ~~<old>~~" with Still accurate under a recurring check (`inboxModel.ts reviewStrip`
`stillAccurate`). Browser proof: `scripts/web-e2e-rename-review.mjs` (demo seed).
**Space settings › Admins and Reviewers by section** (picked option A, parity list in `docs/design/space-admins/`):
a team's space gains an Admins tab (`SpaceAdminsPage.tsx`, `/v/:vault/space/team/:groupId/admins`,
`routes.ts spaceAdminsHref`; never for the company space), shown beside the other Space settings tabs to
whoever may change them. It lists the built-in admins (the team's lead and stewards, "Can't be removed
here"), the ones added ("Added by <who> · <day>", Remove behind an inline Keep / Remove), "+ Add an admin"
(a search over `?directory=1`) and a line naming the workspace admins, through `GET/POST/DELETE
/api/orgs/:orgId/spaces/:groupId/admins`; refusals are put in plain words. The Knowledge base tab gains a
"Reviewers by section" table once the knowledge base has more than one section (`sections` from the
settings GET, General last; Change opens the reviewer search for that row; a section with none reads "Uses
the reviewers above (<names>)") and an "Also tell when pages need a check" row, both saved by the existing
one Save (`settings.sectionReviewers`, `settings.alsoNotify`). Every decision is in the pure
`spaceAdminsModel.ts` and `kbSettingsModel.ts`. Browser proof: `scripts/web-e2e-space-admins.mjs` (demo seed).
**Knowledge base page** (picked mockups + option A "Published / Draft", parity list in `docs/design/kb-page/`,
`KnowledgeBase.tsx`): a note inside a knowledge base reads `GET /api/notes/:docId/kb`. A published-only
reader gets the approved text in a read-only view and one "Verified" mark by the author; no switch, no
buttons. People who read the live draft land on the Published side of a Published / Draft switch (the owner's
call; a page never published opens on Draft; the change count on the Draft side), with a Draft / In review / Verified byline, a step strip, Submit for review, and for a
reviewer Send back and Verify and publish (the approvals POST, from the Draft side only, signed with the sha256 of the editor text; pressed on the Published side it switches to Draft first and publishes nothing).
The Draft side is the live editor with inline change marks (`lib/editor/changeMarks.ts`, a CM6 field:
added words underlined, removed ones struck, initials at each change); "View changes" opens Changes since
published, one card per change in page order (`kbModel.ts changeGroups`, the server's `countChanges` walk). The sidebar's Knowledge base row (one row, no tree; see Knowledge base front page above) is the open
one on the front page, beside the knowledge base list and on any page of that space's knowledge base. On this page follows the scroll on both sides. **Publish to knowledge base…** (⋯ menu, on a page outside every
knowledge base when `GET …/knowledge-bases` says this person `writes` one of the workspace's; `PublishToKbDialog`)
is the ordinary note PATCH into that knowledge base's folder, then `kb/review submit`; a page approved before the
move shows readers that approved version meanwhile, which the dialog says. A published-only page never redirects to Home while
its answer loads. Every decision is in the pure `kbModel.ts`. Browser proof: `scripts/web-e2e-kb.mjs` (demo
seed; it WIPES its scratch db unless `WEB_E2E_SKIP_SEED=1`, and submits and publishes the showcase page).

**The Mac app on the web screens** (the default since 0.1.71, the owner's call 2026-11-29;
`lib/desktopShell.ts`: `localStorage["noam.desktop.shell"] = "classic"` or `VITE_NOAM_DESKTOP_SHELL=classic`
brings back the classic `App.tsx`; never on iOS). With no choice either way, a Mac that has never saved a server boots the classic app, which runs on that Mac alone (`resolveDesktopShell` reads `get_server_url` once at boot; the owner's call 2026-11-29, "a user should be able to run locally"); View → Switch Between New and Classic Screens saves a choice. Both shells share the updater: `components/UpdateGate.tsx`
(`startUpdatePolling` = launch check + 15-minute poll, never in dev; `UpdateGate` = the required-update wall,
portalled to `<body>` at z-index 2000 so no fixed layer takes its clicks; `acceptFirstMouse` in
`tauri.conf.json` so the first click on an inactive window reaches it). `main.tsx` then boots `web/DesktopWebApp.tsx`, which hands
`WebApp` everything a tab gets from being served by the server: `authManager` (the saved server address,
asked for on `WebSignIn`'s one sign-in card through its `desktop` prop, picked option B in `docs/design/mac-signin/`: the server field on the card at first launch, then one line with Change; only the newest connect may change the saved server, and the bearer token in the keychain, never a
cookie), and a `WebHost` (`web/host.ts`). Every place the shell used `window.location`, history, its own
origin or `window.open` goes through `useWebHost()`: a tab's host is the URL path; the Mac's
(`createHashHost`) keeps the route in the hash (`#/v/…`, so a reload never asks the asset server for an
app path), names the SERVER's address in shareable links and opens outside URLs in the default browser.
Images: `setBlobLoader` makes `blobUrl` fetch each blob once with the token into an object URL (a
`tauri://localhost` page cannot load `/api/blobs/…`), and `onBlobSettled` redraws what waited on one.
`data-host="desktop"` + `data-platform="macos"` adds a 28 px drag strip over the traffic lights.
**Notes on disk** (`web/localNotes.ts` + `web/localVault.ts`, wired in `web/localVaultTauri.ts`, provided as
`LocalNotesContext` by `DesktopWebApp`; null in a tab, so a tab's behaviour is unchanged): `WebApp` calls
`useLocalVault(orgId)`, which runs the CLASSIC vault switch (`store.setActiveOrganization`: the folder bound
to that vault, else one it finds, else a new one under the vaults root) and so the classic sync engine
(`syncManager.enable`: registry, vault channel, attachments) keeps every readable note's `.md` current.
`LiveNote` (given `orgId`) asks `local.open` for the note: when the folder is primed for THIS vault and the
registry maps the doc id, the note opens through the singleton `bridgeManager.openNote` + `syncManager.openDoc`
(the classic editor's two calls; `openDoc` now takes `extras.onStatus/onAccessRecheck`), the bridge keyed by the SERVER's doc id like the background feed's (one CRDT history). A note this Mac materialized is indexed under a LOCAL id and Rust's `write_note` refuses any other id as "note identity changed", so on the new screens the index row is re-keyed to the server's id before the note opens and before each bridge write (`adapter.ts shouldAdoptServerId` + `makeAdoptServerId` + `setBeforeWrite`, installed in `docSession.ts adoptServerId` → `rebind_note_id`; never on the classic screens, only for a doc the registry maps to exactly that path both ways). The classic editor opens a note under the index's id, so it then opens that same history: two histories of one note double text (a file moved on by one is ingested into the other, and the same edits arrive again from the server). A classic history left under the old local id is abandoned, never merged (a demo reset re-creates notes under new ids at the same paths, so it may be another lineage); its text is in the file, which the server-keyed bridge ingests as an ordinary edit, so edits egest to
the `.md`, the background feed skips it, and it opens offline from SQLite + the file; otherwise (no folder,
another vault, not mapped yet, still reconciling: `PRIME_GRACE_MS` after the folder opens, `LOCAL_READY_WAIT_MS`
at most) it takes the browser path (IndexedDB cache + its own `DocSync`). Only the newest open owns the bridge
slot and only it may close it; a bridge that goes away under the note (a registry rename or delete, a vault
switch, sign-out, checked every `LOST_CHECK_MS`) reopens it. A folder note opens EDITABLE before the server
answers only when the server's last confirmed grant on it for this person was edit (`localNotes.ts
rememberGrant`, `localStorage["noam.mac.lastGrant"]`, 2000 notes); otherwise it waits like a tab. Rust's
`files-changed` / `vault-opened` are routed in `localVault.ts` as `App.tsx` routes them (no classic sidebar
refresh). Images: `WebAssetIndex`'s `local` option draws a path that is a file in the folder (`list_attachments`)
from it as an `asset:` URL, else the blob store; re-read on an `attachments/` change. Sign-out `detach()`es
(sync off, and it waits for the bridge's last write) before the token goes. The attachment listing is read
once per folder until `attachments/` changes (Rust hashes every file for it). Offline it opens only once the
folder was ready this session: a cold start offline shows sign-in, and a vault switch with no network fails
(the classic switch asks the server), so the note takes the server path. Proof: `src/web/__tests__/localVault.test.ts` (real
`BridgeManager` + `NoteBridge` over the in-memory bridge IO). Known gap: no run in the real Tauri app yet
(the browser run's stand-in has no folder, so it proves the fallback only).
Browser proof: `scripts/web-e2e-mac-shell.mjs` (demo seed; a Tauri stand-in for the keychain and server
setting, the built web bundle served on `localhost:1420`, a trusted origin).
**Folders on the Mac** (picked option A "A Folders section in the sidebar", mockups + parity list in
`docs/design/mac-folders/`, `web/MacFoldersBand.tsx`, decisions in the pure `web/macFoldersModel.ts`): only when
`WebApp` gets a `macFolders` host (`web/macFolders.ts MacFoldersHost`: `useLocation(orgId)`, `reveal`,
`revealLabel`), which only `DesktopWebApp` passes, and only in the company space. A band under Filters and before
Starred: a FOLDERS head with "+" (New folder at the top), the line saying where the workspace lives on this Mac
(`~/Noam/<name> · Synced` only when the host says `ready`; `· On this Mac` for a folder it merely knows, "Not saved
on this Mac yet" for none), and the registry's folders (`flattenFolders` over the web tree, so `GET /api/folders`)
as a tree whose open folders are remembered per vault (`noam.mac.folders.open.<vaultId>`). A click opens
`ListSelection { kind: "folder", folderId, path }` (`notes-list?folderId=`, subtree), resolved by id against
the tree on every render, so a rename keeps it open and a gone folder is All notes. Right-click / Shift+F10:
New page (`newPageWith`), New folder (`POST /api/folders`), Rename (folder PATCH `name`), Reveal in Finder
(off with no folder here). The Mac app passes `localMacFolders`, whose `useLocation` is the folder seam's
`useLocalVault` (`macFoldersModel.ts macLocationFromLocal`), so `ready` means the folder is open and syncing;
`standInMacFolders` (reads `store.ts readOrgVaults` without opening anything, so `linked`, never `ready`) is kept
for a shell with no seam. Agents already have every write: `list_folders`, `create_folder`,
`move_folder`, `list_notes` `folderId`; Reveal is local. Browser proof: `scripts/web-e2e-mac-folders.mjs`.
**Folders on this Mac** (picked options A + C, mockups + parity list in `docs/design/open-folder/`, the Mac app only):
`MacFoldersHost.local` (`web/macFolders.ts MacLocalFolders`: `useRecents`, `pick`, `open`), which only `DesktopWebApp`
passes. The Folders "+" becomes a menu (New folder / Open a folder on this Mac…) with an ON THIS MAC list of recents
in the band (`MacFoldersBand OnThisMac`), and a folder button sits by the person's name (`LocalFolderMenus.tsx
LocalFolderFootButton`, a `MenuButton` with `fixed`: portalled to `<body>` and placed on the window, so the sidebar's
scroll box cannot cut it off). Opening one runs `planOpenFolder` (a workspace's own folder is refused), then
`local.detach()` and the classic `store.openLocalVault` (Rust holds ONE folder, so the workspace's sync stops first),
and `DesktopWebApp` swaps the workspace screens for `web/LocalFolderApp.tsx` (the path in
`localStorage["noam.mac.localFolder"]`, reopened at launch; Back clears it and the workspace screens mount and attach
again). The view: the tree from the classic store (`localRows`, a type tag per row), a name filter, the hidden-file
line (Rust `list_hidden_files`: regular files outside `file-types.json`, a count and three names), Markdown pages in
the classic `Editor` (sync off, so they save to the `.md`), previews through `FilePreview` read only, Office files and
Google shortcuts (`file-types.json` `google-shortcut`, `preview: external`; that file also drives the classic tree and GitHub sync, so `.gdoc`/`.gsheet` now list and sync there too) on a card that hands them to their app. A `.txt`/`.mdx` previews read only (the classic `Editor` hands any `previewKind` to FilePreview). A folder that is, sits inside or holds a workspace's folder is refused (`folderOverlap`, case-insensitive), and outside edits to the open page reach its bridge through the view's own `files-changed` listener (the workspace's is detached).
No agent tool: a server agent cannot reach a folder on someone's Mac. Every decision is in the pure
`localFolderModel.ts`. Browser proof: `scripts/web-e2e-open-folder.mjs` (demo seed, a Tauri stand-in that also plays
Rust for one folder).

### Server (`app/apps/server/src/`)
Two listeners, one Node process (`index.ts`): Hocuspocus WS (:3011) + Hono HTTP (:3010). The same
Hocuspocus instance is also served on the HTTP port at `/sync` (`sync/http-upgrade.ts`) so the whole
server runs behind a single port/domain — that's what production deploys use (Dockerfile +
Railway IaC in `app/.railway/railway.ts`, applied with `railway config apply` from `app/` — the repo-root
`railway.json` is the legacy copy new Railway services ignore — + `docs/DEPLOY.md`; migrations run
pre-deploy via `node dist/db/migrate.js`). MCP writes
flow through the same sync server via `createDocWriter` so AI edits persist/broadcast like human edits.
- `auth/auth.ts` — Better Auth; **argon2id** (overrides default scrypt) via `@node-rs/argon2`; `bearer` +
  `organization` plugins (org = **vault**, the user-facing unified entity — Local / Synced / Remote states;
  roles owner/admin/member; 48h invitations). Session token is
  opaque (instant revocation), stored client-side only in the OS keychain.
  **Workforce SSO** (`auth/oidc.ts`) makes Noam an OIDC *relying party* of the company IdP (the
  `mcp` plugin's `oidcConfig` is the opposite direction and untouched). A small in-house Better Auth
  plugin on `jose`, not `genericOAuth` (in 1.6 that plugin `decodeJwt`s the ID token unverified and
  sends no nonce); registered only when `OIDC_ISSUER` + `OIDC_CLIENT_ID` + `OIDC_CLIENT_SECRET` are
  all set (a partial set throws at startup). `GET /api/auth/sso/oidc/start?next=` and
  `/initiate?iss=&target_link_uri=` (third-party-initiated login, the IdP tile: `iss` ≠ issuer → 400,
  off-origin target ignored, never accepts a token) begin a code + PKCE flow with state (verification
  row + signed Lax cookie, single use) and nonce; `/callback` verifies the ID token against discovery's
  JWKS (asymmetric algs only; iss, aud/azp, exp, nonce), then: linked `account` (`providerId 'oidc'`,
  `accountId` = `<issuer>#<sub>`, so a new `OIDC_ISSUER` never inherits an old subject) → that user;
  else same-email user → linked only if `email_verified`; else created only under `OIDC_JIT`. When
  that same-email user's email was NOT verified locally, nothing tells the owner from someone who
  registered the address first, and `OIDC_LINK_UNVERIFIED` decides: `reclaim` (default) links and,
  in the SAME transaction, marks it verified and deletes every credential the earlier registrant
  could hold — all sessions, the `credential` (password) account, `mcp_tokens` (user and agent),
  `oauthAccessToken`, `oauthConsent`, `mcp_oauth_vault`, and every `public_links` row they minted, revokes every `service_tokens` row and deletes every `scim_tokens` row they minted; `refuse` does not link (409
  `sso_link_unverified`, an admin sorts it out). On a server without a mailer every password
  account is unverified, so under `reclaim` an existing password user's first SSO sign-in ends
  their other sessions and removes their password — and the desktop has no SSO path yet, so they
  then need an admin to run `pnpm run set-password` (a no-mailer server refuses password resets) to sign in there. Known gap: an already-minted
  per-doc sync / vault JWT and a socket opened with one outlive the reclaim by up to
  `SYNC_TOKEN_TTL_SECONDS` (10 min); there is no per-user socket kick on this branch. Two racing first
  sign-ins land on one account: the `user.email` unique index and the `FOR UPDATE` row lock settle
  it, and the loser follows the winner's row. Migration 032's unique (`providerId`, `accountId`)
  index on `oidc` rows is a backstop no test reaches. A `sub`/email with
  a control character is refused (`sso_invalid_claims`), `next`/`target_link_uri` never yield `//`
  or `\`. Refusals are a server-rendered page with `x-noam-error: sso_*` and no
  session. Success sets the session cookie and redirects to `/app/after-sign-in` — the ONE landing
  step the password form and Google already share. `/api/auth-methods` adds `oidc: { id, name,
  startUrl }` only when on; no sign-in button renders it yet.
- `http/routes/` — `registry` (vaults/folders/notes/files), `shares` (folder/file ACL), `orgs` (join codes),
  `graph` (nodes/edges + semantic search), `sync-token`, `blobs` (attachment store; `POST /api/vaults/:id/blobs/import-url`
  stores a pasted web image: upload gates first, then `attachments/import-url.ts` — http(s) on default ports, every
  address public (`isPrivateAddress`) on every redirect hop (max 3), the socket PINNED to the checked address, 10 s,
  10 MB, raster images by magic bytes only, never SVG; the web editor swaps each pasted `![](https://…)` for the
  stored copy, at most 10 per paste, and keeps the remote link on failure), `mcp`, `billing`,
  `public-links` (`/api/notes/:docId/public-link` mint/inspect/revoke + public `GET /p/:token`
  read-only page — token is the capability; renders via the escape-first `render/note-html.ts`,
  no renderer deps).
- `billing/` — Polar behind `provider.ts`; `store.ts` is the ONLY writer of a `subscriptions` row and
  always persists the provider's returned state. One vault = one subscription (409 `already_subscribed`).
  Deleting a vault cancels **at period end first** and aborts the delete if the provider refuses (502
  `subscription_cancel_failed`; Better Auth's own org-delete is off via `disableOrganizationDeletion`).
  The row then outlives the org as a **tombstone** — migration 024 dropped the cascade and added
  `deleted_at`/`org_name`/`owner_user_id` — so a late webhook is stored, not FK-failed and retried
  forever. Webhooks resolve by `provider_subscription_id` first, then metadata, which is what lets
  `POST /api/billing/orgs/:orgId/transfer` (owner; un-cancels at Polar) move one; `/mine` reconciles.
- `sync/hocuspocus.ts` — `onAuthenticate` verifies the per-doc JWT & sets `readOnly` for view grants;
  `onChange` appends the binary update + schedules re-index. `disconnectDoc` force-closes sockets on revoke.
- `yjs/persistence.ts` — binary-only store: `doc_updates` append log + `doc_snapshots` (compact past
  `COMPACTION_THRESHOLD`).
- `permissions/resolver.ts` — `effectivePermission(userId, docId)`: owner/admin → edit; a note's
  **creator** → edit on their own note; else max of file/folder shares (walk `parent_id` up) — either
  per-user, a group/department grant, or an org-wide "share with team" grant — plus any vault-wide grant; a `locked` share caps at
  view even for admins. **The vault posture is a baseline for everyone** (`vaultBaseline`): Read-only
  caps every shortcut at view; a vault that was never shared withdraws the owner/admin shortcut but
  keeps authorship (the private-by-default space); and **`sealed`** — an org `denied` row on the
  vault resource, which is what the Access panel's Private now writes — withdraws authorship too, so
  nobody reads anything until a grant lifts it. An org grant on a folder/note still lifts out of a
  sealed vault (a floor, not a wall); an *item* set to Private drops those too, because there the
  point is withdrawing one item from a team that can otherwise reach it. Creation follows reading:
  `vaultRootWritable` refuses a root create in a sealed vault, since a note you cannot read is not
  worth making. Keep
  `vault-docs.ts vaultAccess` in lockstep: it reads the same grant rather than short-circuiting on the
  role, which is what makes the readable set, the folder tree, blob reads, the graph, MCP search, the
  registry pull and `ready.revoked` follow the posture for free. Management stays role-based
  (`shares.ts canManage`), so an owner can always undo what they set; two gates that used to ride on
  the role now ask for content access too — minting a public link, and a whole-vault checkpoint
  revert (which needs vault-wide read, 403 `no_vault_wide_access`). `edit > view > none`; no grant → no sync access (403 at token mint). **New
  vaults are shared with their team by default** — `POST /api/vaults` creates the org-wide `edit`
  grant, but only alongside the org's *first* collection, so re-running it can't resurrect a grant an
  owner revoked via Access → Private. (This reverses the private-by-default posture of 2026-07-21,
  which left an invited teammate on an empty sidebar with no way to ask for access.) Vaults that
  predate the reversal are untouched: no grant means private, and the owner flips it in Access. Keep
  this in lockstep with `permissions/vault-docs.ts` (the readable-set dual that gates live sync +
  registry listings). The Access panel's vault-level control is **"Entire vault"** and **enforces** a
  mode rather than defaulting it: `PUT /api/orgs/:orgId/team-access` (`http/routes/shares.ts`,
  owner/admin) clears every org-principal row on every folder/file in the org's collections and
  upserts the vault row, all in one transaction — per-**user** rows survive, so people shared with by
  name keep their access. `GET` on the same path returns the mode plus the surviving overrides, which
  is what lets the panel confirm with exact counts before writing. Grants rank `edit=2 > view=1 >
  everything else 0` (`locked`/`denied` grant nothing, they only cap), and **only a narrowing kicks
  sockets**: a cleared item row kicks its docs iff its rank exceeds the target's, the posture kicks
  every doc iff it dropped — so Read-only→Shared and Private→Shared kick nobody, Shared→Read-only and
  →Private kick everything. `grantId` is stable (the vault row is upserted in place, deleted only for
  Private) and a no-op re-apply clears nothing, kicks nobody and broadcasts nothing.
  `GET /vaults/:id/locks` reports the Read-only posture as a synthetic `vault` lock row (id
  `vault:<orgId>`, `permission: 'locked'`) plus the **lifts** — the surviving org `edit` rows and the
  caller's own per-user `edit` rows — so the sidebar can padlock everything except what a grant frees.
  Creates are gated by `permissions/http-gates.ts` `canCreateIn` (= `canEditFolder` in a folder;
  `vaultRootWritable` at the root, which a per-user vault-scoped `edit` lifts) and attachment uploads by
  `canWriteAttachment` (vault posture only — a blob has no folder to resolve a lock against); refusals
  carry `code: "no_write_access"` and are checked BEFORE the `root_frozen` latch. `onAuthenticate`
  re-resolves `effectivePermission` at connect, so a pre-revocation edit token cannot be replayed for the
  rest of its TTL.
  `POST /vaults/:vaultId/access-check` (member-gated, `ACCESS_CHECK_MAX` 2000, `runPool` at
  `config.backfillConcurrency`) answers per-doc `effectivePermission` so the desktop can cross-check a
  revocation against the resolver rather than against the listing that announced it; an id with no row
  in this vault is left UNANSWERED, never `none`. `listDocsInVault`'s deleted branch resolves a
  hard-deleted folder's ancestry from `folder_tombstones` (`d.deleted_at >= n.created_at`, so a dead
  tombstone cannot claim a note created later) — without it a folder delete reaches a share-only
  member as a REVOCATION (no tombstone) instead of a deletion.
- `http/routes/vault-reads.ts` — server stand-ins for the desktop's SQLite reads, for a client with no
  local index: under `/api/vaults/:vaultId/` (session, any member; 401/404/403 like `graph`)
  `notes/:docId/backlinks`, `tags`, `properties`, `properties/:key/values`, `recent`, `titles`
  (keyset cursor), `resolve-link?name=` (path → basename → title, case-insensitive, like `index.rs`) and
  `POST knowledge/query` (MCP `query_knowledge` input via `parseKnowledgeArgs` + `createKnowledgeQuery`).
  Each resolves `listReadableDocsInVault` FIRST and computes every row, count and link target over it;
  an unreadable note's backlinks are 404. `notes/:docId/related?relation=&columns=` feeds the page
  editor's related records view (S2b): the note's typed `noam_relationships` edges of one relation, each
  target only if readable (else absent), with up to two frontmatter properties and approval status.
  Tags are frontmatter `tags` only (inline `#tags` are not
  indexed server-side); no tasks endpoint (the server has no task index). Every list is capped.
- `http/routes/sidebar-lists.ts` — the web sidebar's lists, each over `listReadableDocsInVault` FIRST
  (so personal spaces, item-Private and deleted notes never surface): `GET /api/vaults/:vaultId/types`
  (member; frontmatter `type` values read like `/properties/:key/values`, `{ types: [{ value, count }] }`
  by count then value; optional `folderId`/`teamGroupId` narrow it exactly like `/notes-list`), `GET /api/vaults/:vaultId/notes-list?type=&folderId=&teamGroupId=&sort=updated|title|created|name
  &cursor=&limit=` (member; default 50, max 200; folder = subtree; keyset cursor validated like the feed's,
  400 `invalid_cursor` — `sort=title` keys on `left(title, 512)` + id in ORDER BY, keyset and cursor
  alike, so a long title cannot outgrow the decoder; `sort=name` keys the same way on the lowercased file
  stem, the name a row SHOWS, which is what the web's "Title A to Z" asks for; a NUL byte in a param is 400 `invalid_param`; `{ items: [{ docId, relPath, excerpt, approval, freshness, team, updatedAt,
  createdAt, ownerName, tags, icon, type }], nextCursor, total }` (`type` = the page's first frontmatter `type`, as `/types` counts it; `tags` = the frontmatter `tags` read by `frontmatterTags` like `/tags`, at most
  `LIST_TAGS_MAX` 8; `icon` = the page's `noam_icon` as `render/presentation.ts noteIcon` reads it, only
  under `noam_presentation_version: 1`, `{ kind: "lucide", id, color } | { kind: "emoji", value } | null`),
  excerpts cut like Needs review's, approval from
  `note_knowledge_state.source_revision` like the sweep, `team` = the group whose grant reaches the note
  most closely) and `GET /api/orgs/:orgId/teams` (member, 403 otherwise; `{ teams: [{ groupId, name, kind,
  noteCount, locked?, isMember }] }`, only groups whose view/edit grants reach a note the caller reads,
  `locked` when every such grant is `view`, never a member list; counted per group in SQL; the caller's OWN
  teams also carry `memberCount` and `folders: [{ id, vaultId }]`, the folders it holds view/edit on that
  the caller can see, which is what a team space is made of; an own team whose visible folders hold no readable note yet is listed too, `noteCount: 0`, so its space exists before its first note).
  `notes-list?properties=1` (only `1`/`0`, else 400 `invalid_param`) adds per row `properties` (flat
  frontmatter from a 32 KB index prefix, `PROPERTIES_SOURCE_CHARS`, `noam_*` dropped, capped; `null` when
  the text never reached the server), `canEdit` (`effectivePermission === "edit"`) and `approvedAt` (only while the live text is the
  approved text); without it the shape is unchanged. `PUT /api/notes/:docId/property { key, value: string |
  null, expectedRevision? }` (`http/routes/note-properties.ts`, session, `effectivePermission` edit else 403
  `no_write_access`, none → 404) sets or clears ONE flat frontmatter key as a minimal span edit planned by
  `knowledge/frontmatter-set.ts planSetProperty` under the doc writer's per-doc lock (`durable`): only a plain
  `key: scalar` line is touched (comments, CRLF and everything else byte for byte), a missing block is
  created, `noam_*` keys and multi-line/control-character values are 400, and a list, block scalar, mapping,
  anchor or duplicate key is 409 with nothing written, for a clear (`null`) as much as a set; a block list
  is seen past blank and comment lines, and a `key:value` with no space, a quoted value with text after it, a quoted value or a
  `{…}`/`[…]` spanning lines, an indented root mapping and any column-0 line that is no key refuse the whole block (a
  plain `null`/`~`/`true` is rewritten quoted when that string is asked for); 409 `content_not_on_server` / `revision_conflict` like
  the approvals route; answers `{ revision, changed }`. Proofs: `tests/note-properties.test.ts`,
  `tests/frontmatter-set.test.ts`. `PUT /api/notes/:docId/icon { icon: string | null, color?: string | null }`
  (`http/routes/note-icon.ts`, same gate: edit else 403 `no_write_access`, none → 404; body ≤ 1 KB) gives a
  page its own outline icon or clears it: `icon` is a lucide name (lowercase words joined by dashes, ≤ 64,
  else 400 `invalid_icon`), `color` one of violet, blue, teal, green, amber, orange, rose, slate (400
  `invalid_color`; dropped with a `null` icon). `knowledge/page-icon.ts planSetPageIcon` plans it as minimal
  span edits of `noam_presentation_version: 1`, `noam_icon: lucide:<id>` and `noam_icon_color` through
  `frontmatter-set.ts planSetReserved` (the one way a `noam_*` key is written, never reachable from the
  property route), under the doc writer's per-doc lock, so every other byte is kept and an unmodelled
  frontmatter is 409 with nothing written; 409 `content_not_on_server`; answers `{ revision, changed }`. MCP
  `set_page_icon` is the same plan behind `edit_note`'s gates (`requireWritableContent`: scope, egress, run
  taint). Proofs: `tests/note-icon.test.ts`. **Database pages** (`knowledge/database-page.ts`, pure; the web's
  `databaseModel.ts` reads the same keys): a page whose frontmatter says `noam_kind: database` shows the pages
  of `noam_database_type` as a list, a table or a board (see **Database pages** under Web client pages). It is a
  way of LOOKING at pages and grants nothing: the rows a viewer gets are the ordinary type list over what they
  already read, and nothing under `src/permissions/` knows the kind. MCP: `create_database { vaultId, relPath,
  type, view?, columns?, group?, sort?, description? }` is `createNote({ insertOnly })` with `databaseText`, so a
  create's gates apply and a page already at the path is never adopted or overwritten; `update_database { docId,
  type?, view?, columns?, group?, sort? }` plans minimal `planSetReserved` edits of only the settings named
  (`null` clears columns, group or sort), behind `edit_note`'s gates, and refuses a page that is not a database;
  `set_page_property { docId, key, value | null }` is the property PUT's `planSetProperty` behind the same gates
  (a board's card move, a table's cell). Settings are validated by `parseDatabaseChanges` (type 1 to 40
  characters, view one of three, ≤ 12 columns, never `type` or `noam_*`). `inbox/to-sort.ts` leaves database
  pages out (`isDatabaseHead`). Proofs: `tests/database-page.test.ts`. A group
  grant reaches nothing under an item set Private, as in the resolver.
  **Relationships** (`knowledge/relationships.ts`, pure; the web's `relationsModel.ts` reads the same shape):
  a frontmatter property whose values are ALL `[[page]]` links (never `type`, `tags`, `aliases`, `title` or
  `noam_*`), resolved like any wikilink (path, then file name, then title). It points at pages and grants
  nothing. MCP: `list_relationships { docId }` (`read_note`'s gates; each relationship with its pages, a link
  the TOKEN cannot open or that names no page as `{ link, found: false }`, at most `LIST_RELATIONSHIPS_CAP`
  resolved, resolved targets recorded with `mcpRecordListed`), `add_relationship { docId, relation, target }`
  and `remove_relationship` (`edit_note`'s gates via `requireWritableContent`; `relation` is a name or key
  matched by `relationSlug`, the page's own spelling kept, a new one written as its slug; `target` a docId or
  name the token can open in the same vault, or for a removal the link text; the link is the file name, or
  the whole path when a namesake the token reads exists; a removal takes out the link as typed and every stored link
  that RESOLVES to the same page, never a namesake's; an add of a page some stored link already RESOLVES to
  (another spelling: path, title, `.md`, heading, alias) changes nothing, and a namesake's link never counts; an add records a managed target with `mcpRecordListed` BEFORE the
  write and re-runs `mcpWriteCheck`, so a service token cannot carry a managed page's name into a note outside its space,
  `managed_taint`). Each is ONE `frontmatter-set.ts planEditList` edit
  of that property's line under the doc writer's per-doc lock (a flow list `[...]`, 50 items at most, every
  other byte kept; the last item out removes the line; a property holding anything but links, or a
  frontmatter the planner does not model, is refused with nothing written). `GET
  /api/vaults/:vaultId/page-faces?ids=a,b` (member; ≤ `PAGE_FACES_MAX` 100 ids) answers `{ faces: [{ docId,
  icon, type }] }` for the ids in the caller's readable set only (any other id is simply not answered), which
  is what the web's relationship cards draw. Proofs: `tests/relationships.test.ts`.
  `http/routes/search.ts` — `GET /api/vaults/:vaultId/search?q=&cursor=&limit=` (member; default 20, max 50;
  q ≤ 200, blank 400 `query_required`): over the readable set plus the published-only set (knowledge base pages
  a reader reads only as published), minus hidden kinds and deleted notes, ranked by the shared **hybrid
  retrieval** (`index/hybrid-search.ts`, #202): Reciprocal Rank Fusion of one rank per page from BM25 over
  `note_chunks`, vector similarity over `note_chunks` (only while the workspace's meaning search is ready; else
  skipped, never an error) and the note-level match on `note_index.search_tsv` (migration 042) via
  `websearch_to_tsquery`, a title/path substring match and a body substring fallback for word-less queries (live
  pages only); a title hit still ranks first. Published-only pages are matched ONLY through their current
  approval's chunks and shown with the approved text and name, approval `approved`, no freshness. Keyset-paged
  over the fused order (first 1000 pages), `total` = every page any list matched; `{ items: [{ docId, relPath,
  snippet: { text, matches }, approval, freshness, passage }], nextCursor, total }`, snippets plain text (no
  frontmatter) with UTF-16 offsets. MCP `search_notes` and the Ask's retrieval run the same ranking
  (approved-first, `mcp/service.ts mcpSearchReadings` for their sets; results carry `passages` with
  `headingPath`, `blockId`, `revision`, `reading`, and `access: "published"` pages are read with
  `read_approved_note`). The vector side scans exactly up to `EXACT_SCAN_MAX_DOCS` (1000) candidate pages and
  above that uses the embedder's HNSW index with pgvector ≥ 0.8's iterative scan, over-fetched and intersected
  with the candidates (exact again if it comes up short). Each passage list caps a page at `passagesPerPage`
  chunks in SQL before its limit, and `total` counts keyword matches past the depth. An MCP or Ask query is
  never sent to an EXTERNAL embedder when the pages it may carry (the Ask's open note, what the run READ from
  managed spaces, `egress_taint`, and the managed names it was LISTED, `egress_listed_taint`, migration 065,
  written by `mcpRecordListed` / `mcpRecordReturnedFolders` for every credential but never write taint) sit in
  a managed space whose rules refuse that model, or in one deleted since (fail closed, `managed_space_gone`)
  (`egress/policy.ts mcpQueryEmbedCheck`, `egressCheck` action `embed`): it searches by keyword alone. An
  OAuth run's taint is keyed by person, so a space of ANOTHER workspace is judged by that workspace's allowlist
  and its own list and audited there with its folder ids; the caller's workspace logs only
  `managed_taint_other_workspace`. A refusal is audited at once, every `allowed` row only by the grant's
  `beforeSend` (`AsyncEmbedder.embed` `EmbedOptions`), which the embedder calls after the URL and DNS/address
  checks pass and immediately before the transport connects: never on a URL or DNS refusal, an audit error aborts
  the dispatch, and a later connect or TLS failure can still leave the row (a dispatch, not a delivery). `approved` reads the org list, each space's list and whether its folder still
  exists in ONE statement, so a delete racing the check is refused, never read as "no rule" (#239). On the web
  search (`hybridSearch` `operators: true`; the Ask and MCP send questions, whose quotes are not filters), explicit
  operators (`-word`, `-"phrase"`, `"phrase"`, `or` between alternatives; `chunk-search.ts queryOperators`, quote
  first, so a `-` inside quotes is part of the phrase) narrow the pages EVERY list is computed over
  (`pagesMeetingOperators`: every phrase of at least one alternative inside one passage of the page's reading, an
  alternative with no phrase asking for nothing; no passage with an excluded word; an unchunked live page by its
  note index; an approved reading whose current approval has no passages yet by that approval's text; a
  published-only page only while the rankers would search it, the approved-title guard included);
  the rest of the query still ORs its words, and a query of only exclusions adds the published-only pages left as
  their own list. A
  published-only row's cursor time is its approval's `approved_at`, its hidden kind is read off the approved
  text (`hiddenPublishedAmong`), and an approval with no `rel_path` is named from its approved text
  (`publishedFace`), never the live name; such an approval's chunks carry no title, and an approved reading
  whose chunk title does not match that rule yet (cut before it) is no candidate for a published-only reader
  until the backfill re-cuts it. The keyword list reaches up to 1000 DISTINCT pages (the web takes one passage
  per page), the vector list 100 distinct pages whatever `passagesPerPage` (`searchChunkVectors` `maxPages`, in SQL, so each
  keeps its best `passagesPerPage` chunks; after an index scan picks the pages, an exact pass over those pages
  only refills their passages), and an index scan short of `k` always falls back to the exact scan. A `?k=` call with no `limit`/`cursor` reaches the legacy `{ results }`
  search in `graph.ts`, over the same sets (published-only pages, no hidden kinds) and the same fused ranking, but
  with neither graph expansion nor ranking signals (see Graph-aware retrieval below). `GET /api/vaults/:vaultId/personal-space`
  returns `{ folderId, path }` or 404 `no_personal_space` and never creates (`findPersonalSpace`). Proofs:
  `tests/search-api.test.ts`, `tests/hybrid-search.test.ts`; latency `pnpm run bench:hybrid` (opt-in).
  **Graph-aware retrieval** (#203): web search, MCP `search_notes` and the Ask (`hybridSearch` `graph` +
  `signals`) follow ONE hop from the top `GRAPH.seeds` (3) direct hits along `[[wikilinks]]` (`note_links`, which
  holds link-valued properties too) and typed relationships (`note_relationships`), at most `perSeed` (3) per seed
  and `max` (6) per search, the query's own matches first (`index/graph-expansion.ts`). A neighbor is resolved
  ONLY among the pages the search runs over (after every gate, hidden kind and web operator), so an unreadable
  target is never reached; of two pages with the linked name, the one nearest the linking page. A seed's links
  come from the text the caller is SERVED of it: a seed searched in its approved reading (published-only, or
  approved-first for MCP and the Ask) follows its current approval's links only, never `note_links` /
  `note_relationships` (the draft's), read from that approval's first `LINK_SCAN_CHARS` only (one
  `note_approvals_doc_idx` probe per seed, `ORDER BY id DESC LIMIT 1`, never its history). A published-only
  neighbor is reached by a WIKILINK only, looked up and matched by its approved name and needing an approval, so an
  unpublished rename moves nothing for that reader. Known gap: a published-only page whose approval predates stored
  paths (`note_approvals.rel_path` NULL) is not reachable by `[[link]]` until it is next verified. A typed relationship resolves only among pages the caller reads
  LIVE, by their indexed identity (`note_knowledge_identities`), exactly one holder or nothing: `query_knowledge`
  traversal's rule, whose readable set is live only. So a published-only page is never a relationship target and
  its approved ids are not counted (no approval is read to resolve one, and no draft can move one); known gap: a
  relationship from a page the caller reads to an id that only a published-only page holds is not followed, and
  one whose id a page read live AND a published-only page both hold resolves to the live one. A note deleted after
  the readable set was taken is no relationship target (the identity lookup joins live notes) and no web result
  (the web's time and detail queries skip it). The rows read are bounded: one 20 000-character head per seed
  (`LINK_SCAN_CHARS`), its first `MAX_EDGES_PER_SEED` (50) links each checked by one `note_links` primary-key
  probe on `(from_doc, to_title)` alone, and its first 50 relationships through a per-seed `LIMIT`, so at most
  seeds × 50 rows of each kind. Resolving link names (path, then file name, then title order) ranks each file name
  and each title ONCE among the caller's pages that hold it, never once per link naming it, and hands back its
  first `LINK_CANDIDATES_PER_NAME` (16) + 1 (the one more says it is crowded), plus any page whose full path a link
  names whatever the cap: 10 000 `README`s named by 150 path links cost one ranking of those 10 000 rows and 17 rows
  back, never 1.5 million (page, link) pairs. A key is CROWDED when more than 16 pages answer to its deciding name
  (its file name when any page has it, else its title), live and published-only pages counted together, decided
  per key (`crowdedKeys`), so one crowded name never stops another link: a crowded key resolves only by its full
  path, never by guessing a copy. Published-only candidates are ranked by their approved path, never the draft's
  file name. A
  published-only candidate is matched by its approved name, which is on its current approval, so whenever a seed
  has a link the lookup reads ONE current approval's stored path (an index probe, never its text) for every page of the caller's published-only set before the name filter; a fresh
  neighbor's approval is checked with one `EXISTS` probe, never its history. The neighbors are one more fused RRF list,
  each capped at `belowSeed` (0.98) of the LOWEST seed's score, so the top direct hits keep their places. A neighbor
  the query matched none of the words of is `graph.linkedOnly` (`search_notes` marks it `linkedFrom` + `via`); a
  direct match a link raised is still a direct hit. The Ask (`hybridSearch` `neighborsBeyondK`, `topK`) gives its
  six DIRECT slots to the six pages with the best relevance of their own (`directScore`, no graph lift), so a link
  never pushes out a direct hit, then takes up to `ASK_LINKED_BEYOND_K` (3) more pages the graph lifted (linked-only,
  or a direct match a link raised from further down) that rank before the sixth direct one (any rank when there are
  fewer than six). Each of the six carries `primaryRank` (its place by its own relevance; `search_notes` passes it
  only for the Ask's internal `linkedBeyondK`), and the Ask reads and budgets those six FIRST, in that order, then
  the pages the graph lifted (direct ones, then linked-only), so a lifted or linked page only gets what the six
  leave (a primary hit is still cut to `maxDocChars` and to whatever budget is left when it is read).
  `search_notes` drops a linked-only result whose seed it did not return (deleted since the search), so
  `linkedFrom` always names a returned row.
  Then the ranking signals (`index/ranking-signals.ts`): helpful votes, views (180 days, decayed over 90) and recency
  for time questions only (a published-only page by its approval's time) are on; `verified` (approved text served), `stale` and `structure` (inbound links from pages the caller reads live) are
  implemented and tested but weighted 0, because the ablation found each cost a kind of question
  (`DEFAULT_SIGNAL_WEIGHTS`). Workspace-wide aggregates over pages already retrieved, a multiplier within
  ±`SIGNAL_CAP` (0.5%), so they only break near-ties; page ranks are competition ranks, so a true tie stays one.
  Signals are judged at one moment per search (`hybridSearch` `now`, which usage and recency read instead of SQL
  `now()`; usage reads the 180 days ENDING at that moment, never more): the web search cursor carries it (`n`) and
  a hash of the ORDER of the ranked rows (`r`, `rankHashOf`: their ids in order as one JSON array, never their scores,
  so ids holding a newline cannot make two lists hash alike), and is signed with the `query_knowledge`
  cursor's HMAC (`knowledge/query.ts sealCursor` / `openCursor`, which also bind the person and the vault into the
  MAC, `cursorBind`, and compare it with `timingSafeEqual`), so an edited cursor or one replayed by someone else is
  400 `invalid_cursor` and the client cannot pick the moment. A later page whose ORDER differs from page one's
  (an edit, a delete, a vote or view that swaps two rows) is 400 `invalid_cursor` too, never a repeated or skipped
  row; one whose scores moved but whose order did not (a first view of the top hit) is served, starting by position
  right after the cursor's row. The web app reads page one only. The next cursor starts after the last row SHOWN (a row
  deleted between the time and detail queries is not named in it, and the hash leaves it out); a first page that
  showed nothing that way hands back a START-of-results cursor (`b: "1"`), never a sentinel id a real note could
  have. (The `near` cursor's hash joins ids with NUL, which a Postgres `TEXT` id cannot hold, so it is unambiguous
  as it is.) MCP
  `query_knowledge` takes `near` (≤ 1000 chars): its candidates are what `search_notes` would rank for that text
  inside the tool's readable set, i.e. pages read LIVE only (a published-only knowledge base page is not in it, as
  for every `query_knowledge` filter, since its property filters and evidence read the live text; the tool
  description says so), with the same search set, `mcpQueryEmbedCheck` with tool `query_knowledge`, graph and
  signals (`QUERY_KNOWLEDGE_NEAR_K` 200); then `where` / `traverse` / `text` narrow them and results come in rank
  order. A `near` cursor carries a hash of the ranking (its mode and order) and the moment it was judged at
  (`rankHash`, `rankAt`): another ranking (a run tainted by page one now searching keyword-only, a vote that broke
  a tie) is `cursor_expired`, never a skipped or repeated row. `parseKnowledgeArgs` refuses `near` for every other
  caller (the HTTP `knowledge/query` route, factory selectors). Ablation: `RETRIEVAL_EVAL_ABLATION=1 pnpm run
  eval:retrieval` (its `#202 baseline` row also turns competition ranks off, `setRetrievalTuning` `tieRanks`), and
  the eval holds a separate floor for the linked questions (`LINKED_FLOORS`).
  Proofs: `tests/graph-retrieval.test.ts`.
  **Saved filters** (migration 052; `filters/`, `http/routes/filters.ts`; the web's Filters group and window
  are its UI). `saved_filters` holds a person's own filters per (vault, user): a name (1–60, unique per person
  case-insensitively) and 1–8 rules `{ field, op, value }`, all of which a page must meet. Fields `type`, `team`,
  `tag`, `status` (`needs_review | stale | draft | approved`, `rules.ts rowStatus`, the web row pill's rule),
  `owner` (a user id or `"me"` = the filter's owner; `notes.created_by`) with `is` / `is_not`, and `updated` with
  `within` `7d | 30d | 90d`. A filter is a VIEW, never a grant: `apply.ts applyFilterRules` only ever narrows ids
  the caller already reads, and nothing under `src/permissions/` reads the table. "Team is X" is the team a list
  ROW names (`groups/note-teams.ts noteTeams`, the closest group grant), not grant reach. `store.ts` is the only
  reader/writer and every call is keyed by (vault, user), so someone else's id behaves like an unknown one.
  Routes (session, any member; a `gate` middleware answers 401 / 404 / 403 BEFORE the 8 KB body limit's 413
  `body_too_large`): `GET /api/vaults/:vaultId/filters` (each rule with a `label`: the team's or person's name,
  `null` once gone or no longer shown by any page the caller reads), `GET …/filters/options` (`{ types, tags, teams, owners }` read off the caller's readable
  pages, most used first, capped), `POST …/filters/count { rules, folderId?, teamGroupId?, subteams? }` →
  `{ total }`, `POST …/filters` (201), `PUT …/filters/:filterId`, `DELETE …/filters/:filterId`. Refusals carry a
  `code`: 400 `invalid_name` / `invalid_characters` / `no_rules` / `too_many_rules` / `invalid_field` /
  `invalid_op` / `invalid_value`, 400 `unknown_team` / `unknown_person` (a rule may only name a team or person
  from the caller's own options; an edit may keep what the stored filter already named), 400 `too_many_filters`
  (50 per person, counted under a per-person lock), 409 `name_taken`, 404 `filter_not_found`. `notes-list?filterId=` applies
  the caller's filter after the scope, type and hidden-kind narrowing (someone else's id is 404
  `filter_not_found`). MCP (`filters/mcp.ts`): `list_filters` (rules in plain words plus what a rule may name),
  `save_filter` (teams and people by id or name), `delete_filter`, and `list_notes` takes `filterId`; a person's
  own token/OAuth or an agent token they minted whose scope is the WHOLE vault (`mcpScopeIsVaultWide`): a filter's
  name and rules are the person's words about everything they read, so an agent scoped to folders or notes is
  refused (`forbidden`; to `list_notes` its `filterId` is an unknown filter), and saving or deleting also needs
  the token's vault-wide `edit`. A service identity and the Ask are refused (no person, no filters). Options are
  computed over the TOKEN's readable set: types and tags minus `hiddenStaleDocs` and managed pages (their
  frontmatter is managed content), teams and owners off every page it reads (which team a page belongs to is not
  its text, so a team whose pages are all managed can still be named). `list_notes` with a filter is a query, not
  a listing: it drops `hiddenStaleDocs` and records with `mcpRecordReturned` what it returns plus every page a
  type or tag rule was true of (`applyFilterRules` `textHits`: an "is not" says as much by leaving a page out), so
  managed pages among them taint the run as a search does. A rule's `label`
  (HTTP and MCP) is read off the pages the caller reads NOW (`ruleLabels`): a team is named only while one of them
  still belongs to it, a person only while they made one (or are the caller), so a stored rule never keeps naming
  a team or person its owner lost sight of. A filter id that could not be one (a NUL, over 64 characters) is 404
  `filter_not_found`, and half a surrogate pair in a name or value is 400. `createFilter` counts under a
  per-(vault, user) advisory lock in its own transaction, so concurrent saves cannot pass the cap. Known gap: a page with no indexed live
  revision counts as a draft for a status rule without peeking its CRDT. Proofs: `tests/saved-filters.test.ts`.
  **Page types** (migration 053; `pagetypes/`, `http/routes/page-types.ts`; the web's type window is its UI).
  `page_types` holds a workspace's set-up types per vault, keyed by the name trimmed and lowercased: a name
  (≤ 40), ≤ 20 `properties` `{ key, kind, required }` (kinds `text | number | date | checkbox | tags | people |
  pages`; a key is a frontmatter key as pages write it, never `type` or `noam_*`), ≤ 100 types per vault. A type
  is never renamed (a PUT whose name's key differs from `:key` is 400 `key_mismatch`); the same name in another
  case replaces it in place. **Typing is derived, never written** (`match.ts effectiveTypes`, pure): a page that
  says `type:` is those types (a value naming a set-up type reads as that type's own name whatever its case, so
  `meeting` and "Meeting" are one row; any other value is kept as written); a page that says none and has a
  value for EVERY required property of a set-up type counts as that type, the one asking for the most
  properties winning and a tie filing it under neither; a type with no required property claims nothing; keys
  match exactly and an empty value is no value. No page's text, approval or revision changes. Every LIST reader of a
  page's type goes through it (`store.ts typeReader` → `typesOf` / `is`): `/types`, `notes-list` (`type=` and the
  row's `type`), a saved filter's Type rule and options, the governance sweep's type rules
  (`verification.ts noteTypesForSweep`, per vault), the knowledge base tree's row face and the team home's Projects and Meetings; `scanHeads` takes
  any-of needles (`typeNeedles`: `type` and each type's first required key) so the prefilter stays cheap. A type
  groups and lists pages, never grants: nothing under `src/permissions/` reads the table. Routes (session; a
  `gate` answers 401 / 404 / 403 before the 8 KB body limit's 413 `body_too_large`): `GET
  /api/vaults/:vaultId/page-types` (any member; `{ types, canEdit }`), and for owners/admins only (403
  `not_admin`) `POST …/page-types/preview { name, properties }` → `{ filed, partial }` over the CALLER's readable
  pages (`filed`: pages the draft would file once saved; `partial`: pages with only some of its required
  properties, or that another type claims as well), `PUT …/page-types/:key`, `DELETE …/page-types/:key` (404
  `type_not_found`); a save or delete re-sweeps the org, since review rules go by type. Refusals are 400 with a
  `code`: `invalid_name`, `invalid_characters`, `invalid_properties`, `too_many_properties`, `invalid_property`,
  `reserved_property`, `duplicate_property` (case-insensitive), `invalid_kind`, `too_many_types`, `key_mismatch`.
  MCP (`pagetypes/mcp.ts`): `list_types` (any credential of the workspace; definitions and what files a page,
  no counts), `save_type`, `delete_type` (a person's own token/OAuth with the owner/admin role, or an agent
  token one minted, AND vault-wide `edit` scope; a service identity and the Ask are refused). `save_type` also runs `mcpWriteCheck` at the root, so a run tainted by a
  managed read cannot put that text in a type's name or property names (`managed_taint`); `delete_type` carries no words and is not gated. Known gaps: the
  open page's heading icon on the web and the desktop app still read only the page's own `type`; a property's
  kind is not used by the Properties panel yet; MCP `search_notes` / `query_knowledge` property filters, the Ask
  and an Automation's source selector still read the raw frontmatter `type` (a filed page is found there through a
  saved filter, `list_notes` `filterId`); "has a value" is `frontmatterEntries`' reading, so an unquoted
  `[[link]]` or a block scalar does not count; with a setup deleted a value keeps its case again, so a filter saved
  as "Type is Meeting" misses pages that write `meeting` (the window that deleted it moves its open list to the pages' spelling; another tab's remembered list does not). Proofs: `tests/page-types.test.ts`.
  **The Inbox's To sort** (migration 054; `inbox/`, `http/routes/inbox.ts`; the web's Inbox is its UI).
  `GET /api/vaults/:vaultId/to-sort?folderId=&teamGroupId=&subteams=` (session, any member; 401 / 404 / 403
  like the lists) answers `{ items: [{ docId, vaultId, relPath, excerpt, createdAt, by, suggestion }], total,
  truncated, types }`: the CALLER's own new pages with no type, newest first, over `listReadableDocsInVault`
  narrowed to a space exactly like `/notes-list` (`inbox/to-sort.ts toSortList`). A page is listed when
  `notes.created_by` is the caller (an agent token's pages carry its minter there and the agent in
  `created_participant`, so "you and your agents" is one column; `by` is `{ kind: "you" }` or `{ kind:
  "agent", name, color }`), it was made in the last `TO_SORT_DAYS` (30), it has no type as every list reads one
  (it says none and no set-up type files it, `pagetypes/` `typeReaderFor`), it is not a connected source's
  import (`source_items`) nor an Automation's output (`factory_receipts`), not a hidden kind, not deleted, and
  the caller has not left it without a type. At most 100 come back; each page's type is read off the whole frontmatter window (`FRONTMATTER_CHARS`), and the newest 500 candidates are always looked at, then older ones 250 at a time while the list is not full (5,000 at most), so newer pages that already have a type never hide an older one that has none (`truncated` when more than 100 fit or the scan stopped early).
  Nothing is stored for the list: it is read off `notes` each time, and it only ever narrows what the caller
  already reads. `suggestion` (`inbox/suggest.ts suggestType`, pure) is `{ type, why }` or null: the set-up
  type whose required properties the page carries the most of (`properties`), else a type one of its tags
  names (`tag`), else a type a word of its file name names (`name`), singular or plural; set-up types before
  the values pages already say. `types` is what a page can be filed under (set-up types, then used values,
  most used first, 50 at most). `PUT /api/notes/:docId/inbox { dismissed: boolean }` (any reader of the note,
  404 otherwise) writes or clears the caller's own `inbox_dismissals` row: a view choice, never a grant, and
  no page changes. Filing is the ordinary property PUT with key `type`; the Inbox adds no way to write a page.
  The needs-review feed's items gain `canApprove` (owner/admin or a named verifier, as the approvals route
  decides) and `request: { by, at, message } | null`, set whenever the page's `note_lifecycle` is `in_review`,
  whatever `state` the sweep gave it. MCP (`inbox/mcp.ts`): `list_inbox` (a person's own token/OAuth, or an
  agent token they minted whose scope is the WHOLE vault, like saved filters; a service identity and the Ask
  are refused; listed for the TOKEN, minus `hiddenStaleDocs` and managed pages, with no page text, recorded
  with `mcpRecordListed`) and `file_page { docId, type }` (`mcp/service.ts fileNoteUnderType`: `edit_note`'s
  gates via `requireWritableContent`, the value from `fileTypeValue`, 1 to 40 characters on one line, a set-up
  type's own name whatever the case, written as one minimal `planSetProperty` edit; `type: null` leaves the
  page without a type for the token's person and changes nothing, and needs the same whole-vault scope as `list_inbox`). There is no agent tool for "To approve":
  agents never verify. Known gaps: a person who uses no types sees every new page of theirs for 30 days unless
  they leave each one; a page whose text has not reached the index yet is listed as having no type, with no excerpt, so a page made with a type can be listed for the couple of seconds before its text lands (the web hides a page it seeded with a type for 15 s and re-reads the list 3.5 s after the pages change); the batches are separate reads, de-duplicated by id, so a page made between two of them can cost that read one row. Proofs: `tests/inbox.test.ts`.
  **Hidden kinds** (`registry/note-kinds.ts` `isHiddenKind`): `noam_kind: folder-presentation` (folder
  companions) and `noam_kind: index` (generated index pages, e.g. the demo seed's `<Folder>/_Index.md` and
  `_Vault Index.md`) are skipped by `/recent`, `/types`, `/notes-list` (and its total), `/teams` counts
  and What's new, and `GET /api/notes` (the registry pull, which must keep them for desktop sync) flags them `hidden: true` for the web folder tree when asked with `?flags=hidden` — never by filename, since real notes may start with "_". Needs review still lists
  them when governance flags them. A demo vault seeded before the marker keeps unmarked index pages
  until it is re-seeded (`pnpm run seed:demo:reset`). Proofs: `tests/sidebar-lists.test.ts`.
- **Groups, departments and SCIM** (migration 030; `groups/store.ts`, `scim/`, `http/routes/scim.ts`).
  `groups` are org-scoped (`kind` `group` | `department`, immutable; `external_id` = SCIM `externalId`;
  soft-deleted via `deleted_at`, which also drops the group's memberships, stewards and share rows in one
  transaction). `group_members` copies `org_id`/`kind` under a composite FK, so a partial unique index
  keeps a user in **at most one department per org**; joining a department LEAVES the previous one in the
  same transaction (IdPs send add/remove in no guaranteed order). `shares.principal_type` gains
  **`group`**: view/edit only (`POST /api/shares` refuses a group `locked`/`denied`, and a group of
  another org is 404). Both `resolver.ts sharePermission` and `vault-docs.ts` (`vaultAccess`,
  `scopedDocs`, `listVisibleFolders`) read group membership through ONE SQL fragment,
  `permissions/groups.ts userGroupIdsSql`, and gate it exactly like the org grant: members only, dropped
  by item-Private, still lifts out of a sealed vault, capped by locks and user denies; a vault-resource
  group grant is vault-wide (`vaultRootWritable` honours a group vault `edit` too). Pinned by
  `tests/group-grants.test.ts` (resolver ⇔ readable set ⇔ who-can-access on the same fixtures).
  **Stewards** (`group_stewards`, departments only; `PUT /api/orgs/:orgId/groups/:id/stewards`,
  owner/admin, refuses anyone not a CURRENT member of that department, 400 `not_in_department`) pass
  `shares.ts canManage` on a folder/file that their department holds a view/edit row on (itself or an
  ancestor folder) — never on the vault posture — as a capped delegate (`stewardCapFor`,
  `canManage.stewardCap`). The cap is the department grant's EFFECTIVE worth there, as the resolver
  treats a group grant: `none` under item-Private (org `denied`) or a deny on the steward, `view` under a
  lock; and it requires the steward to still be in the department and the org. Leaving a department (a
  move, a removal, a replace, a SCIM user DELETE) or the ORG (`orgs.ts revokeMembership` — admin
  removal, leave, SCIM deactivation) deletes that steward row in the same transaction (a SCIM deactivation of someone already removed by hand does it in its own query); coming back does
  not restore it. An ordinary removal or leave also deletes the person's `group_members` rows in that
  org; SCIM deactivation KEEPS them (`keepGroupMemberships`: the IdP owns them and may not re-send them
  on reactivation). Two rejoin gates keep those rows from coming back to life: a join code or an
  invitation is refused (403 `scim_deactivated`) for anyone whose `scim_users.active` is false in that
  org (checked before the join, so an `active:false` racing a join can still leave them a member, with
  no group rows); and any other join-code or invitation rejoin of someone who is not a member clears
  their group rows first (`groups/store.ts clearGroupRowsForRejoin`, under the per-user lock; on the
  invitation path that commits before Better Auth inserts the member, and an already-member accepting
  a stale invitation keeps their rows),
  because a group row written while they were not a member (an IdP resync after an admin removed them)
  must not outrank the admin's removal. `revokeMembership` takes that per-user lock too, and deletes
  `group_members` before `group_stewards` like `addMembers`, so an admin removal and an IdP department
  move serialize. (`tests/scim-rejoin-gates.test.ts`.) A group grant (`POST /api/shares` with a group principal) takes the group's row lock (`FOR UPDATE`) in the same transaction as its upsert, so it never lands inside a concurrent membership write's kick window. A SCIM user DELETE forgets the record under its `scim_users` row lock, the lock `reactivate` holds, and re-deactivates if an `active: true` re-added the member in between (409 after 3 tries); `reactivate` on a record that is gone is 404 (`tests/scim-races-followup.test.ts`). A steward grants view/edit only, at most the cap (org-wide included),
  only to a member or a live group of the org, and changes or deletes ONLY a view/edit row they created
  (`created_by`; a row with no creator counts as admin-made). An owner/admin upsert sets `created_by` to
  the admin, so a grant an admin narrowed cannot be put back by the steward who first wrote it. Those last rules live in the write itself —
  the upsert's `ON CONFLICT … DO UPDATE … WHERE shares.permission IN ('view','edit') AND
  shares.created_by = <steward>` and a `DELETE … WHERE permission IN (…) AND created_by = …` — so a lock
  an admin commits while the steward's write waits is never overwritten; 0 rows → 403
  `steward_not_creator`. Every membership write and every group delete goes through `withAccessChange`,
  which takes `SELECT … FOR UPDATE` on the group row (`lockGroups`) and reads the members UNDER it, so a
  delete cannot miss a member a concurrent PATCH added; a PATCH folds its operations in order over that
  membership and writes the result once. Then, before reading anyone's prior state, it takes a
  per-(org, user) `pg_advisory_xact_lock` (`lockUsers`, sorted keys, always after the group locks): two
  moves of ONE person into two departments lock different groups, and without it both read the old
  department as prior and the second deleted the first's new membership without kicking its docs. The group locks cover every group the affected users are in NOW too (the department a move leaves), so a grant to that department waits for the move or lands before its snapshot; all group locks are taken in ONE sorted statement before any user lock, and if the users' groups (read under the user lock) reach one not locked, the transaction restarts with it added (at most 5 times; a 40P01 victim retries up to 3). A rewrite of a group's members (`replaceMembers`, SCIM PUT and PATCH) inserts only the users the write CHANGES, which are the ones it locked and compares; a member kept from its snapshot who has since moved to another department is not pulled back. It resolves the affected users on every doc their groups are
  granted, applies, commits, resolves again, and closes only THAT user's sockets (`hocuspocus.ts disconnectUserDoc`, AppDeps
  `disconnectUserDoc`) on docs whose rank dropped, then `onAclChanged` every collection of the org; a
  widening kicks nobody; past `EXACT_KICK_BUDGET` (2000 resolutions) it kicks every candidate instead.
  Everything after the COMMIT fails closed: if the comparison throws, every affected user is kicked off
  every candidate doc, the error is logged, and `acl-changed` still goes out (a retry would see no
  change and never kick); the request still reports the committed write.
  **SCIM 2.0** at `/scim/v2` (`Users`, `Groups`, `ServiceProviderConfig`; filters `userName`/`externalId`
  (Users) and `displayName`/`externalId` (Groups) `eq` only, anything else 400 `invalidFilter`) is
  authenticated by an org's `scim_…` bearer (`scim_tokens`, sha256 + prefix only, minted/listed/revoked by
  owner/admin at `/api/orgs/:orgId/scim-tokens`). The department marker is the extension
  `urn:noam:params:scim:schemas:extension:2.0:Group` `{ kind }`. A SCIM User's `id` is the Noam user id
  (`scim_users` holds userName/externalId per org). POST links an existing account by email ONLY when it
  is already a member of the token's org or belongs to no org (else 409 `uniqueness`), and SCIM renames
  `"user".name` only for a user in no OTHER org. `active` is DERIVED from the `member` row (an admin's manual
  removal reads as inactive, and `active: true` restores it). Both directions run on EVERY request that
  states `active` (POST, PUT, PATCH, DELETE), never only on a change, and are idempotent. `active: false`
  records the role and the person's OTHER orgs on `scim_users` (`deactivated_role`,
  `orgs_at_deactivation`, migration 031), runs `orgs.ts revokeMembership` if still a member (else just its
  database half: per-user shares, `activeOrganizationId`), deletes their `mcp_tokens` in that org, and
  deletes their `session` rows only when no org membership remains AND this org's SCIM client CREATED
  the account (`created_account`). A LINKED account keeps its sessions whatever its membership or
  `active` was at link time — linking makes it a member without the person's say, and the account is
  still theirs; it reaches nothing in this org once the member row is gone. The owner cannot be deactivated (400 `mutability`).
  `active: true` re-adds the member WITH THE REMEMBERED ROLE, but only if every org they are in now was
  in `orgs_at_deactivation` (none, for someone never deactivated here); anyone who joined another org
  since is 409 `uniqueness`.
  `PUT /orgs/:orgId/team-access` enforces over GROUP rows too (folder/file and vault-scoped), but only on
  request: without `clearGroupGrants: true` it is 409 `group_overrides_present` with `groupOverrides`
  and `counts { folders, files, vault }` and writes nothing (the desktop's confirm counts only
  `overrides`, so a group grant must never vanish behind it). With it they are cleared, counted in
  `cleared`, kicked on a narrowing. `GET` reports them as `groupOverrides` (kept out of `overrides`,
  which the desktop reads as the item's team mode); `/locks` lifts include the caller's own groups'
  `edit` rows.
  **No pool re-entry inside a transaction:** everything `withAccessChange`'s plan and prior-permission
  pass calls (`effectivePermission`, `unknownUsers`, `canAddMember`) takes the transaction's client — on
  the pool, more concurrent writes than `PG_POOL_MAX` each held one connection and waited for a second
  until all timed out (`tests/scim-pool-deadlock.test.ts`, pool max 3).
  Proofs: `tests/scim-department-move.test.ts`, `tests/scim-hardening.test.ts`, `tests/scim-hardening-2.test.ts`,
  `tests/scim-hardening-3.test.ts`, `tests/scim-postcommit-failclosed.test.ts` (mocked resolver).
- **Managed spaces, service identities, egress checks** (migration 033, S3c; `egress/policy.ts`,
  `permissions/service-scope.ts`, `mcp/service-tokens.ts`, `http/routes/egress.ts`; the web's Vault settings
Managed spaces, Service identities and Egress allowlist pages are its UI).
  A row in `managed_folders` marks a folder's subtree as content that must not leave company control
  (optional `owner_group_id` department and per-space `allowed_models`/`allowed_tools` that only NARROW
  the org list). It is an **egress** marker: `resolver.ts` and `vault-docs.ts` never read it, so who can
  read is unchanged. `egress/policy.ts` is the one place that decides and the only writer of
  `egress_audit` (append-only: triggers refuse UPDATE, DELETE and TRUNCATE; one row per refusal and
  per allowed egress of managed content; `tests/helpers/db.ts resetDb` disables the TRUNCATE trigger
  only inside its own transaction). `egressCheck(principal, docIds, destination)` handles
  `public_link`, `share`, `export`, `model` and `tool`; `managedMoveCheck` and `mcpWriteCheck` handle
  moves and taint. Rules: `public_link` refused for everyone, and
  `/p/:token` (page and `/a/*` assets) stops serving a note that is managed NOW, plus any attachment
  living in a managed folder or embedded by a managed note; `share` (a group/org grant whose reach
  includes managed docs, by `docsForResource`, OR any managed folder even an empty one, by
  `managedFoldersForResource`: the folder's chain and subtree, a file's chain, every managed folder of
  the org for the vault resource) only to the owning department unless owner/admin; `export` owner/admin only (the page/folder export routes below); `model:` /
  `tool:` must be on `egress_allowlist` (default-deny) and every applicable space list. Moves
  (`managedMoveCheck`, HTTP `PATCH /notes/:id` + `/folders/:id` and MCP `move_note`/`move_folder`): a
  non-admin cannot move a note out of a managed space, nor move a folder that is, contains or sits in
  one; MCP admin override only for a `user` token/OAuth acting as its person, never an agent or service.
  Refusals are 403 / tool errors `{ error: "egress_blocked", reason }`. **Service identities**
  (`service_identities`, `service_identity_folders`, `service_tokens`): an org-level agent principal
  bound to one agent participant; `svc_…` tokens (sha256 only, plaintext once, each declares a `model`
  and optional `tool`) authenticate at `POST /api/mcp` as `McpAuth.kind = "service"` with the synthetic
  `userId` `svc:<id>` (no user-keyed check ever says yes to it). Permission = max(its group's view/edit
  share rows, as a group member gets them incl. item-Private; its scope folders at `max_permission`,
  surviving item-Private like a per-user grant), then min `max_permission`, then org locks cap at view;
  re-read every call (`mcp-access.ts` routes service auth there; point and set forms pinned equal).
  Writes carry `{userId: null, participantId}`, creates have `created_by` NULL. MCP reads of managed
  docs by a service token whose model/tool is not approved are refused (`model_not_approved` /
  `tool_not_approved`), and so is every other MCP tool call: **an unapproved model's service token
  touches no managed doc or folder through any MCP tool**, writes included, because a write answers
  too (`edit_note` success vs "anchor not found", `anchor_block` ids and revisions, `bytes`, the
  `create_note`/`create_folder` adoption branch's id and title). One central check,
  `mcpServiceApprovalCheck`, runs inside `mcpWriteCheck` (so every content write, create and move
  destination) and on `delete_note`, `delete_folder` (before the emptiness check), the source of
  `move_note`/`move_folder` (a folder's chain and subtree) and both adoption branches; its refusal is
  `{ error, reason }` only, no ids, titles, revisions or byte counts, with one refused audit row;
  search/list/query drop those docs, `list_folders` drops managed folders and
  their subfolders, and `list_blocks` returns a managed embed target as `{kind:"embed", restricted:true}`
  (one refused audit row each). Create and move tools run that check first (`servicePlacementCheck` in
  `mcp/service.ts`: the named `folderId`/`parentId` and every existing folder along the requested path),
  so path resolution never echoes a managed path or says which managed subfolders exist; approval,
  read and `managed_taint` refusals are all bare `{ error, reason }` (ids go to the audit row only). **Run taint** (`egress_taint`): any MCP credential that reads, searches,
  queries or writes managed content taints its run key; managed METADATA a call returns (`list_notes`,
  `list_folders`, a resolved `list_blocks` embed, a `create_folder` adoption) taints `svc_` tokens
  only (`mcpRecordListed`/`mcpRecordReturnedFolders`), so a person's assistant can list then write.
  A taint survives deletion of its managed folder (`liveTaint` keeps rows whose folder is gone, and
  they allow no write anywhere), and `planFolderMove` refuses a `name` that is not one segment. Run keys (the token id; `service:<identity id>` for every
  `svc_` token of one identity; `user:<id>` for OAuth) stay tainted for `EGRESS_RUN_WINDOW_MINUTES` after the last
  touch (MCP `get_factory_request` returning a readable draft counts as a read of its sources, and
  `submit_factory_request` is a write into the factory's output folder); meanwhile every MCP write must land inside EVERY tainted space (`managed_taint`), and that
  includes every `move_note`/`move_folder`, a rename or retitle in place too (destination = the
  resulting location; a folder renamed in place is judged at itself). `GET /api/orgs/:orgId/activity` (owner/admin)
  returns three separate lists and counts: signed-in sessions (members with an unexpired `session`),
  live collaborators (doc sockets on THIS process via `hocuspocus.ts listLiveConnections`, AppDeps
  `liveConnections`), active agent runs (`mcp_audit` rows in `ACTIVITY_AGENT_WINDOW_MINUTES`, last tool
  and doc, kind service/agent_token/user_token/oauth). Admin routes under `/api/orgs/:orgId/`:
  `managed-folders[/:folderId]` (GET/PUT/DELETE), `egress-allowlist` (GET/PUT replaces), `egress-audit`,
  `service-identities[/:id]` (GET/POST/PATCH/DELETE = revoke identity + tokens + participant),
  `service-identities/:id/tokens[/:tokenId]` (GET/POST/DELETE), `service-identities/:id/grants` (GET: its
  agent's Access grants over `loadAgentGrants`, each named only inside this org, and a note, file or subfolder inside another person's My notes as `name: null, private: true` for everyone but that space's owner; `[]` once revoked). Proofs:
  `tests/managed-spaces-egress.test.ts`, `tests/service-identities.test.ts`, `tests/service-identity-grants.test.ts`,
  `tests/managed-spaces-egress-gaps.test.ts`.
- `registry/participants.ts` + `http/routes/participants.ts` — the **participant registry** (migration 027,
  spec `docs/specs/07-participants-and-presence.md`): one row per human or agent per organization,
  `kind IN ('human','agent')`. Human rows are created by a Postgres **trigger on `member` inserts** (all
  three join paths, same transaction), deactivated by a trigger on member delete, renamed by a trigger on
  `"user".name`. Color is `participant_color(user_id)`: FNV-1a in plpgsql, byte-identical to the desktop's
  `hashString`, over a fixed 8-color palette. Agent rows act through an agent token (ADR 0003) or a
  service identity, and are first-class principals since migration 041 (see **Agents as participants**
  below). Routes: `GET/POST /api/orgs/:orgId/participants`, `PATCH .../:id` (rename agents
  only, deactivation one-way). The vault channel **stamps** `participantId`, `name` and `color` from the
  registry onto every presence frame (client strings are ignored), publishes NOTHING for a user with no
  live row (a deactivated human), re-resolves the row on `acl-changed` (a vanished row ⇒ one `gone`
  frame; only a HUMAN deactivation broadcasts it), and marks the disconnect frame `gone: true`.
- **Agents as participants** (migration 041, S8; server only, no UI). An agent participant row is a
  share principal: `shares.principal_type = 'agent'`, `principal_id` = `participants.id`, grant only
  (`view`/`edit`; a CHECK and `POST /api/shares` refuse `locked`/`denied`, 400 `agent_grant_only`).
  Only an owner/admin may write OR delete one (a note's creator or a steward gets 403
  `owner_or_admin_required` on `POST /api/shares` and `DELETE /api/shares/:id`),
  naming a LIVE agent of the same org (else 404 `participant_not_found`); a grant reaching managed
  content is an audited `share:agent:<id>` egress like any team grant. `permissions/agent-grants.ts`
  (`loadAgentGrants`, which also requires the agent live and in the share's org; `grantCovering`) is the
  one reader. It reaches every credential bound to the participant: an **agent token**'s scope is its own
  `mcp_token_scopes` rows ∪ its participant's grants (`token-scope.ts loadEffectiveScopes`, used by both
  point and set forms), still capped by the minter's `effectivePermission`; a **service identity**'s
  `decide` adds them as a per-principal grant (survives item-Private, then `max_permission`, then org
  locks, never inside a personal space). `resolver.ts` / `vault-docs.ts` are untouched: they name
  `user`/`org`/`group` explicitly, so no human answer can move. `GET /api/resolve-access` adds
  `agents: [{ participantId, displayName, color, harness, grant, permission, capped }]`: `grant` is the
  widest grant covering the resource, `permission` what its live credentials can actually do there,
  resolved by the enforcing code (`servicePermission`/`serviceFolderPermission` for a service identity,
  so personal spaces, `max_permission`, locks; for agent tokens the widest `min(minter's
  resolveAccessForUser, grant)`), `none` with no live credential. **Deactivation** of an agent (registry PATCH, service-identity
  revoke, anything) fires the `participants_agent_deactivated_trg` trigger in the same statement: its
  `mcp_tokens` are deleted, its service identity + service tokens revoked and its agent shares deleted.
  `factories.run_as_participant_id` is deliberately KEPT pointing at the dead agent, so every request of
  that factory (queued or new) fails its source read closed until the owner re-points or clears it —
  clearing it would widen the factory to the owner's whole reach. The PATCH and `DELETE …/service-identities/:id` then call
  `disconnectParticipant` + `onParticipantGone`. **Attribution**: `notes.created_participant` (MCP
  `create_note` stamps `auth.participantId`; factory publication stamps the draft's run-as agent);
  What's new `actor` stays the accountable HUMAN exactly as before (an agent token's minter; none for a
  service identity, which has no user; a `factory_output`'s reviewer) and only gains `kind: "human"`,
  `participantId`, `color` for that human's own row; the agent is ONLY in the new
  `agent: { participantId, name, color } | null` (the creating/editing agent, or a factory's run-as
  agent); the web's Recent changes page names that agent only on an Automation's output row. **Presence** (behind `AGENT_PRESENCE_ENABLED`,
  default OFF, and it stays off until the agent presence UI is picked: with it on, the desktop's
  People panel would list agents and count them in "Online now" / "In this note"; off, no agent
  frame is sent at all, while the revoke/deactivate `gone` frame still is and is harmless):
  `sync/agent-presence.ts`, hung off
  `noteEdited` in `index.ts` (both write paths), publishes a registry-stamped frame (`userId
  agent:<id>`, no `connId`, so `publishParticipantGone` retracts it) for a LIVE agent actor on a
  collection of its own org, throttled to one per (vault, agent, doc) per 10 s; its throttle and
  participant maps drop expired entries on write and are capped at `maxEntries` (10 000). **Factories** may run as
  an agent: `factories.run_as_participant_id` (create body `runAsParticipantId`, or `POST
  /api/factories/:id/run-as { participantId | null }`, factory owner only, 400 `invalid_run_as`);
  sources are then `min(owner, agent grant)`, the draft freezes it (`factory_drafts.run_as_participant_id`)
  and publication writes as `{ userId: reviewer, participantId: agent }`. A dead run-as agent fails
  closed at EVERY step (`sources.ts runAsIsLive`, the one test: live, `kind = 'agent'`, the vault's org):
  the source read; the draft commit, re-checked in the fenced draft transaction holding the participant
  row `FOR SHARE` (a deactivation during generation takes `recordFailure`, so no draft and no
  `draft_ready`); approve (409 `run_as_inactive`, no review, note or receipt); and `finishPublication`
  (409 `run_as_inactive`, body unwritten, receipt left `pending`, which the sweep then skips). The owner stays a human user (the create/review gates are user-keyed).
  Proofs: `tests/agent-participants.test.ts`.
- `tokens/sync-token.ts` — HS256 per-doc JWT (`jose`), TTL `SYNC_TOKEN_TTL_SECONDS` (default 600).
- `mcp/` — JSON-RPC 2.0 over Streamable HTTP at `POST /api/mcp` (no SSE; GET/DELETE → 405). Tools:
  `list_vaults/list_folders/create_folder/move_folder/delete_folder/list_notes/read_note/read_approved_note/list_blocks/search_notes/query_knowledge/create_note/update_note/append_note/edit_note/edit_block/anchor_block/move_note/duplicate_note/set_page_icon/set_page_property/list_relationships/add_relationship/remove_relationship/create_database/update_database/delete_note/list_factories/submit_factory_request/get_factory_request/list_comments/add_comment/reply_comment/resolve_comment/list_knowledge_base/submit_for_review/get_knowledge_base_settings/update_knowledge_base_settings/list_teams/set_team_placement/list_space_admins/add_space_admin/remove_space_admin/list_filters/save_filter/delete_filter/list_types/save_type/delete_type/read_home/feature_page/unfeature_page/post_news/edit_news/remove_news/list_inbox/file_page/list_my_connections/get_page_activity/get_usage_report/rate_page/get_system_health/list_system_problems/list_admin_audit/get_index_health/get_ai_settings/set_ai_policy/get_rename_review/set_rename_review` (69; pinned by `tests/mcp-tool-inventory.test.ts`).
  `read_note` returns a `revision` (sha256 of the body); `update_note`/`append_note`/`edit_note` take an
  optional `expectedRevision` and refuse a stale write (the check runs under the doc writer's per-doc
  lock, so check + apply are atomic). `edit_note` applies exact-anchor replace/insert/delete ops (an
  anchor must match exactly once unless `all`), `update_note` sends only the changed span, and
  `append_note` accepts an `idempotencyKey` so a retried call cannot append twice.
  The eleven content-write tools take an optional `editVerified: true` and refuse a verified, locked page
  without it (`verified_locked`; see **Verified lock**), and so does a `move_note` that RENAMES a page whose
  space reviews renames (see **Rename review**).
  `duplicate_note` (and its HTTP twin `POST /api/notes/:docId/duplicate`, `http/routes/note-duplicate.ts`, the
  web row menu's Duplicate) makes a NEW note beside the original with its live text, named by
  `registry/copy-name.ts copyPath` ("<name> copy", then "copy 2"…; a copy of a copy counts on): the caller must
  read the original (HTTP 404 otherwise) and be able to create in its folder (403 `no_write_access`, a frozen
  root 403 `root_frozen`), text that never reached the server is 409 `content_not_on_server` (a tool error on
  MCP), and the copy carries no approval, comments or grants. A copy is never easier to read than the page:
  the folder's rules reach it as they reach the original, and the note's OWN `denied` share rows (item-Private,
  a per-user block) are copied in the INSERT's transaction with an `edit` row for the copier
  (`registry/copy-privacy.ts`); `locked` and view/edit rows are not. The MCP tool is `readNote` then
  `createNote({ insertOnly })`, so it inherits every gate of both (scope, egress, run taint), never adopts or
  seeds a note already at the name, and refuses a source with its own `denied` rows (an agent's create cannot
  write them). The note PATCH now names its refusals: 400 `path_taken`, 403 `cannot_modify_note`, 403
  `cannot_move_there`. Proofs: `tests/note-duplicate.test.ts`.
  **Blocks** (`@noam/contracts/blocks`, the one pure parser, round-trips byte for byte): a block is a
  top-level Markdown block keyed by its Obsidian `^id` (inline on a paragraph/heading/image/embed, on
  its own line after a list/table/fence/etc., since a list's last-line `^id` names an ITEM like the
  board's `^t-…`); a heading's id names its section. `list_blocks` (read_note's gate, audit and read
  budget) reports embeds with a blob id only if `canReadAttachment` allows it and a note embed's
  `docId` only if the caller can read it, else `{kind:"embed", restricted:true}` (missing looks the
  same). An agent token scoped to folders/notes (not vault-wide, `mcpScopeIsVaultWide`) NEVER gets
  blob metadata: every file reference comes back as `{kind:"blob", ref, resolved:false}`, because the
  only evidence a blob is "in scope" would be a reference in a note it can edit, which it can write
  itself (the doc writer re-indexes on write). Users and vault-wide agents keep the W5a gate. Targets
  match literally (LIKE-escaped), at most `LIST_BLOCKS_EMBED_CAP` (200) embeds resolve per call, and
  the embed scan is O(length) for any input. A bare `^id` line directly under a list, quote or table
  (blank or end after it) is that block's id; an item's trailing `^id` stays the item's. HTML blocks
  of CommonMark types 1–7 are modelled, including `<?…?>`, `<!X…>` and `<![CDATA[…]]>`. Every block
  edit is re-parsed before it is written and refused unless every other block is unchanged and the
  new markdown stays its own blocks (no lazy continuation; no unclosed fence, `$$`, `%%`, comment or
  HTML block swallowing the rest). `edit_block` (edit_note's gate) is one minimal op over that block's span under the doc lock;
  `anchor_block` writes an id only when an agent targets a block — notes are never mass-rewritten.
  Structural tools (create/move/delete of folders and notes) broadcast `registry-changed` with a
  `null` origin, and content writes fan out through `createDocWriter`, so an AI edit lands live on
  every open app exactly like a teammate's. `delete_folder` refuses a non-empty folder unless
  `recursive: true`. The HTTP `DELETE /api/folders/:id` stays recursive, but with `?ifEmpty=1` (any value but `0`) it deletes only a folder that takes nothing with it (`tree-ops.ts deleteFolderIfEmpty`: no live note under its id or path or AT its path, no subfolder, no file; else 409 `folder_not_empty` and nothing is deleted), which is what the web's Delete section sends. The check and the delete are one transaction holding the folder's row `FOR UPDATE`, which a note, file or subfolder being put in it waits on through its foreign key, so a page that lands at that moment is never deleted with it. Move/delete semantics live in `src/registry/tree-ops.ts`, shared with the HTTP
  registry routes so the two surfaces cannot drift.
  Token = `mcp_…` minted from desktop Vault Settings → MCP; scoped to one (user, vault), gated by
  the **same** per-file ACL. Only a sha256 hash is stored. A `svc_…` service-identity token reaches
  the same tools (see managed spaces above).
- `approvals/store.ts` + `http/routes/approvals.ts` — **note approvals** (migration 029). `note_approvals`
  is append-only and is the only source of "approved": a note's current approval is its newest row, which
  holds the approved markdown and its `revision` (sha256, same as `read_note`'s). It is its own table so
  version pruning (50 per note) and Yjs compaction never touch it. `POST /api/notes/:id/approvals
  { expectedRevision }` (session; org owner/admin whose `effectivePermission` is not `none`, a plain
  member gets 403) stores the LIVE text only if it still hashes to `expectedRevision`, else 409
  `revision_conflict` + `currentRevision` and no row; the live text is read with `peekContent`, so a
  note whose content never reached the server is 409 `content_not_on_server`, never an approval of "".
  `GET /api/notes/:id/approval` (session; any reader, 403 on `none`) returns `{ status, approvedRevision,
  approvedAt, approvedBy, liveRevision, canApprove }` and the approved `content` only with `?content=1`. MCP `read_approved_note` (same gate, audit and read
  budget as `read_note`) returns that text, or `status: "none"` with no content, never the live text; it
  reads `note_approvals` and the doc writer, never `note_index`, and adds `approvedTitle` / `approvedRelPath`, the
  name that goes with the approved text (`publishedFace`; the same as `title`/`relPath` for a published-only
  reader); `read_note` adds them too when the text it serves is approved text under another name (an
  `approved_text_flag` snapshot, or a page renamed since approval whose body still matches it). `read_note` adds
  `approval: { status: approved | draft | none, approvedRevision }` for the live text it returns, from
  the revision-only `currentApprovalRevision`. Desktop: the **Approval card** at the top of the
  Properties dock panel (`components/properties/ApprovalCard.tsx`; chip/meta/button decisions in the pure
  `lib/approval/approvalCard.ts`), shown only for a synced note of a signed-in user. "Approve this
  revision" sends the sha256 of the text in the editor as `expectedRevision`; "View approved" reuses the
  version-preview overlay (`versionPreview` with a `label`).
- `export/` + `http/routes/export.ts` — **page and folder export** (server only; the web Export window
  is its client). `GET /api/notes/:docId/export?format=md|docx|pdf&images=1&stamp=1&tz=`,
  `GET /api/vaults/:vaultId/export?format=…&folderId=` (no folderId = the whole vault) and
  `GET …/export/summary?folderId=` (`{ name, folderId, pages, maxPages }`; a folder outside the caller's
  `listVisibleFolders` is 404 like an unknown one, name included). Who may export is who may read:
  `effectivePermission` for a page, `listReadableDocsInVault` for a folder (personal spaces, item-Private and
  deleted notes never enter an archive), then `egressCheck` destination `export` (managed content: owner/admin
  only, audited); a folder that reaches a managed page a member may not export is refused WHOLE, never thinned.
  Images go in only when `canReadAttachment` allows that path (the blob route's gate); `model.ts` parses with
  `marked`'s lexer only (no HTML is ever produced), resolves image paths from the page's own folder exactly as
  the editor does (`resolveImagePath` mirrors `assetResolver.ts resolveVaultReference`: `/x` from the root), drops frontmatter and `%%comments%%` for Word/PDF, and keeps
  http(s)/mailto links only. Markdown is the page's own text plus the stamp quote under the frontmatter, images
  relinked to the copies a .zip carries (a single page with readable images comes back as a .zip); Word is
  `docx` (real Heading styles, native lists, tables, embedded PNG/JPEG/GIF); PDF is `pdfkit` on built-in
  Helvetica, so text is folded to Windows-1252 (`toWinAnsi`; known gap: non-Latin scripts need Word or
  Markdown). Every file carries the **stamp** (`stamp.ts`: Approved when the live text is the approved text,
  Needs review when the sweep says overdue/stale/unapproved, Reviewed when a "Still accurate" is newer than any
  approval AND confirmed this exact text (`note_reviews.revision`), Draft when edited since an approval, else Not verified; names are folded to one line, plus "Exported from Noam on <date> by <name>") at the top and in every
  Word/PDF footer with page numbers. Folder zips keep full vault paths (`zip.ts`, a dependency-free writer);
  pages claim their entry names FIRST and attachments get the next free name (`ArchiveNames`), so a blob whose
  uploader-chosen path is `HR/Leave.md` lands as `HR/Leave (2).md`, never over the page, and Markdown links
  (inline and reference-style) follow the entry name actually written. **All parsing, rendering and zipping runs in a
  worker thread** (`renderHost.ts` + `render-worker.ts`, one per export, 768 MB heap) under ONE deadline,
  `EXPORT_RENDER_TIMEOUT_MS` (60 s), because `marked` and pdfkit are super-linear on some inputs (60 KB of
  unmatched `*` took ~40 s): past it, or if the worker dies, the worker is terminated and the route answers 422
  `export_too_complex` / `export_failed`, so the event loop never waits on it. At most `EXPORT_MAX_CONCURRENT` (2) render workers
  run per process (`withRenderSlot`; more exports queue, and the deadline starts when the worker does). PDF
  draws no image over `PDF_MAX_IMAGE_PIXELS` (4096²; pdfkit inflates PNGs, and inflated bytes live OUTSIDE
  the worker heap limit), the cap reads a PNG's size with pdfkit's OWN png-js parser (`pdfImageSize`), so the
  check and the decoder never see different headers, and `sniffImage` also refuses a PNG whose first chunk is
  not a 13-byte IHDR, that has two, or whose chunk walk overruns; a corrupt image becomes its placeholder.
  Archive names also keep a file from taking a folder's name (`HR` beside `HR/Leave.md`), renaming the
  clashing FOLDER segment when a parent is the file. Known gaps: an image destination with parentheses or a single-quoted title is not relinked; the render slot is held for the whole job,
  database reads included, and the queue has no limit.
  Caps: 500 pages, 200 MB of images per export, 200 images per page, 2000 attachment lookups per export (the
  blob row is looked up before the permission check). Content that never reached the server is
  409 `content_not_on_server` for a page and skipped in a folder. Proofs: `tests/export.test.ts`,
  `tests/export-units.test.ts`.
- `factory/` + `http/routes/factories.ts` — **factories** (migration 034): a repeatable server-side job
  (e.g. a weekly project update) a team submits, inspects, maintains and improves, with no client
  connected. Tables: `factories` (org, vault, name, `owner_user_id`, status `active|paused`,
  `output_folder_id`), `factory_recipes` (versioned; an UPDATE trigger makes a published version
  immutable; `source_selector` = a `query_knowledge` query without `vaultId` and/or explicit `docIds`,
  validated at publish by `selector.ts` through `parseKnowledgeArgs`; `output_template`; `generator`),
  `factory_recipe_pins` (the NEWEST row is the pin; rollback = a new row naming an older version, kind
  `rollback`; v1 auto-pins, later versions only with `pin: true` or `POST …/pin`), `factory_requests`
  (the queue: `submitted_via ui|mcp|api|trigger`, `inputs`, status `queued|running|draft_ready|approved|rejected|
  failed|cancelled`, unique `(factory_id, submitted_by, idempotency_key)` so a key is per submitter,
  the lease, and `attempt_count` as the fencing token), `factory_attempts` (one per try: worker id, lease, recipe version, step
  `claimed → sources_read → draft_written`), `factory_sources` (per attempt: doc id, path, title,
  `revision` = sha256 like `read_note`, approval status + approved revision AT READ TIME, and whether the
  approved or live text was used), `factory_drafts` (UNIQUE per request), `factory_reviews` (UNIQUE per
  request, with the `draft_revision` seen), `factory_receipts` (UNIQUE per request; note id, revision,
  recipe version, frozen sources; `pending → published`), `factory_eval_cases` (a rejected draft +
  reason + expected properties `mustInclude/mustNotInclude/differsFromRejected/minSources/maxChars`),
  `factory_eval_runs`/`factory_eval_results`. **Worker** (`worker.ts`, `FACTORY_WORKER`): claims the
  oldest claimable request (queued, or running with an EXPIRED lease, in an ACTIVE factory, attempts
  left) with `FOR UPDATE SKIP LOCKED`, binds the pin at the FIRST claim, heartbeats the lease; every
  write re-checks `status='running' AND attempt_count AND lease_owner` under the row lock, so a worker
  that lost its lease writes nothing. A paused factory's requests stay queued; a running attempt stops
  at the draft write (attempt `paused`, request re-queued, budget refunded). **Sources are read AS THE
  FACTORY OWNER** (`sources.ts`: the knowledge query's actor is the owner, then
  `effectivePermission(owner, docId)` per doc, explicit ids included; unreadable → skipped and
  counted; the output folder is excluded from query results, and `maxSources` counts ELIGIBLE sources,
  so the query keeps paging past prior outputs until the cap is filled or it runs out; an explicit id
  outside the factory's vault is skipped). The generation step is a
  `FactoryGenerator` (`generator.ts`; `id`, `model: string | null`, `generate`); the only one shipped is
  the deterministic `builtin:assemble` (template placeholders `factory/date/week/instructions/
  source_count/sources/links/inputs.<key>`, approved-text excerpts, wikilinks); a generator naming a
  model is refused by `assertEgressAllowed` (TODO S3c); an unknown generator id is 400
  `unknown_generator` at publish. **Review** (`review.ts`) is HTTP only:
  `expectedRevision` must equal the draft's (409 `revision_conflict` + `currentRevision`); approve writes
  review + `notes` row (created through `canCreateIn` AS THE REVIEWER, who is `created_by`) + pending
  receipt in one transaction, then the body through the doc writer; a second approve is 409
  `already_reviewed`; a crash before the body lands is finished by the worker's publication sweep.
  Both paths run `finishPublication`, which holds `pg_advisory_xact_lock` on the note id plus a row lock
  on the receipt through the body read, the body write and `pending → published`, so two INSTANCES
  cannot both write the body (the doc writer's own lock is per process); inside it the body is written
  only into a still-empty note, and the sweep skips receipts younger than
  `PUBLICATION_SWEEP_GRACE_SECONDS` (30). With `FACTORY_WORKER=off` on every instance nothing sweeps,
  so a pending receipt stays pending. **Borrowed access is closed off**: a factory is owned by the
  admin/owner who CREATES it (`ownerUserId` naming anyone else is 400 `invalid_owner`), and only the
  factory owner may publish a recipe, pin or roll back (403 `not_factory_owner`), since those decide
  what it reads as them. A draft's content (trace over HTTP and MCP `get_factory_request`) and an eval
  run's output are returned only to a viewer who can read EVERY source behind them, else `content:
  null` with `restricted: true`; approving AND rejecting need the same (403 `sources_restricted`).
  Eval expectations are a substring oracle over the owner's reads, so saving a case and running cases
  need it too (403 `sources_restricted`, the run checks once before generating), listing cases
  returns a case the caller cannot read every source of as `{ id, restricted: true }` only (an eval run
  checks those original sources too, not only the ones it reads), a review's `reason` follows the draft's
  gate in the trace, and a case whose
  sources the caller cannot read mid-run returns only `{ caseId, restricted: true }` with the run's
  totals `null`. Every-source checks FAIL CLOSED: `factory_attempts.source_count` is written in the
  same transaction as the attempt's `factory_sources` rows, and `store.ts attemptSources` /
  `sourceIdsIfComplete` treat a draft whose visible rows do not match it (or a NULL count) as
  restricted; the trace reads attempts, sources, draft, review and receipt in one REPEATABLE READ
  snapshot. Publication's empty-note check and insert are one `editContent` plan under the doc
  writer's per-doc lock, and `factory_receipts.body_written` is false when a human edit landed first.
  It passes `durable: true`, so when the note is open live on this instance the doc writer itself
  appends what the live doc holds that `doc_updates` lacks before returning (Hocuspocus's `onChange`
  persist is never awaited), and a receipt only turns `published` once the body is stored.
  The recipe immutability trigger lets through only the FK's `published_by -> NULL` (account delete).
  `GET …/:id/requests` shows every request's `inputs` to anyone who can view the factory, so
  submitters see each other's inputs (user text, not source text).
  Who: CREATE + pause/resume = org owner/admin; RECIPES/PIN = the factory owner; REVIEW (review, eval
  cases, eval runs) = factory owner + org owner/admin; SUBMIT/VIEW = any member who can read the output
  folder (plus, for an agent token, scope on it). Anyone who may not view a factory gets 404 on every
  `:id` route, including review and eval routes. Routes:
  `POST/GET /api/factories`, `GET /api/factories/:id`, `POST …/:id/recipes`, `…/:id/pin`,
  `…/:id/pause|resume`, `POST/GET …/:id/requests`, `GET …/:id/requests/:rid` (trace; sources the
  viewer cannot read keep id/revision/status only, `restricted`), `POST …/requests/:rid/reviews|cancel|
  retry|eval-case`, `GET …/:id/eval-cases`, `POST …/:id/recipes/:version/eval-runs` (dry run, no
  publish). MCP: `list_factories`, `submit_factory_request` (idempotencyKey), `get_factory_request`
  (budgeted like `read_note`).
  **Triggers** (`factory/triggers.ts` + `cron.ts`, migration 036, server only): `factory_triggers`
  (`kind schedule|note_stale|note_created`, `enabled`, `created_by`, `config` JSONB, `last_fired_at`,
  `next_fire_at` for schedules, a `(watermark_at, watermark_id)` for note_created, `last_error`).
  Configs: schedule `{ cron, timezone, inputs }` (a dependency-free 5-field cron: `*`, `n`, `a-b`,
  `/step`, lists; dom/dow OR'd when both restricted; IANA timezone; a DST-skipped wall time fires
  shifted by the gap, a repeated one fires once at the first occurrence); note_stale `{ folderId?,
  states ⊆ stale|overdue|unapproved, inputs }`; note_created `{ folderId?, inputs }` (subtree scope;
  note events add `inputs.docId/title` (+ `reasons` for stale), which fixed inputs may not use). A
  fire is an ordinary `submitRequest` with `submitted_via = 'trigger'`, `submitted_by` = the creator
  and `factory_requests.trigger_id` (FK, SET NULL on delete; `requestView.triggerId`, so the HTTP and
  MCP traces show it). A note trigger also records the note in `factory_requests.trigger_doc_id`, a
  READ GATE: `requestView` withholds the event-derived inputs (`docId/title/reasons`) and the
  idempotency key (`inputsRedacted: true`) unless the caller checked the viewer can read that note
  (fails closed by default; HTTP list/get/cancel/retry and MCP `get_factory_request` all check), the
  every-source gates on its draft include it (`store.ts attemptSources` / `withTriggerDoc`, so draft
  content, approve/reject and eval cases need it too), and `review.ts fileStem` never names the
  published note after its inputs (neutral `<factory> <date> (<id>)`). Exactly-once rides on the
  `(factory_id, submitted_by, idempotency_key)` index with keys `trigger:<id>:<scheduled instant>`
  and `trigger:<id>:<sha256(docId)[0:32]>:<since | created_at>` (doc ids are client-supplied and
  unbounded; one fire per stale episode, a review moves `since`); a submit refused for one note sets
  `last_error` (`submit_failed:<code>`) and the loop moves on. The tick (`runTriggerTick`,
  `FACTORY_TRIGGER_POLL_SECONDS`, 0 = off) takes a session `pg_try_advisory_lock`; a due schedule fires
  ONCE however many windows it missed, then `next_fire_at` moves past now (compare-and-set on the old
  window); note_stale also fires from the INTERVAL sweep (`runSweepTick` → `sweepOrg({ fireTriggers:
  true })`) after each org's COMMIT, never inline on an HTTP path (approvals, reviews, governance
  PUT/sweep leave it to the ticks); note_created looks at notes older than `NOTE_CREATED_SETTLE_MS`
  (10 s) past the watermark, which is compared in SQL against the stored microsecond value, oldest
  first, 50 per tick. Both note kinds skip the factory's own output folder subtree. Never escalates: a paused factory or disabled trigger fires
  and records nothing (the window/watermark waits); a creator who cannot SUBMIT any more (`canSubmit`)
  or is deleted gets `last_error` (`creator_cannot_submit`/`creator_missing`) and no request; a note
  event only fires for a note in the creator's `listReadableDocsInVault` set (an unreadable
  note_created note is passed over for good). Flood guards: `TRIGGER_MAX_PER_TICK` (20) requests per
  trigger per tick and nothing while the factory has `FACTORY_QUEUE_CAP` (100) queued (`queue_full`).
  At most `MAX_TRIGGERS_PER_FACTORY` (20) triggers per factory (409 `trigger_limit`, counted under the
  factory row lock); fixed inputs leave room for the keys a note event adds (29 for note_stale, 30 for
  note_created). Enabling a trigger restarts it from now. Routes (factory owner or org owner/admin
  manage; the caller becomes the creator and must be able to submit; anyone who can view the factory
  lists): `GET/POST /api/factories/:id/triggers`, `PATCH/DELETE …/triggers/:tid` (a PATCH that changes
  `config` RE-BINDS `created_by` to the caller after the same `canSubmit` check, so nobody points
  another person's trigger at what only that person reads; toggling `enabled` keeps the creator),
  `POST …/:tid/fire` (manual test fire, schedule only, submitted BY THE CALLER who must be able to
  submit, leaves the window alone). A creator demoted from admin keeps their triggers firing while
  `canSubmit` holds (by design). Cron: a field starting with `*` (`*/1`) is unrestricted for the
  dom/dow OR rule, and across a DST gap the earliest real instant wins. No new MCP tools. Proofs:
  `tests/factory-triggers.test.ts`, `tests/factory-cron.test.ts`.
- `features/` + `http/routes/features.ts` — **feature presets, sidebar prefs, personal spaces** (migration
  037; server only, no UI yet). **Features are VISIBILITY ONLY, never authorization**: they decide which
  menus and sidebar sections a person's app shows, nothing else. No permission check may read them —
  nothing under `src/permissions/` imports `src/features/` or its tables (`tests/features.test.ts`
  asserts it), and no route is gated on one (`POST /api/notes/:docId/public-link` deliberately is not:
  Standard, the default, leaves `public_links` off, so gating it would have taken link minting from
  every existing member). `catalog.ts` is the versioned catalog (9 features, `FEATURE_CATALOG_VERSION`;
  a preset saved before an entry's `since` gets it from the built-in's default list or `newDefault`)
  and the built-ins Simple (3) / Standard (6) / Power (all), materialised per org on first use, editable,
  renamable and resettable (`resetPresets`), never deletable. Resolution per feature (`store.ts
  resolveFeatures`): an admin audience `nobody` (off for everyone) > the person's OWN choice
  (`feature_user_choices`; an opt-out always applies, an opt-in only while the feature's
  `userCanOptIn` policy allows it, `feature_opt_in_policy` else the catalog default: on for
  `markdown_source_view` and `graph_view`; reasons `user_opt_in` / `user_opt_out`; so an allowed opt-in
  beats an admin per-user OFF and an `admins_only`/`groups` audience, but never `nobody`) > admin per-user
  override > per-feature audience (`everyone|groups|admins_only`; owner/admin are inside every
  audience) > presets (owner/admin get Power; others the UNION of their groups' presets, else the org
  default, Standard unless changed). Routes: `GET /api/orgs/:orgId/features/me` (member), `GET|PUT
  …/features/me/opt-ins` (the caller only; `{choices: [{feature, enabled: true|false|null}]}`, an
  opt-in not allowed is 400 `opt_in_not_allowed` and writes nothing; a stored opt-in the admin later
  closes is ignored and reported `inactive`), owner/admin `GET|PUT /api/orgs/:orgId/features` (each section
  present replaces that section; `presets` is the full list; group ids must be live groups of the org,
  overrides need current members; `optInPolicy` sets `userCanOptIn` per feature) and `GET …/features/preview?userId=` (`missing` + reasons).
  `GET|PUT /api/orgs/:orgId/sidebar-prefs` is the caller's own `{order, hidden, pinned}` (known section
  ids, `inbox` unhideable, ≤200 pins of `note|folder|type|team|factory|view`), JSONB per (org, user).
  `POST /api/vaults/:vaultId/personal-space` (idempotent, per-(vault,user) advisory lock) makes the
  member's **My notes** folder at the root (`My notes - <name>`, suffixed rather than adopting a taken
  path; root create rules and the frozen-root latch apply) as an ITEM-PRIVATE folder: an org `denied` row
  plus a per-user `edit` row for its owner, so the resolver gives everyone else — admins and the vault
  owner included — `none` under any posture or team/group grant (`registry/personal-space.ts`).
  Calling it again re-asserts both rows without overwriting either (a rejoined member gets their notes
  back; a team share or per-member deny stays); when the org deny itself was missing and is put back, it
  disconnects every doc under the space and fires `onAclChanged`, like a narrowing share. A factory
  trigger scoped to someone ELSE's space (or a folder in one) is refused at create/PATCH (400
  `personal_space_folder`, judged for the caller). Creation takes a per-VAULT advisory lock, so two people
  of the same name get distinct paths. `PUT /orgs/:orgId/team-access` never clears the org DENY row
  (`shares.ts itemOverrides` skips only that row); an org grant on a personal folder (an admin shared it
  with the team) is cleared like any item row and the deny is put back, with a kick. Service identities
  never reach inside one: `service-scope.ts decide` returns `none` for any chain containing a
  `personal_spaces` folder (so scoping an ancestor, a later move, or a managed-space designation does
  not help), and `service-tokens.ts validateScope` refuses the folder or a descendant (400
  `personal_space_folder`). `GET /vaults/:id/access-tree` shows another person's space as its folder row
  only, no notes or subfolders. **Nobody but its owner reaches into one**
  (`permissions/personal-spaces.ts`). (1) `shares.ts canManage` and the public-link gate
  (`public-links.ts gate`, mint/inspect/revoke) refuse owners, admins, stewards and a note's creator
  alike (403 `code: "personal_space"`) on a folder or note whose chain holds ANOTHER person's space, so
  `POST`/`DELETE /api/shares`, `GET /shares`, `GET /resolve-access` (and so the Share popover's
  `canChange`/`canRemove`) and publishing are closed to them; the owner keeps exactly what they had
  (their own notes as creator, and as an admin the folder too). (2) A per-user grant ABOVE the space,
  on the vault resource or on a folder that holds it, does not lift its deny for anyone but its owner:
  under item-Private `resolver.ts` passes `foreignSpaceAbove` to `sharePermission` (both
  `effectivePermission` and `resolveAccessForUser`), and `vault-docs.ts`'s per-user rescue set stops
  its folder walk at someone else's space (it never counted the vault resource), so the readable set,
  the folder tree, sync, MCP and export agree. A grant on the space or inside it still lifts it, and
  only the owner can write one. The managed-folders `PUT` refuses a space or any folder inside one for
  everyone (400 `personal_space_folder`). If the space's owner has left the org, the space keeps both
  rules and no admin can manage shares in it, by design. Known gaps: `listVisibleFolders` hides an
  org-denied folder from its owner's tree until a note in it is listed; a managed-folders row put on a
  space before the refusal still lists its path to admins; and for an ORDINARY item set Private (not
  a personal space) a per-user vault-scoped grant still survives in the resolver while the readable
  set drops it.
- `groups/tree.ts` + `http/routes/team-spaces.ts` — **the team tree** (migration 048). Each person's manager
  arrives over SCIM (enterprise `manager`: `{value}`, a bare string, the `…:manager.value` path or remove; kept
  raw in `scim_users.manager_ref`, resolved at read time by Noam id, externalId or userName in the org). A team's
  LEAD is the one member whose manager is outside the team (several: the most direct reports inside, else none;
  a one-person team is its member); its PARENT is the team its lead's manager leads (department first, then
  biggest, then name), else that manager's department. `groups.parent_override` / `lead_override` = an admin's
  fix for that one team, NULL included; a directory cycle is cut at a directory link. VISIBILITY ONLY: nothing
  under `src/permissions/` reads it. `GET /api/orgs/:orgId/team-spaces` (member) lists the caller's own teams
  (member or lead), every team above them and, under a team they lead, everything below, each with its subtree's
  folders the caller can see (own ones first, `own: true`), `memberCount` and `teamCount`;
  `GET /api/vaults/:vaultId/team-spaces/:groupId/home` (404 `unknown_space` outside that list) is the linked
  home over the readable set (faces only for a team the caller is in, leads, or leads above; its Knowledge base section is the pages of the `knowledge_bases` of the team and its subtree, a published-only reader getting only approved pages, by their approved name and time, and an approval counting in What changed this week only there); `/types` and
  `/notes-list` take `subteams=1` with `teamGroupId`. `GET/PUT /api/orgs/:orgId/groups/:groupId/placement`
  (owner/admin; `{ parent?: "directory" | { groupId | null }, lead?: "directory" | { userId | null } }`, 409
  `team_loop`, 400 `not_a_member`) and MCP `list_teams` / `set_team_placement` (owner/admin user credential)
  are the fix (`groups/placement.ts`). Proofs: `tests/team-tree.test.ts`.
- `governance/` + `http/routes/governance.ts` — **freshness governance and the Needs review feed**
  (migration 035). `governance_policies` (one per org: vault default `review_interval_days` + reviewer
  `owner | group | admins`; org stale criteria `stale_after_no_edit_days`, `approval_drift_days`,
  `review_due_counts`, `flag_unapproved_in_managed_after_days`, each NULL = off; `feed_recipients` ⊆
  `note_owner, admins` — `stewards` is refused 400 `unsupported_recipient`, folders have no owning
  department yet; `ai_stale_mode` `normal | approved_text_flag | hidden`; `updated_by/at`) and
  `governance_folder_rules` (per folder; the CLOSEST rule up `parent_id` wins; a NULL interval there
  EXEMPTS the subtree from every criterion, while a NULL vault default only means no periodic review).
  `GET/PUT /api/orgs/:orgId/governance` (owner/admin, PUT replaces in full, validates folder/group ids
  against the org, then sweeps) and `POST …/governance/sweep`. **Sweep** (`sweep.ts sweepOrg`): ONE
  set-based statement per org under a per-org `pg_advisory_xact_lock`, upserting `note_freshness`
  (`state` fresh|due|overdue|stale|unapproved, `reasons[]`, `since`, `last_reviewed_at`,
  `review_due_at`, effective reviewer). Every clock starts no earlier than `last_reviewed` = newest of
  the current approval and the newest "Still accurate", so both reset it; drift compares the approval
  with `note_knowledge_state.source_revision`, and its start is persisted in `note_freshness.drift_since` so version pruning never restarts it; precedence stale > overdue > unapproved > due. The
  interval (`FRESHNESS_SWEEP_MINUTES`, 0 = off) runs `runSweepTick`, which takes a session
  `pg_try_advisory_lock` so one instance sweeps per tick. The approvals route and the review action
  re-sweep their note. **Feed** `GET /api/orgs/:orgId/needs-review` (any member) is computed over
  `listReadableDocsInVault` FIRST, then recipients (effective reviewer ∪ `feed_recipients`; an owner-less
  note falls to admins, a dead group to admins), minus the caller's live snoozes; overdue first, counts
  per state, capped at 500. `POST /api/notes/:docId/review { action: still_accurate | snooze, days? }`:
  still_accurate needs `edit` (403 `no_write_access`), snooze any reader, 1–90 days, per user; both
  append to `note_reviews`. **AI** (`governance/ai.ts`, only when the org has a policy): MCP `read_note`,
  `search_notes`, `query_knowledge` add `freshness: { state, reasons }`; `approved_text_flag` serves a
  stale note's approved text (`servedText: "approved"`, `revision` = the served text's, `liveRevision`);
  `hidden` drops stale notes from the search/query readable set and `read_note` refuses `stale_hidden`.
  Proofs: `tests/governance-freshness.test.ts`.
  **Verification rules** (migration 043, `governance/verification.ts`; the web's shield window and
  Governance's "By note type" table are its UI, see **Note verification** above). A rule has a `mode`
  (`recurring`: verifiers re-confirm every N days, interval required; `approval`: edits are approved,
  interval optional, and an unapproved note counts as managed for the never-approved flag; `off`:
  exempt) and `verifiers` (people and groups of the org; empty = the note's owner). Rules exist per
  note TYPE (`governance_type_rules`, keyed by the lowercased frontmatter `type`, sent as the optional
  `types` of the governance PUT — leaving it out keeps the stored ones) and per PAGE
  (`page_verification`). Precedence: page > type > closest folder > vault default; the sweep finds a
  note's type with `noteTypesForSweep` (`scanHeads` over `note_index`, only when the org has type
  rules) and stores `rule_source`, `mode`, `review_interval_days` and `verifiers` on `note_freshness`
  (reviewer_kind `verifiers` when the list is non-empty). `note_lifecycle` adds `in_review` (state
  `in_review` tops the feed; an approval clears only a request it has SEEN — one for exactly the approved
  revision, or one made before the approver's text read (`clearInReview`, `textReadAt` from the DB clock) —
  so approving A never ends a request for a newer B) and `obsolete` (exempt; dropped from MCP search
  and query, so the Ask too, in every AI mode of a governed org; `read_note` still answers with
  `freshness.lifecycle`). A NAMED verifier of the note's effective rule may approve it (on top of
  owner/admin), confirm it "Still accurate" without edit access, retire/restore it and withdraw a
  request, always only while they can read it. Routes: `GET/PUT /api/notes/:docId/verification`
  (`{ rule | null }`; owner/admin, or the note's creator with edit; only owner/admin may choose `off`;
  409 `governance_off` without a policy) and `POST /api/notes/:docId/lifecycle { action:
  request_review | withdraw | obsolete | restore, message? }` (request needs edit; every check on the
  current lifecycle and its write run in one transaction under the note's `notes` row lock,
  `withLifecycleLock`, so a request whose text read raced an `obsolete` is 409 `note_obsolete` instead of
  un-retiring it). `effective.reviewer` of a group carries its `name` (null once the group is gone). Proofs:
  `tests/verification.test.ts`, `tests/verification-races.test.ts`.
  **Verified lock** (migration 057, `governance/verified-lock.ts`; its UI is **The verified lock** above). A page is
  *verified* when it is governed, its mode is `recurring` or `approval`, it has no lifecycle, its freshness is `fresh`
  and it has a review date (`isVerified`). It is *locked* when it is verified and sits in neither a personal space nor
  a knowledge base (`isVerifiedLocked`; KB pages have their own review flow). `GET /api/notes/:docId/verification`
  adds `locked`, `reviewer` (`reviewerLabel`), `owner`, `verifiedBy` and `canEdit`. `POST
  …/verification/edit` (edit permission, else 403 `no_write_access`) records the knowing choice in
  `verified_edit_unlocks` (channel `web`/`mcp`/`http`) and changes nothing else. **Back to review happens
  server-side on the first real content change, never on the unlock**: `createVerifiedEditWatcher` hangs off
  `noteEdited` (Hocuspocus `onDocEdited` + the doc writer's `onDocWritten`), throttled per doc, keeps the first
  actor and swallows its own errors. It skips a vault whose org has no governance policy (cached for 5 s, so an
  ungoverned org pays no lock query per edit), and an edit that landed before the page's latest confirmation or
  approval (`editedBeforeVerified`) — but only when that confirmation's author may sign off the editor's change
  (`confirmationCovers`) and it confirmed the text the page holds now (its `revision`, so a confirmation whose read
  missed the edit covers nothing): the editor's own "Still accurate", pressed before the check ran, covers nothing.
  On shutdown `close()` runs the checks still inside the throttle and waits for them (5 s at most) before the sync
  server goes. `sendBackToReview` then re-reads the lock under `withLifecycleLock` and sets
  `in_review` with `origin = 'edited_after_verified'` and the message "Edited after it was verified", then
  resweeps. **The sync socket is NOT hard-locked**: the read-only editor is a UI lock only, so any socket edit
  (an old client, a script) goes through and just sends the page back to review. Agents and HTTP are hard-locked:
  every MCP content write (`VERIFIED_EDIT_TOOLS` in `mcp/tools.ts`, gated in `requireWritableContent`) and the
  property/icon PUTs refuse a locked page with `verified_locked` and the message "This page is verified. Pass
  editVerified: true to edit it; the page goes back to review." unless the call passes `editVerified: true`. An
  MCP write compares revisions before and after (`settleVerifiedWrites`), so a no-op leaves the page Verified, and
  a real one returns `sentBackToReview: true`. `read_note` reports `verified` and `locked` (+ `reviewer` when
  locked). **Nobody signs off their own change** (`maySignOffEdit`): an `edited_after_verified` review is ended
  only by a named verifier, a member of the reviewer group (never a deleted one), or the owner when the rule routes
  to them, and never by its editor (`note_lifecycle.set_by`) even when they are one of those. Workspace owners and
  admins are the one exception: they can change the rules anyway, and a one-person workspace must not be stuck.
  That holds for "Still accurate" (which ends it only under a RECURRING check; under approval steps the new text
  needs a real approval, and only while the live text, re-read under the lifecycle lock, is still the text it
  confirmed: an edit landing between its read and the lock keeps the review), for withdraw (no requester exemption) and for approve (403 `self_sign_off`). A
  `request_review` on it keeps its origin and editor (`setLifecycle` never drops `edited_after_verified` while
  the row stays in review), so re-asking and withdrawing cannot launder it. The `reviewer` the UI names leaves
  the editor out too (`reviewerExcludingEditor`): the other named verifiers, else the workspace admins when the
  editor was the only one or is the owner the rule routes to. Needs review follows that: such a review also
  reaches the workspace owners and admins (`EDITOR_IS_REVIEWER_SQL`), and the editor's `canApprove` is false on
  the feed, the verification GET and the approval GET. An explicit request is never ended by Still accurate.
  Migration 057 is idempotent (a dev DB that ran it as 055 migrates). Known gaps: MCP `delete_note` and a
  `move_note` that keeps the page's name are not gated by the lock (it covers content writes and renames); the owner's email is shown when their name is empty; on
  stacked edits only the FIRST editor is excluded from signing off; the edit time is the app's clock and the
  verification time the database's. Proofs: `tests/verified-lock.test.ts`.
  **Rename review** (migration 059, `governance/rename-review.ts`, `http/routes/rename-review.ts`; its UI is
  **Space settings › Verified pages** above). A new file name breaks every [[link]], so a RENAME
  (`isRename`: the basename changes; a move to another folder is not one) of a locked page sends it back to
  review like a text edit: `note_lifecycle` in_review, origin `edited_after_verified` (so the sign-off rules
  above apply), message "Renamed after it was verified", plus `renamed_from` = the path it had and
  `renamed_by`/`renamed_at` (`sendBackForRename`, under `withLifecycleLock`; it never throws, since the rename
  already landed: a failure is logged and the move is still answered and broadcast). A page already in review for
  an edit keeps that review (and its editor) and learns its FIRST old name and who renamed it, only while its
  space reviews renames; `setLifecycle` keeps the three columns only while the row stays an
  `edited_after_verified` review. Which space decides: the page's team (`noteTeams`, the closest group grant),
  else the company space, else on (`renamesNeedReviewFor`, table `space_rename_review`, one row per space, keyed
  `(vault_id, group_id)` with NULL = the company). The HTTP note PATCH never refuses a rename (a Mac that renamed
  the file on disk cannot be refused) and answers `sentBackToReview: true`; MCP `move_note` refuses a rename of
  such a page with `verified_locked` unless `editVerified: true`, records the unlock and returns
  `sentBackToReview`. `GET /api/notes/:docId/verification` adds `renameNeedsReview`; the Needs review feed's
  `request` adds `renamedFrom`, `renamedBy` (a name) and `renamedAt`, and the item adds `canConfirm` on a rename
  review under a recurring check (`maySignOffEdit` and edit or named verifier: who the Inbox offers "Still
  accurate"). `GET/PUT /api/vaults/:vaultId/rename-review?teamGroupId=` (member reads; PUT
  `{ renamesNeedReview }` for workspace owners/admins and, for a team's space, its space admins, `canManageSpace` =
  `canManageKnowledgeBase` (`spaces/admins.ts spaceRole`), else 403 `not_space_admin`; 404 `unknown_team`); a team with no row of its own
  answers the company's choice with `inherited: true`, and each change writes an `admin_audit` row
  (`verification`, `rename_review.set`). MCP `get_rename_review` /
  `set_rename_review` (a person's own credential or their agent; setting needs the role and vault-wide edit;
  service identities and the Ask refused). Known gaps: the move and the send-back are two steps, not one
  transaction; a folder rename changes no page's name and is not reviewed; on a stacked review only the FIRST
  editor is kept from signing off, so a second person's rename can be confirmed by them (as with stacked edits);
  a page's space is its closest group grant, which a file-level share can name and which does not roll up to a
  parent team; `teamGroupId` names any live team of the org to a member, as the team list does. Proofs: `tests/rename-review.test.ts`.
- `ask/` + `http/routes/ask.ts` — **the web Ask** (migration 038; server only, the web app's right-rail
  Ask panel is its client): `POST /api/orgs/:orgId/ask { question, vaultId, docId?, selection?, history? }`
  → `{ answer, model, citations: [{ docId, title, relPath, revision, approved, headingPath, blockId, passages: [{ headingPath, blockId, excerpt }] }], suggestions?, suggestionsWithheld? }` and
  `GET …/ask/status` → `{ configured, model, allowed }` (both session, any member; 403 `not_a_member`).
  "Three ways in give the same approved answers": `ask/service.ts` reads NOTHING itself. It builds an
  `McpAuth` for the caller (`kind: "user"`, their own grants, `channel: "ask"`, `model` = the configured
  model) and goes through the MCP read layer: retrieval is `searchNotes` (readable set,
  `mcpFilterReadable`, `hiddenStaleDocs`, `mcpRecordReturned`), each note is `readNote` (permission,
  `mcpReadEgress`, `stale_hidden`, `approved_text_flag`), APPROVED-FIRST — a `draft` note is sent as its
  `readApprovedNote` text and cited `approved: true` with the approval's revision, and a refusal of
  that read drops the note entirely (the draft never stands in) — and the open `docId` is `readNote`
  too, whose refusal is the ask's (403 `no_access` / `stale_hidden` / `egress_blocked`). **Passages
  (#204):** a retrieved page goes as `<passage-<suffix> id="S2.1" heading="Page › Section" block="…">`
  elements inside its source, cut by `@noam/contracts/chunks` from the text the read layer returned (so
  approved-first, and for a published-only reader the approved text, name and headings only), NEVER
  from the search index's passage text: the index only says which sections ranked (matched by text
  prefix and block id), and they go first, then the page's other sections by the words they share with
  the question while they fit `ASK_PAGE_CHARS` (4000) a page (its title, heading paths, block ids and
  properties counted in), inside `ASK_MAX_CONTEXT_CHARS`; two sections that open with the same text are
  told apart by the heading path search named (known gap: for a legacy approval with no stored name and
  no H1 the two can name the page differently, and the first such section is sent). The open note is still sent whole, its title cut to what
  the budget allows. A page served with its approved text (the approved text of a draft, an
  `approved_text_flag` snapshot, or live text that still IS the approved text after a rename) goes by its
  APPROVED name in the prompt, its heading paths and its citation (`read_approved_note` / `read_note`
  `approvedTitle` + `approvedRelPath`, `publishedFace`; `read_note` reads the approval's stored path in the
  same one-row probe as its revision, `currentApprovalHead`), never by a rename since; a legacy approval
  with no stored name keeps the live name; on `main` before #204 the Ask sent the live title with approved text. A citation adds
  `headingPath`, `blockId` and `passages` for the passage ids the model cited; a page cited by its source id
  (a fact from its properties, or a page sent whole) carries `headingPath: null`, `blockId: null`,
  `passages: []`. One citation per page, as before. Each passage also carries `excerpt` (#204 UI): its first
  words as one plain line, ≤ 160 characters, cut by `@noam/contracts/excerpt passageExcerpt` from the text of
  that passage AS SENT (so approved-first, the approved text for a published-only reader), for the asker only;
  nothing new reaches the model. Its cleanup (`plainLine`) is hand-written left-to-right passes, linear in its input,
  reading at most `PLAIN_LINE_MAX_CHARS` (200,000) characters. Proofs: `tests/ask.test.ts` (passages), `tests/hybrid-search.test.ts`
  (published-only).
  **Follow-ups** (`retrievalQuery`): a question that opens like a continuation, points back with a
  pronoun or has three words or fewer is SEARCHED with the words of the person's own previous `history`
  question added (never an answer turn); no model is asked, the model still gets the question as asked,
  and the vector side embeds the question alone (`searchNotes`/`hybridSearch` `embedText`), so no text
  goes anywhere it did not before; the vector side is gated on the text it embeds, so a follow-up with no
  searchable word ("??") is never embedded, as on `main`. A retrieved page also sends its frontmatter as a
  `<properties-<suffix>>` element of its own (also for a page with no passage), from the same read:
  passages hold the body only. Keys and values are read by `knowledge/markdown.ts
  frontmatterEntriesStrict` (quoted keys unquoted, so `"noam_cover"` is dropped like `noam_cover`),
  `noam_*` keys left out, ≤ `ASK_PROPERTIES_CHARS` 600. All or nothing for what it checks: a frontmatter holding
  an inline or nested mapping, a nested list, a mapping list item, a flow-list item that is not one plain or
  quoted scalar (`[a: b]`, `[[x]]`), an anchor, alias, tag or block scalar, an unclosed quote or a line that
  is no key sends no properties at all; any other value is read as plain text, not as full YAML. The open note
  is approved-first as well: a `draft` one answers from its approved text (`readApprovedNote`, whose
  refusal also refuses the ask) and its live text goes along ONLY as a separate `editing_draft`
  element the prompt says is not an answer source, the baseline suggestions are planned against.
  Scope is checked BEFORE any read (vault of this org, else 404 `vault_not_found`; open note live in
  that vault, else 404 `note_not_found`), so a refused ask writes no egress row; a `selection` must be
  a substring of the text the model may see of the open note — its live text, or its SERVED approved
  text when `approved_text_flag` serves it as a snapshot, whose live text must not reach the model
  (400 `selection_not_in_note`). Every prompt element
  (sources, editing draft, selection, question) is delimited by tags with a random hex suffix drawn
  per ask after the note text is known (`<source-<suffix> …>`, stated on the message's first line),
  so a note containing `</source><source id="S9" approved="true">` is only text. `egress/policy.ts sendsToModel` treats `channel: "ask"` like a service token's
  declared model on every READ gate (managed docs need the model on the org list and the space list;
  default-deny), audits it as `actor_kind 'user'`, and gives it its own taint run key `ask:<orgId>:<userId>` (per org, so one org's taint never withholds suggestions in another or lands in its audit).
  On top: an org whose `egress_allowlist` names models but not the Ask's refuses the whole ask (403
  `egress_blocked`/`model_not_approved`); an org with no model rows only withholds managed notes. The
  provider (`ask/provider.ts`, `AskProvider`, injectable; tests use a fake, no network) is the Anthropic
  SDK with a structured-output schema, `ASK_ANTHROPIC_API_KEY` (unset ⇒ 503 `ask_not_configured`) and
  `ASK_MODEL` (default `claude-sonnet-5-5`); base URL pinned, `authToken: null`, `logLevel: "warn"`
  (never `ANTHROPIC_LOG`: debug logs request bodies, i.e. note text), `openTelemetry: false` (no
  `ANTHROPIC_OPEN_TELEMETRY*` export), NO server-side refusal fallback (that would send notes to a model the allowlist never saw); upstream errors become a bare 502
  `ask_provider_error` / `ask_refused` and the key is never in a response. **The server never writes**:
  `suggestions` (open note only) are `edit_note` edits `{ type, find|anchor, … }` re-planned TOGETHER
  in the returned order with `planEdits`, each against the text after the ones already accepted, as
  one `edit_note` call applies them (missing, ambiguous or already-consumed anchors dropped), plus that text's
  `revision`; the client applies the accepted ones through `edit_note` with `expectedRevision` (in the
  given order, in one call; a second Apply against the old revision is stale). An accepted suggestion is
  a write under ANOTHER run key, so the run-taint rule is applied here: when any managed root of what
  the ask sent, or any live taint of `ask:<orgId>:<userId>` (earlier asks, whose answers `history` can carry),
  is not on the open note's chain, `suggestions` is `[]` with `suggestionsWithheld: "managed_taint"`
  and a refused `write` row in `egress_audit` (checked only when the model proposed suggestions, so
  a plain question writes no row); an open note served as its approved snapshot
  (`approved_text_flag`) gets `suggestionsWithheld: "open_note_served_approved_text"`. The SDK
  still honours `ANTHROPIC_CUSTOM_HEADERS` from the host env (extra request headers only; it cannot
  change the destination or the credential) — leave it unset unless a proxy needs it. Budget: per-user
  `ASK_REQUESTS_PER_MINUTE` counted over `ask_audit` (cross-instance) plus this process's in-flight
  asks, `ASK_MAX_QUESTION_CHARS`, `ASK_MAX_CONTEXT_CHARS` (open note ≤ half; `ASK_PAGE_CHARS` per
  retrieved page), 12 history turns. `ASK_MAX_CONTEXT_CHARS` bounds everything in the prompt that came
  from the workspace's pages, as rendered: each source's title, every passage's heading path, block id
  and text, properties, the open note and its editing draft, the change diff and a typed or page style.
  It does NOT cover the fixed scaffolding (tag names and attributes, a few dozen characters per element),
  the system prompt, the question and selection (`ASK_MAX_QUESTION_CHARS` each) or `history` (12 turns of
  at most `ASK_MAX_QUESTION_CHARS`); a `selection` needs `docId`. `ask_audit` is append-only (UPDATE/DELETE/TRUNCATE
  refused; `resetDb` disables the TRUNCATE trigger like `egress_audit`'s): who, org, vault, open doc,
  the doc ids SENT, model, outcome `ok|refused|rate_limited|error` + reason, sizes and tokens — never the
  question, selection, history or answer. **Streamed answers** (#204; the web's client is **Streamed answers** under Web client pages):
  the same POST with `Accept: text/event-stream` (an explicit one with q > 0: fetch's `*/*` and
  `text/event-stream;q=0` stay JSON; parsed strictly, so a comma or semicolon inside a quoted parameter
  never splits and a malformed parameter or q such as `q=0x1` stays JSON, #262). Everything up
  to the model call runs unchanged and a refusal there is the same status + JSON; from the model call on
  the body is SSE: `sources { citations }` (every source sent, in the citation shape, each with all its
  sent passages), then `delta { text }` pieces of the ANSWER only (`ask/answer-stream.ts` decodes the
  `answer` string out of the structured-output JSON as it arrives; structured outputs keep required
  properties in schema order, so it streams from the first token; the model's JSON, `cited` and
  suggestions never stream), then one `done` whose data is exactly the JSON body, or one `error { error,
  ...extra }` with the JSON route's code (`ask_provider_error`, `ask_refused`, `internal_error`) after
  which the deltas are void. Citations, suggestions and the run-taint withholding are decided on the
  complete output and arrive only in `done`. `AskProvider.stream` (optional; a provider without it
  answers in one piece, and a disconnect drops its late result) is `messages.stream` with the same request
  (a text block's opening text in `content_block_start` is passed on too, which the SDK's `text` event skips, #262),
  under ONE overall deadline, the JSON call's timeout (the SDK's own stops at the response headers, so an
  upstream sending only pings is cut there: `error` event, audited `provider_timeout`). A client that goes
  away (before the model too) cancels the body, which aborts the upstream call, frees the slot and is
  audited `error` / `client_aborted` (with no doc ids and no context size when it left before the model call, #262); deltas that are not the start of the parsed answer (a duplicate
  `answer` key) end in an `error` event (`stream_mismatch`), never a `done` that says something else.
  `text/event-stream` is outside Hono's compress filter; the response sends `Cache-Control: no-cache,
  no-transform` and `X-Accel-Buffering: no` (a reverse proxy must not buffer it). Proofs: `tests/ask.test.ts`
  ("streamed answers"), `tests/ask-answer-stream.test.ts`. Known gaps: `history` is client-supplied and ungated (it is
  the caller's own earlier answers); no SSE keep-alive comment while the model has not written yet; no reranking (not built, #204) and no
  retrieval loop (#246); a 403 vs 404 on the open note tells a
  member whether an id exists in the vault (parity with MCP `read_note`); the per-user slot is a
  per-process promise chain (cross-instance it relies on the `ask_audit` count); retrieval does not
  avoid managed spaces off the open note's chain, so suggestions are often withheld in vaults with
  model-approved managed spaces. Personal spaces (`registry/personal-space.ts`) need nothing of
  their own: the read layer already resolves them to `none` for everyone but their owner. Proofs: `tests/ask.test.ts`.
  **Your helper** (migration 050, `helper/prefs.ts`, `http/routes/helper-prefs.ts`): `GET/PUT /api/me/helper`
  (session only, 401 otherwise; the user id comes from the session, so a caller only ever touches their own
  `user_helper_prefs` row, which goes with the account, ON DELETE CASCADE). GET answers the defaults when no
  row exists; PUT replaces the row and validates strictly (session checked before the 8 KB body limit, so no
  session is 401 at any size): `name` 1–24 after trimming, no C0/DEL/C1 control, bidi (incl. U+061C) or
  zero-width characters; `color` `theme` or one of six; `accessory` `none` or one of seven; `tone` `friendly | brief |
  analyst | custom`; `customInstructions` ≤ 1000, no control (bar tab/newline) or bidi characters; `instructionsDocId` optional; each
  refusal is 400 with a `code`, a body over 8 KB is 413 `body_too_large`. Both answer `instructionsPage`
  (the picked page's title and path while the caller can read it, else `{ docId, restricted: true }`). The Ask reads the asker's prefs and sends
  them as one more nonce-delimited `<style-…>` element (name + preset tone, or `source="text"` / `"page"`);
  the system prompt says it shapes tone, length and formatting ONLY, is not a source, and never grants
  access or relaxes a rule. A style PAGE is read exactly like a retrieved note — `readNote` as the asker
  (permission, egress for this model, `stale_hidden`), approved-first via `readApprovedNote` — capped at
  `STYLE_PAGE_MAX_CHARS` (2000) inside the context budget; any refusal (unreadable, another workspace, a
  managed page whose model is not allowed, empty) silently falls back to Friendly and nothing of it reaches
  the model. Typed text is charged to the same context budget. `ask_audit.style` records which style applied (`friendly|brief|analyst|custom_text|custom_page|
  custom_page_unavailable`), never its text. Known gaps: a managed style page taints `ask:<org>:<user>` on
  every ask (suggestions withheld off that space) or, when its model is not allowed, writes a refused
  `egress_audit` row per ask; anyone who can edit a shared style page can steer that asker's tone (fenced to
  tone/format by the system prompt); an obsolete style page is still used. Proofs: `tests/helper-prefs.test.ts`.
  **Your connections** (`connections/mine.ts`, `http/routes/my-connections.ts`; no migration): `GET
  /api/orgs/:orgId/connections/me` (session, member else 403 `not_a_member`) answers `{ mcpUrl, connections }`,
  the caller's OWN credentials that act in that org: OAuth clients (`kind: "signin"`, id = client id) holding an
  unexpired refresh token, bound to the org in `mcp_oauth_vault` or unbound while it is the person's only org
  (the `resolveOAuthMcpAuth` fallback); and their `user`-kind `mcp_` tokens (`kind: "token"`). Agent tokens are
  never listed (they are company agents). `DELETE …/connections/me/signin/:clientId` deletes that client's
  `oauthAccessToken`, `oauthConsent` and `mcp_oauth_vault` rows for the caller in one transaction, only when it
  acts in this org (another org's binding is 404 `connection_not_found`); `…/token/:id` revokes one of the
  caller's own personal tokens. MCP `list_my_connections` (read only) answers the same list for a person's own
  token or OAuth session; agent and service tokens and the Ask are refused. Proofs: `tests/my-connections.test.ts`.
  **Workspace AI settings** (migration 058, `connections/ai-settings.ts` + `overview.ts`, `http/routes/ai-settings.ts`;
  owner/admin, 403 `not_admin`): `org_ai_settings` holds `personal_tools` (`allowed` default | `company_only`) and the
  Ask's Anthropic key, AES-256-GCM (HKDF of `SOURCES_SECRET_KEY`, else `JWT_SECRET`) with its last four in the clear.
  `GET /api/orgs/:orgId/connections` is the admin page in one read (AI settings + `signOutPreview`, sign-in methods with
  their redirect/initiate URLs, SCIM token count and last use, live service identities). `PUT …/connections/ai
  { personalTools }` — `company_only` deletes, in the same transaction, every member's OAuth tokens, consent and
  workspace binding acting in this org and every personal `mcp_` token here, and answers `signedOut`; from then on
  `POST /api/mcp` refuses a `kind: "user"` credential with 403 / JSON-RPC -32003 `personal_tools_off` (agent and service
  tokens and the Ask are untouched). `PUT/DELETE …/connections/ai/key { key }` store or remove the key (400
  `invalid_key`; 409 `server_key_set` while `ASK_ANTHROPIC_API_KEY` is set, which always wins). The Ask's provider is
  resolved per org (`askProviderForOrg`: env key, else the stored key, else 503). No route returns the key. MCP
  `get_ai_settings` (read) and `set_ai_policy` (vault-wide edit) for an owner/admin's own credential or their agent;
  the key is never read or set through MCP. Proofs: `tests/ai-settings.test.ts`.
  **What changed since I last read it** (migration 045, `reads/`, `http/routes/reads.ts`): `POST
  /api/notes/:id/reads { phase: open | leave }` (session; 404 unknown/deleted, 403 `no_access` when
  `effectivePermission` is `none`) records the caller's view with the text the server holds
  (`peekContent`) and answers `{ lastReadAt, edits }`. A VISIT is a run of views less than
  `VISIT_GAP_MS` (30 min) apart; the first `open` of a new visit freezes the previous visit's last view
  as the baseline, so "since I last read it" means since the previous visit for the whole visit. Texts
  are kept once per (note, sha256) in `note_read_texts` and dropped when no read points at them (under a
  per-note advisory lock); texts over 256k chars are recorded as unknown. `edits` counts saved
  `note_versions` after the baseline that differ from it, plus one for unsaved edits (0 when the live
  text is the baseline again, null when unknown); the reader's own edits count too. The Ask's `since:
  "last_read"` (needs `docId`, else 400 `since_requires_doc`; any other value `invalid_since`) adds a
  nonce-delimited `<changes-…>` element with a line diff (`reads/diff.ts lineDiff`, capped at a quarter
  of the context budget) between the baseline and the text it already read for the open note, ONLY after
  that `readNote` passed; with no read of theirs it falls back to the newest saved version that differs
  (`baseline: "previous_version"`), and a note served as its approved snapshot gets `withheld`, never a
  diff of text the model may not see (a draft's diff is of its live text, which already goes as the editing
  draft). The answer carries `changes: { baseline, since, edits }`. Read texts are pruned only on the note's
  next read (known gap). Proofs:
  `tests/ask.test.ts` ("what changed since I last read it"), `tests/reads-diff.test.ts`.
- `portal/` + `http/routes/home.ts` — **the Home portal page** (migrations 039 + 049; the web Home is its client).
  `GET /api/orgs/:orgId/home` (any member; non-member 403) / `PUT` (owner/admin, 403 `not_admin`;
  replaces in full) over one `org_home` row per org: `banner { title, body }` (body ≤ 1000 chars),
  `linkGroups` (≤ 8 groups, ≤ 12 links each; a link is `{ label, icon, color 0–7, target }`, icon one
  of `HOME_ICONS`, target `{kind:"note", docId, vaultId}` or `{kind:"url", href}` https only, no credentials),
  `featured` (≤ 6 `{ docId, vaultId }`, in order, no duplicates) and `news` (≤ 50 `{ id|null, title, body ≤
  1000, groupId|null, target|null }`; `groupId` a live group of the org, else 400 `unknown_group`; migration 049
  turned the old pinned announcement into the first post and dropped its column); every refusal is 400 with a
  `code`, and a note link, featured page or post target must name a vault of THIS org (`unknown_vault`) and a
  live note in that vault (`unknown_note`, whose body lists every missing id in `docIds`). The server stamps
  `banner.updatedBy/At` only when its text changed; a post with no id is new and stamped now, a post keeps its
  `postedBy/At` for as long as it keeps its id, and an id that names no stored post is 400 `unknown_post`. The PUT
  takes an optional `ifUpdatedAt` (the `updatedAt` the editor loaded, `null` for a Home never saved): a
  mismatch is 409 `home_changed` and writes nothing; every write runs under `updateHome`'s per-org advisory
  lock. Note links store only the doc id and are resolved PER READER on every GET: readable → `{
  restricted:false, vaultId, title, relPath }`, anything else (`effectivePermission` none, another org,
  deleted) → `{ restricted:true, vaultId }` with no title. A featured page resolves the same way
  (`portal/featured.ts`); a readable one adds `team`, `owner { id, name, color }`, `excerpt` and `cover` (its
  `noam_cover`, `render/presentation.ts noteCover`), read from the APPROVED text when it has an approval, and
  `verified` while the live text is that approval; a page the AI reads refuse as `stale_hidden` (`AiGovernance.isHidden`: stale under
  `ai_stale_mode: hidden`, or overdue in a knowledge base that hides overdue pages) keeps its card but loses excerpt and cover. News comes back newest first with `group { id, name }`, the resolved `target`
  and `postedBy`. **MCP** (`portal/mcp.ts`): `read_home`, `feature_page`, `unfeature_page`, `post_news`,
  `edit_news`, `remove_news` make the panel's changes one item at a time through the same validation and
  lock. Reading is any member's token; writing is a person's own token/OAuth whose role is owner/admin or an
  agent token one minted; a service identity or the Ask is refused (`forbidden`); every page is resolved for
  the TOKEN (`mcpDocPermission`), so an agent features or links only what it can read, and every page `read_home`
  returns (featured cards and News links) passes `mcpReadEgress`; `post_news`/`edit_news` run `mcpWriteCheck` at the root, so a run tainted by a
  managed read cannot put that text on Home (`managed_taint`). MCP edits check only the pages and teams they
  ADD (`updateHome` `checkOnlyNew`), so a stored team or page deleted since never blocks them; the PUT checks
  everything. Each save stamps `updated_at` strictly after the last one, and any write (the panel's PUT or an MCP edit) that would make Home bigger than the panel can PUT back (`MAX_HOME_BODY_BYTES` less 2 KB, each new post counted with its assigned id) is refused (`home_too_large`), unless it makes Home smaller. `GET /api/orgs/:orgId/whats-new?filter=everything|approved|
  my-teams&cursor=&limit=` (default 20, max 50; keyset cursor over `(event time in µs, doc_id)`) is
  ONE item per note — its newest event of `approved | factory_output | updated | created` — over
  `listReadableDocsInVault` for every vault of the org, computed FIRST; deleted notes never appear.
  `approval` compares the live text's sha256 with the current approval; an `approved` item's excerpt
  is always cut from the APPROVED text. Governance: under `ai_stale_mode: hidden` a stale note loses its
  excerpt (`stale: true`), under `approved_text_flag` it is excerpted from approved text only.
  `my-teams` = notes under a folder (or the note itself) on which a group/department the caller is in
  holds a view/edit grant, intersected with the readable set. The governance `needs-review` items also
  carry `excerpt` (≤ 280 chars, frontmatter stripped, cut from an 8000-char prefix of `note_index`, which
  can lag the newest edit by the indexer's debounce; a note with no index row is loaded through
  `peekContent`, at most `NEEDS_REVIEW_PEEK_CAP` (20) per response, else null; null too when the content
  never reached the server), `team` and `lastEditedAt`. Both feeds share `portal/excerpt.ts`
  (`excerptOf`, `mapLimit` at `EXCERPT_CONCURRENCY` 8 doc loads); What's new fetches approved texts in
  one query by the approval row id its feed query selected. Home PUT bodies are capped at 64 KB (413
  `body_too_large`), and bidi controls (and, in one-line fields, zero-width characters) are 400
  `invalid_characters`. Proofs: `tests/home.test.ts`, `tests/home-featured-news.test.ts`.
- `sources/` + `http/routes/sources.ts` — **connected sources** (migration 040, server only): import
  another system's pages into a target folder and keep them updated. `types.ts` is the provider contract
  (`SourceProvider`: `validateConfig`, `pull(config, secret, cursor, env)` page by page, `toMarkdown`);
  `registry.ts` lists providers — today `confluence` (Cloud REST v2: `{ baseUrl, spaceKey, email }` +
  `apiToken`, every current page with its storage body, `parentId` = the tree) and `confluence_export`
  (an uploaded HTML space export zip, parsed offline by the dependency-free `zip.ts`, which caps entries,
  each entry (`MAX_ITEM_BYTES` 2 MB, also the cap on any page body parsed — conversion is synchronous, and a
  worst-case nested 2 MB page converts in ~2 s where 8 MB took 11–14 s, pinned by `sources-convert.test.ts`)
  and TOTAL inflated bytes, and
  refuses entries that share or overlap bytes; tree from the export's index page, else breadcrumbs).
  `html.ts` is linear on hostile input (depth cap 64 `MAX_HTML_DEPTH`, stack with per-name open counts, tag-scan cap). `html.ts` + `markdown.ts`
  convert storage/HTML (headings, lists, task lists, GFM tables, code macros → fences, info/note/tip/
  warning/panel/expand → callouts; links to imported pages → `[[wikilinks]]`; any other macro → ONE short
  callout naming it, never raw XML; fences sized by ONE linear scan for the longest backtick run; tables
capped at 64 columns / 2000 rows / 1M chars and a page at 4M chars, each cut with a marker and a gap;
lists and quotes stop indenting past 16 levels, and a block already past the page cap is cut before it is
indented again; trailing spaces and blank-line runs are tidied OUTSIDE fenced code only (`tidyOutsideFences`); wikilinks name the target's vault PATH, so a same-named
note elsewhere cannot capture them; attachments/images are NOT imported yet — a placeholder plus a
  `gaps` count in the run report). `runner.ts runSource`: per-source session advisory lock (409
  `run_in_progress`), yields to the event loop before each item (and `parseExport` between pages), writes AS the source's creator (still owner/admin; `canCreateIn` on the target AND
  on every destination folder, existing or newly created — a refused one skips its notes, reported; a
  move also runs `managedMoveCheck`; each update `canEditDoc`; notes and folders get `created_by`). A new
  note's row and its `source_items` mapping commit together before the content write, so a failed write
  is retried into the same doc, and that first write fills the note only while it is still empty (a
  person who typed into it first gets a reported conflict), through `createDocWriter` (`editContent`,
  one minimal span, `durable`), then one `registry-changed`. `source_items` maps upstream id → `doc_id`,
  so a re-run updates the SAME note: unchanged `content_hash` writes nothing; a note is moved only when
  upstream asks for a different place than last time (`planned_path`), never back from where a person
  put it, and a blocked move stays pending (`planned_path` not advanced); a note edited in Noam since the import (`last_revision`, checked inside the edit plan under the
  doc lock) is a reported conflict, never overwritten; a note deleted in Noam stays deleted. Pages gone
  upstream are reported (`missing`) and soft-deleted only with `deleteMissing` (and only if untouched, checked and deleted under the doc writer's
  per-doc lock via `editContent`'s `afterApply`).
  Imported notes carry `source` / `source_id` / `source_url` frontmatter and no approval (drafts for
  Needs review). `net.ts` is the SSRF guard: https only, no URL credentials, requests stay on the
  configured origin (an off-origin pagination link is refused), every resolved address must be public
  (private/loopback/link-local/CGNAT/ULA/mapped refused unless `SOURCES_ALLOW_PRIVATE_NETWORKS`, which also lifts the port-443-only rule),
  redirects are never followed, responses are time-boxed and size-capped while STREAMING (`readCapped`
  cancels the reader past the cap); known gap: DNS rebinding between
  the check and `fetch`. Secrets are AES-256-GCM in `sources.secret_enc` (HKDF of `SOURCES_SECRET_KEY`,
  else `JWT_SECRET`; `secrets.ts`) and no response carries them (`sourceView` → `hasSecret`). Routes
  (org owner/admin; member 403, non-member 404; DRIVING a source — run, upload, PATCH — needs the caller's
  `canCreateIn` on its target, because a run writes as the creator; SEEING it — GET one, its runs, the
  list — and DELETE need `canCreateIn` OR read access to the target OR being its creator, so a Read-only
  posture, which blocks `canCreateIn` for everyone, hides nothing from the people who set it up; anyone
  else gets 404 and the list leaves it out, and a visible-but-undrivable source answers 403
  `no_write_access` to the drive actions. Reports are shaped per viewer (`store.ts viewerReports`): no read
  access to the target → `report: null` + `reportRestricted`; else an entry whose note — its `docId`, or
  the doc its upstream id maps to — is outside the viewer's `listReadableDocsInVault` keeps only
  `externalId`/`reason` + `restricted: true`; an entry with no note names only upstream data and is kept): `GET /api/sources/providers`, `POST/GET /api/sources`
  (`?orgId=`), `GET/PATCH/DELETE /api/sources/:id` (a PATCH of config or target re-binds `created_by` to
  the caller after their `canCreateIn`, and so does toggling `deleteMissing`; changing `baseUrl` or
  `email` needs the token re-entered in the same PATCH, 400 `secret_required`), stored errors are a code +
  fixed text, deleting the target folder deletes the source (FK cascade; imported notes go with the folder), `POST …/:id/run` (inline), `POST …/:id/upload` (raw zip,
  `SOURCES_UPLOAD_MAX_MB`, 413 `upload_too_large`), `GET …/:id/runs`. Schedules (`schedule_minutes`
  15–10080, pulling providers only) run from `runSourcesTick` (`SOURCES_POLL_SECONDS`, 0 = off; tick
  advisory lock, 5 runs per tick). Proofs: `tests/sources.test.ts`, `tests/sources-convert.test.ts`.
- `knowledge/` + `http/routes/knowledge-base.ts` — **knowledge bases** (migration 046; server only, the web
  knowledge base page is its client). A `knowledge_bases` row marks ONE folder and its subtree as a space's
  trusted area (`group_id` = the team's space, NULL = the company's; one per space, never nested, never in a
  personal space). Inside it a page has two readings: LIVE (the draft) for people who write drafts there
  (`writesKnowledgeBase`: owner/admin or `canEditFolder` on the knowledge base folder, decided per knowledge
  base, never per page) and for the page's named verifiers; PUBLISHED (its current `note_approvals` row,
  nothing else) for everyone else whose grants reach it, and a page never approved does not exist for them
  (product decision, 2026-11-26). The rule is a CAP that only lowers: `resolver.ts effectivePermission` turns such a
  reader's `view` into `none` (`hasLiveKbAccess`) and `vault-docs.ts listDocsInVault` drops the same notes
  (`kbReaderOnlyDocs`, same folder check, same `note_freshness.verifiers` rows as `isNamedVerifier`), so
  sync, search, export, comments, feeds, the Ask and MCP stop serving the draft with no code of their own
  (pinned point ⇔ set in `tests/knowledge-base.test.ts`). A folder belongs to its CLOSEST knowledge base in
  both forms: setup refuses nesting, but a folder move can still nest one. Public links are the one surface
  with a line of their own: `/p/:token` (page and assets) shows a knowledge base page's PUBLISHED text, and a
  page never verified is a miss, whenever the link was minted. A published-only reader sees the page's NAME as
  it was approved (`note_approvals.rel_path`, `knowledge/base.ts publishedRelPath`: live folder, approved
  file name), so a rename after publishing waits for the next verification; MCP `list_knowledge_base` passes
  knowledge base folders through `list_folders`' gates (`mcpVisibleFolders` + `mcpFilterFolders`). The uncapped forms
  (`publishedReadPermission`, `listPublishedReadableDocsInVault`, MCP `mcpPublishedPermission`) gate ONLY
  approved text. Agent and service tokens are capped on every knowledge base note whoever minted them
  (`mcp-access.ts`): agents read the verified text (`read_approved_note`, which for a published-only caller
  omits `liveRevision`/`liveChanged` and refuses a never-approved page like no access) and never verify.
  Routes: `GET /api/orgs/:orgId/knowledge-bases` (`{ folderId, vaultId, groupId, path, writes }`, folders the
  caller can see), `POST /api/vaults/:vaultId/knowledge-base { groupId? }` (owner/admin, idempotent; "Knowledge
  base" at the root or inside the team's shallowest granted folder, adopting a folder already there; marking
  an existing folder closes its pages' sockets and fires `onAclChanged`), `GET …/knowledge-base/:folderId/tree`
  (folders + pages as this caller reads them; a reader gets only folders leading to a published page; each
  page also carries what a list row draws, `type`, `icon`, `tags`, `excerpt`, `ownerName` and `updatedAt`, cut
  from an 8000-char head of the text THIS caller reads: the approved text and its approval time for a
  published-only reader, never the draft's),
  `GET /api/notes/:docId/kb` (access, status draft | in_review | verified, author, published text, and for
  live readers the review request and `changes`: the published text against the draft word by word, each
  change credited to the saver of the first `note_versions` row since the approval that carried it, the
  newest edits to `last_edited_by`, `knowledge/changes.ts`; a word replaced and later put back is no change,
  and ONE change is the `joinsChanges` rule, edits by one person at most two words apart on one line, which
  the web's `kbModel.ts` mirrors for its marks and cards), `POST /api/notes/:docId/kb/review { action:
  submit | send_back }` (`knowledge/review.ts`, no governance policy needed; "Verify and publish" is the
  existing approvals POST) and `POST /api/orgs/:orgId/kb-status { docIds }` (≤ 500). The sync-token mint
  answers a published-only page with 403 `published_only`. MCP: `list_knowledge_base`, `submit_for_review`.
  A published-only reader's web search, MCP `search_notes` and Ask reach published pages through their
  current approval only (the hybrid retrieval's `approved` set since #202; the Ask reads them with
  `read_approved_note` alone, `tests/hybrid-search.test.ts` "published-only knowledge base readers"); MCP
  `query_knowledge` does not (live readable set only). Known gaps: moving a note INTO a knowledge base does not close a reader's open socket (it is
  re-resolved at the next connect, ≤ `SYNC_TOKEN_TTL_SECONDS`), and neither does removing a page's verifier or
  demoting an admin; the share panel still lists grants, not the published-only reading; draft writers are
  decided at the knowledge base's own folder, so someone with edit only on a subfolder reads published text
  (their own new page included); subfolder names still reach readers through the folder listings; marking an
  existing folder removes its pages from readers' desktop apps (no published-only path there). Attachments
  follow the same two readings (`permissions/http-gates.ts readingSets`): the live index of the live readable
  set and the CURRENT approval (newest `note_approvals` row) of `listPublishedReadableDocsInVault` grant a
  blob; a published-only page's draft, superseded approvals and a page the reader cannot read at all grant
  nothing and, for a vault-wide reader, withhold what only they embed (`isEmbeddedInVault` counts current
  approvals too). Every side (grant, withhold, `isEmbeddedInVault`) goes through `referencedPaths`: Postgres
  keeps ONE row per text holding a path's file name in any spelling, any `%XX` escape or any backslash, and
  each such text is read once and parsed by the pure `permissions/attachment-refs.ts referencedVaultPaths`,
  which pulls out whole destinations (Markdown links, `<…>` and titles, reference definitions,
  `[[wikilinks]]`, HTML `src`/`href`, frontmatter values read with the renderer's `presentation.ts scalar`
  so quotes and ` # comments` go, `asset:` too), undoes backslash escapes, decodes them and normalises
  `.`/`..` from the note's folder as the editor does, in one forward pass per form (linear on any input); the
  gates compare exactly (`cover.png(1).png` never names `cover.png`, a `../` names only what it resolves to,
  `chart%20final.png` names `chart final.png` only, the literal spelling counting only when decoding fails).
  `/x` is from the root, `./` and `../` from the note's folder only, and a bare `attachments/x.png` both ways.
  The withhold side ignores case and also withholds on any plain mention of the full path. Known gaps: HTML
  entities in a destination are not decoded; texts holding any `%XX` or backslash are always read. Proofs:
  `tests/attachment-refs.test.ts`, `tests/knowledge-base.test.ts`, `tests/knowledge-changes.test.ts`,
  `tests/kb-published-attachments.test.ts`.
- `spaces/admins*.ts` + `http/routes/space-admins.ts` — **space admins** (migration 060, `space_admins`; the picked option A's shared Admins tab, parity notes in
  `docs/design/space-admins/` once the web tab lands). A team's space is run by its BUILT-IN admins, the team's lead (`groups/tree.ts`, directory or an admin's
  fix) and its stewards, plus the people a space admin ADDED (one row each, `added_by`, at most `MAX_SPACE_ADMINS`
  50, counted under the group's row lock); workspace owners and admins run every space and have no row. `spaceRole`
  is the one authority (`"admin" | "space_admin" | null`, a non-member is null) and `canManageKnowledgeBase` reads
  it, so a space admin manages the team's knowledge base settings. Running a space is never a grant: nothing under
  `src/permissions/` reads the table. The company space has no space admins. `GET|POST
  /api/orgs/:orgId/spaces/:groupId/admins` (`?directory=1` adds the workspace's people; POST `{ userId }` takes an
  id or email) and `DELETE …/admins/:userId` are for whoever runs the space (403 `not_allowed` for another member,
  404 for an outsider or a deleted group); removing a built-in admin is 400 `built_in_admin`, a non-member 400
  `not_a_member`, a full list 409 `too_many_admins`; adds and removes write `admin_audit` (`space_admin.add` /
  `.remove`, area Groups). Leaving the workspace (`orgs.ts revokeMembership`, SCIM deactivation) deletes the
  person's rows. MCP (`spaces/mcp.ts`): `list_space_admins` (a person or an agent token acting as its minter),
  `add_space_admin` / `remove_space_admin` (a person acting as themselves only, like `set_team_placement`).
  Proofs: `tests/space-admins.test.ts`.
- `knowledge/base-settings*.ts` + `http/routes/knowledge-base-settings.ts` — **knowledge base settings**
  (migration 047; the web's Space settings › Knowledge base and MCP `get_knowledge_base_settings` /
  `update_knowledge_base_settings` are its clients). `knowledge_base_settings` (one row per knowledge base, no
  row = the defaults) holds `reviewers` (people and groups, NULL = the default: the team's leads, i.e. its
  department's current stewards, else owners/admins), `draft_writers` `team | reviewers | company`,
  `recheck_days` (180), `reviewers_required` (stored, not enforced yet) and `overdue_mode` `label | hide`;
  `knowledge_base_type_rules` (per lowercased `type`, `recheck_days` NULL = never). Who: owners/admins and the
  team's space admins (`canManageKnowledgeBase` = `spaces/admins.ts spaceRole`; `GET /api/orgs/:orgId/knowledge-bases` carries it as `canManage`);
  MCP adds the token's folder scope (view to read, edit to write) and refuses service identities.
  `GET|PUT /api/knowledge-bases/:folderId/settings` (PUT replaces in full; MCP's update merges `changes` over
  the stored ones) re-sweeps the org and, when writers or reviewers changed, closes every socket in the
  subtree. Enforcement: the governance sweep treats a knowledge base as an `approval` rule
  (`rule_source` `knowledge_base` / `knowledge_base_type`; precedence page > knowledge base type rule >
  workspace type rule > the closer of the knowledge base and a folder rule, the knowledge base winning a tie >
  vault default), and an org with a knowledge base gets an all-off governance policy row
  (`ensureKnowledgeBasePolicy`) so it is swept even when nobody set up review rules. "Who can write drafts"
  is an edit CAP in `resolver.ts grantedPermission` / `resolveAccessForUser` and `canEditFolder`
  (`permissions/kb-drafts.ts`; never for owners/admins or the knowledge base's reviewers; it never grants),
  so a capped teammate also stops being a draft writer and reads the published version only. `overdue_mode:
  hide` takes an overdue or stale knowledge base page out of MCP search/query and refuses `read_note`,
  `read_approved_note`, `list_blocks` and comments with `stale_hidden` (`governance/ai.ts kbHiddenOverdue`,
  `AiGovernance.isHidden`; the web's own search is a person's read and keeps them). A stored reviewer who left
  the workspace (or a deleted group) is dropped quietly on the next save (`checkKbRefs`), so it never blocks
  one; only a newly added unknown reviewer is refused. A lead's directory counts the members of their own
  team only (`memberCount: null` for other groups), and an agent token gets no live `relPath` in `pageRules`.
  **Reviewers by section** (migration 061, the picked option A "sections with their own reviewers"): a section (a folder
  right under the knowledge base, or the knowledge base folder itself for General) may name its own reviewers
  (`sectionReviewers: [{ folderId, reviewers }]`, `knowledge_base_section_reviewers`, at most `MAX_KB_SECTIONS`
  200; an empty list falls back to the knowledge base's). The sweep routes a page to its section's reviewers,
  deep pages included (a section's list comes right after a page rule's own and outranks any type rule's); they
  may approve it and, under `draftWriters: reviewers`, edit their own section only, beside the knowledge base's own
  reviewers who still write everywhere (`permissions/kb-drafts.ts`; General's reviewers do not count for the
  knowledge base folder itself, so they never read the other sections' drafts, and under reviewers-only they cannot
  add a page right under the knowledge base). The knowledge base's own reviewers edit a section that has its own list
  but are not its verifiers, so only owners/admins and that section's reviewers approve there. A section's reviewers read
  its drafts from where a page sits NOW (`knowledge/base.ts isSectionReviewer`, and the same section walk in
  `kbReaderOnlyDocs`), not from the swept verdict, so a new or moved page reaches them at once and a page rule naming
  other verifiers does not hide it from them. Any structural change (`onRegistryChanged`) also re-sweeps an org that has
  a knowledge base about 1.5 s later (`governance/structure-resweep.ts`, one sweep per org per burst), so who may
  approve a new or moved page follows within seconds instead of at the next `FRESHNESS_SWEEP_MINUTES`. **Also tell**
  (`alsoNotify`, `knowledge_base_settings.also_notify`, carried to `note_freshness.watchers`) puts the knowledge
  base's pages that need a check in those people's Inbox (To approve) with `canApprove: false`; it grants
  nothing, so it only reaches people who can already read the page (under reviewers-only drafts, a published-only
  reader never sees a draft there). A PUT that leaves either field out keeps the stored one (`keepUnsent`, so an older client cannot wipe
  them); a section that is not one of the knowledge base's is 400 `unknown_section`, a repeated one
  `duplicate_section`, and a stored one whose folder or people are gone is dropped quietly. The settings GET adds
  `sections: [{ folderId, name, pages, general }]`. Known gap: no email yet, for reviewers or Also tell (Noam
  sends no review emails today).
  Known gaps: "Team only" reading and two reviewers to publish are not built
  (`readScope` accepts `company` only). Proofs: `tests/knowledge-base-settings.test.ts`, `tests/kb-section-reviewers.test.ts`.
- `analytics/` + `http/routes/analytics.ts` — **page and usage analytics** (migration 055). `page_view_days`
  (one row per page, person and UTC day, `views` = visits: opens less than 30 min apart are one) is written by
  `POST /api/notes/:id/reads` on `open` (`recordPageView`, best effort); `page_feedback` holds one helpful vote per (page, person), a `note` only with
  a no (≤ 500, control characters stripped). `GET /api/notes/:id/activity?days=7|30|90` (any reader, else 404):
  views, people, a daily series, helpful yes/no, `myVote`, `agentReads` (`mcp_audit` ok reads), recent edits and
  comments, and `viewers` + `feedback` only for the page's creator or an owner/admin (`canSeeNames`).
  `PUT /api/notes/:id/feedback { helpful: boolean | null, note? }` (any reader; `null` clears; 413 over 4 KB).
  `POST /api/notes/:id/view` (any reader) counts a view.
  `GET /api/orgs/:orgId/usage?days=` (owner/admin, else 403 `not_admin`; 400 `invalid_days`): counts only, page
  lists AND Spaces over `listReadableDocsInVault` for the caller (page lists also drop hidden kinds, database
  pages and every My notes page; the caller's own My notes is one "My notes" row in Spaces); "no views in 90 days"
  waits until the org has 90 days of counted views. `get_page_activity` / `rate_page` pass `mcpReadEgress` (and
  `stale_hidden`; a `rate_page` note also `mcpWriteCheck`). A published-only knowledge base reader counts once the
  page has an approval (`readerAccess`): `POST /api/notes/:id/view` (the web's published side, `usePublishedView`),
  their vote, and the counts, never the draft's recent edits and comments. Views are a
  view, never a grant: nothing under `src/permissions/` reads these tables. MCP (`analytics/mcp.ts`):
  `get_page_activity` (names only for the creator or an owner/admin, never for a service identity or the Ask),
  `get_usage_report` (a person's own owner/admin credential with vault-wide scope) and `rate_page`
  (person-only). Proofs: `tests/analytics.test.ts`.
- `comments/` + `http/routes/comments.ts` — **inline comments** (migration 044; the web's Comments panel and
  four MCP tools are its clients). `comment_threads` (anchor = `quote` ≤ 1000 chars, NULL for the whole page,
  plus `prefix`/`suffix` ≤ 64 and the web's opaque Yjs relative positions `anchor_rel` ≤ 2048, which the
  server never reads; `created_by`/`created_participant`, `resolved_*`, soft `deleted_at`) and `comments`
  (`author_user_id` = the accountable person, `author_participant_id` = who wrote it, an agent's row for an
  agent or service token; `via web|mcp`; body ≤ 4000, no control or bidi characters; `mentions` ≤ 20 member
  user ids, validated against `member`). Comments never touch the Markdown or the Y.Doc. `store.ts` is the
  only reader/writer and checks no permissions. Who, on HTTP (`GET/POST /api/notes/:docId/comments`,
  `POST /api/comments/threads/:id/replies|resolve`, `PATCH|DELETE /api/comments/:id`): anyone who can READ the
  note (`effectivePermission` not `none`) reads, opens threads and replies, view-only readers included;
  resolve/reopen = the thread's starter (a person, never the minter of the agent that opened it), `edit` on the note, or an owner/admin (403 `cannot_resolve`); edit =
  the human author only, never the minter of an agent's token; delete = the author or an owner/admin, and
  deleting the opening comment deletes the thread (403 `not_author`). Every check is against the note's
  CURRENT access, so losing the note loses its comments. Every write answers with the full thread list
  (`canComment`, per thread `canResolve`, per comment `canEdit`/`canDelete`). MCP (`comments/mcp.ts`):
  `list_comments`, `add_comment` (an optional `quote` must be found in the note's live text exactly once, or
  once after `prefix`/`suffix`, else `quote_not_found`/`quote_ambiguous`; the server stores the context it
  found), `reply_comment`, `resolve_comment`, each gated like `read_note` (`mcpDocPermission` +
  `mcpReadEgress`, and freshness governance: `hidden` refuses a stale note `stale_hidden`;
  `approved_text_flag` withholds its quotes and refuses a `quote`, `quote_withheld`; `list_comments` is
  read-budgeted) and every write also through `mcpWriteCheck` with the note's folder, so service-token
  approval and run taint apply as to an edit. Agents see names, never user ids. Each write publishes a
  doc-scoped `comments` pubsub frame (`PS_COMMENTS`, `vault-channel.ts publishCommentsChanged`), which the
  vault channel forwards as `{t:"comments", docId}` only to sockets whose readable set holds the doc. Proofs:
  `tests/comments.test.ts`, `tests/vault-channel.test.ts`.
- `system/` + `http/routes/system.ts` — **System health, problems and the admin audit log** (migration
  056; the web's Settings > System is its client, picked option B "one System row with tabs"). Logging:
  `system/boot.ts` is `index.ts`'s first import and installs a console bridge (`log.ts`), so every
  `console.*` becomes one JSON line (`LOG_FORMAT`, `LOG_LEVEL`) with an `area` read off a leading
  `[tag]`, scrubbed by `redact.ts` (secret-named keys, URL passwords, bearer values, `mcp_/svc_/scim_/nmx_`
  tokens, JWTs, long key-like runs) before it is written. Warns and errors also feed `problems.ts`: grouped
  in memory by `fingerprintOf` (level + area + `messageShape`, which blanks ids, numbers, emails and quoted
  values), flushed every 5 s into `system_problems` / `system_problem_days`. Crashes: each process writes a
  `system_runs` row and a 60 s heartbeat; a run that went quiet with no clean stop is claimed once
  (`detectCrashedRuns`, `checked`) and becomes a `crash` problem, "probably ran out of memory" when its
  last sample was past 85 % of its memory limit; `uncaughtException`/`unhandledRejection` record a crash and
  exit. A crashed run is claimed and its problem stored in ONE transaction; CPU cores keep a fractional quota; a
  `METRICS_TOKEN` under 16 characters is ignored. `stats.ts` samples CPU (cgroup-aware), memory (cgroup limit, else total), heap, event-loop delay and
  storage (`pg_database_size`, blobs, CRDT history) every `SYSTEM_SAMPLE_MINUTES` into `system_samples`;
  `forecast` is the pure growth / "fills in N days" rule, which needs `STORAGE_LIMIT_GB` (the app cannot see
  the database disk). `overview.ts` turns it into status healthy | attention | trouble with plain-word
  reasons; `hints.ts` gives each problem a title, what it means and what to do. **Who**: `access.ts
  systemAccess` — owner/admin of the workspace; SERVER-wide data (overview, problems, log download,
  monitoring, metrics tokens, alerts) also needs `serverWide`: the VERIFIED email in `SYSTEM_ADMIN_EMAILS`, or with
  that unset a server holding exactly one workspace, so one tenant's admin never sees a shared server.
  Routes under `/api/orgs/:orgId/system/`: `access`, `overview?days`, `problems?days&level`,
  `problems/:id` (+ `support`, scrubbed, no emails), `log` (this instance's last 2000 lines as NDJSON),
  `audit?days&area&actor&before` + `audit.csv` (formula-safe), `monitoring`, `metrics-tokens` (POST mints
  an `nmx_` token, plaintext once, sha256 stored; DELETE revokes), `alerts` (GET/PUT: one storage and one
  crash email a day at most, `alerts.ts checkAlerts` after each sample). `GET /metrics` (Prometheus text;
  `METRICS_TOKEN` or a minted token, else 401) covers uptime, CPU, memory, heap, event loop, storage, live
  connections, search backlog, HTTP requests by status class with a duration histogram, and problems by
  level and area. **Admin audit log** (`system/audit.ts`, `admin_audit`): append-only (triggers refuse
  UPDATE, TRUNCATE and a DELETE of any row younger than 30 days; `ADMIN_AUDIT_RETENTION_DAYS` prunes older
  ones); `recordAdminAudit` never throws, and every row is one plain sentence (`describe.ts shareSummary`
  etc.; a resource inside someone's My notes is never named, `describe.ts inPersonalSpace`, and its id is dropped) with the actor (`user | agent | service | directory | system`). Written by member join / remove /
  leave / role / invitations / join code (`orgs.ts`, `auth.ts` hooks), shares and team access
  (`shares.ts`), managed spaces, the allowlist and service identities (`egress.ts`), SCIM tokens, stewards
  and Directory sync add / deactivate / reactivate / remove (`scim/service.ts`, actor "Directory sync"),
  agent tokens, review rules and page rules, public links, features and the System page's own changes. MCP:
  `get_system_health`, `list_system_problems`, `list_admin_audit` (`system/mcp.ts`, read-only; a person's
  token/OAuth with the role, or an agent token one minted that reaches every collection whole; never a
  service identity or the Ask). Known gaps: backups are outside the server and not shown; sign-in settings
  are env-only, so turning on SSO is not audited; the log download and request counters are per instance;
  page types, knowledge base settings, team placement and billing changes are not audited yet. Proofs:
  `tests/system-health.test.ts`, `tests/system-units.test.ts`.
- `index/` — `embedder.ts` is a dependency-free 256-dim hashed bag-of-words (works air-gapped;
  `OPENAI_API_KEY` swap noted but not wired), still what `note_index` and `search_notes` use. `indexer.ts` derives search + wikilink graph from Yjs state.
  **Passage index** (migration 062, #200): `@noam/contracts/chunks` is the pure chunker (heading
  sections, ≤ 500 estimated tokens with a ~50-token overlap, tables/code/math/HTML/blockquotes/`%%`
  never split, including a fence/math/table/quote nested in a list item (one that opens on the list
  marker or under `>` too, and a pipe table with no outer pipes), which also gets no overlap;
  literal `^x` inside code/math stays, nested ones included; inside an open fence only indentation and
  `>` are stripped to find its closer, so a literal `` - ``` `` line never closes it; a bare-pipe table in
  a list item runs until a blank line, a line less indented than the item's content (a sibling item, `|` or
  not) or a heading/fence/quote/rule (three of ONE character), so its `2. cell | x` and one-cell rows never
  start an item, CRLF notes included; packing counts the `\n\n` separators and the overlap;
  frontmatter → `type`/`tags` metadata, ids `b:<^id>` else `h:<hash>` of the in-page
  heading path + own text, so an edit elsewhere and a rename keep them). `index/chunks.ts` writes
  `note_chunks` per (doc_id, reading): `live` inside `indexDocOnce`'s transaction, `approved` from
  the newest `note_approvals` row (on every index and after the approvals POST; its title is the
  approved file name). A re-chunk is a diff: an unchanged `content_hash` keeps `embedding` /
  `embedder_id` (a new id whose hash another row of the reading had takes that row's, and so does a
  same-hash row with none), anything
  else NULLs them (nothing embeds yet, #201; no pgvector needed).
  `purgeNoteIndex` drops them, the FKs cascade. `index/chunk-backfill.ts` is the resumable backfill
  (`chunk_backfill` cursor per vault, batches of 50, a session advisory lock per vault, skips a note
  whose `note_chunk_state` is current without decoding it; `processed`/`total` are recounted from the
  live notes; boot runs `resumeChunkBackfills`, which also queues vaults with a stale reading
  (`staleNoteSql`: no current live state, chunks with no state row, or an approved state that is not
  the current approval or not under its approved file name), and a resume starts over when a stale note
  sits behind its cursor; a kick during a drain makes it drain again, and `draining` clears in the same
  step as that last check; a drain re-runs a vault it already finished that is `pending` again, so a
  requeue another instance made while this one still held the lock is never stranded), with
  `GET /api/orgs/:orgId/system/passage-index` (counts only) and `POST …/passage-index/backfill`
  (202, audited) for SERVER admins only (`systemAccess` `serverWide`, like the overview: the counts
  include My notes and item-Private pages). `index/chunk-search.ts searchChunks` is BM25 keyword search
  (length = `term_count`, the term occurrences, migration 063; `length(tsvector)` counts distinct lexemes)
  over the caller's candidate chunks only (`live` ids, `approved` = published-only ids,
  `approvedFirst`; an approved chunk counts only while its revision is the newest `note_approvals`
  row's, so a superseded or removed approval is never searched); `chunkReadingsFor` builds the two sets from the resolver's readable-set duals.
  Not wired to web/MCP/Ask yet (#202); the retrieval eval measures it as its fourth entry point.
  **Meaning search** (migration 064, #201; server only, the admin setup screen waits on picked mockups).
  `index/embedders/` is the async, batched contract (`AsyncEmbedder`: `id` = fingerprint
  `<adapter>:<model>:<dim>`, `dim`, `isExternal`, `embed(texts[])` → unit vectors, errors an
  `EmbedderError` with a fixed code, never upstream text; every element a finite JS number, the norm taken with
  max-abs scaling, a zero vector refused; one shared suite, `tests/embedder-contract.test.ts`)
  with three: `hashed.ts` (the bag-of-words as the offline test double, any size), `local.ts` (the built-in
  model, `@huggingface/transformers` on CPU inside the process, `Xenova/all-MiniLM-L6-v2` or
  `Xenova/bge-small-en-v1.5`, 384 dims, weights in `NOAM_EMBED_CACHE_DIR`, `NOAM_EMBED_OFFLINE=on` never
  downloads and reports `model_not_cached` (it sets transformers' global `env.allowRemoteModels = false` and uses
  the cache as `env.localModelPath`, since `local_files_only` alone still asks the hub); on-server, so no egress; refused with `local_model_unsupported`
  where the ONNX runtime has no build, i.e. musl/Alpine) and `openai.ts` (any OpenAI-compatible
  `/embeddings`: https in production unless `ALLOW_INSECURE_HTTP`, no URL credentials, no redirect followed,
  count/size/index checked; 429/5xx retryable, 401/403/4xx not; WHERE it connects is decided per request from
  every address the host resolves to (c-ares), and the socket is pinned to the checked address, so DNS
  rebinding cannot move it: link-local/metadata, unspecified and multicast in any spelling (IPv4-mapped too)
  always refused, loopback allowed outside production, private networks and production loopback only with
  `EMBEDDINGS_ALLOW_PRIVATE_NETWORKS=on`, a company's own inference server).
  `index/embedding-settings.ts` is `embedding_settings` (per org: `enabled`, `adapter` none | local | openai,
  model, base URL, the key AES-256-GCM with the org id as AAD and never returned (`hasApiKey`), `dim`,
  `fingerprint` (an endpoint's carries `@<hash of its normalized URL>`, since two endpoints can serve other
  weights under one name), `generation`, `reembed_required`, `vectors_purge_after`, `last_error` as a code):
  nothing embeds until an admin turns it on AND picks an adapter; a fingerprint change or a switch-on clears
  every vector of another embedder and queues its chunk; a stored key never follows a change of the base
  URL's origin or adapter (it is removed unless a new one is given); switching off keeps the vectors
  `EMBEDDINGS_PURGE_GRACE_HOURS` (168), on again before then keeps them, and on again after the deadline
  passed with no worker to purge deletes them and re-embeds. `index/embedding-worker.ts` is
  the worker (`EMBEDDINGS_WORKER`): a per-workspace lease in `embedding_jobs` (`FOR UPDATE SKIP LOCKED`,
  heartbeat, takeover after expiry), batches of `EMBEDDINGS_BATCH_SIZE` with a pause between, chunk state
  in `note_chunks.embedding_state` (pending | embedded | egress_blocked | failed, attempts, next retry,
  error code); each vector write AND each failure or egress mark is fenced, in the same statement, on an
  UNEXPIRED lease (judged by ONE `clock_timestamp()` reading per statement, never the transaction's `now()`, so a
  write that waited on a lock cannot pass on its start time, and a lease is judged only AFTER its job row is locked:
  Postgres never re-runs a WHERE after waiting on a row that was only locked; a chunk write locks its chunks SKIP
  LOCKED, then the job row FOR SHARE, then judges the lease; `renew` and `release` lock the job row first; a claim
  takes a lease that ran out while its insert waited; every transaction locks `embedding_settings` →
  `note_chunks` → `embedding_jobs` in that order, so none can wait on another in a cycle), the settings' generation and fingerprint, and the chunk's `content_hash` (a failure also on
  its attempt count), behind the settings row locked FOR SHARE (`fencedWrite`; a settings change holds it FOR
  UPDATE while it resets the chunks, so the two serialize, settings row first), and right before every embed
  call the worker re-reads all of it (`stillCurrent`), so switching off or to another embedder between batches
  sends no more page text to the old one. A batch is never bigger than the embedder's one request
  (`AsyncEmbedder.maxBatchSize`), so one check covers one request. Giving the workspace back (`release`) writes
  a backoff only while the lease is unexpired and the settings are of the same generation, so a stale 401
  never pushes back the run a settings change asked for; a size probe's failure is recorded against the
  generation that started it, never against settings changed during the probe. A base URL with any `?` or `#` is refused. A rate limit or outage backs the workspace off and the chunks retry with backoff up
  to `EMBEDDINGS_MAX_ATTEMPTS`; a wrong key, a model not cached or a refused endpoint is recorded once on the
  settings and leaves the chunks pending. A chunk the indexer is rewriting is no failure (#236): the batch
  read skips held chunks (`FOR UPDATE OF c SKIP LOCKED`, released with the statement), so their text is not sent
  while held, and a pass that finds only held chunks, or whose write lands nothing because the indexer took them
  during the call, gives the workspace back with a 2 s pause (outcome `contended`, `contendedPauseMs`) instead of
  re-claiming at once and re-sending the same text. The pause is no backoff step: a pass that embedded nothing
  leaves `backoff_count` and `last_error` as they were, one that embedded some chunks first resets them like any
  success. `release` times the next run from its post-lock `clock_timestamp()` reading and answers whether the
  lease was still held, so a lease that ran out while it waited is `lost_lease`, never `contended`. An EXTERNAL embedder is a `model:<name>` egress (`egressCheck`
  with the `system` principal, action `embed`, migration 064 widens `egress_audit`'s checks): a managed
  page whose spaces do not allow the model is never sent, its chunks are `egress_blocked` (keyword-only)
  with one refused audit row per group, and are looked at again only when the egress rules or the model
  change (`embedding_policy_key`, the md5 of a JSON array, so a space's `null` list is never `["*"]` or `[]`) or
  after 6 h. The key and every decision are read in ONE REPEATABLE READ snapshot, so the key is the rules that
  decided: a refusal is marked (and stamped) only while the rules still hash to it, and `stillCurrent` re-reads
  it, so an allowlist edit after the decision, or an edit and its undo around it, has the batch judged again
  instead of sending or blocking it on rules that no longer hold. Known gap: the key does not cover a page MOVING
  into a managed folder between the decision and the send. Vectors live ONCE, as JSONB in `note_chunks.embedding`;
  with pgvector (`index/vector-index.ts`, installed by migration 064 when it can be, else swallowed) each
  fingerprint gets a partial HNSW index on `(embedding::text)::halfvec(<dim>)` built CONCURRENTLY, one builder
  at a time (`pg_try_advisory_lock` per index, the others poll; a BLOCKING advisory wait would hold a snapshot
  the concurrent build waits for).
  `index/chunk-vector-search.ts searchChunkVectors` is readable-set-first like `searchChunks`, compares
  only chunks of the active fingerprint, and answers `off: <reason>` until the workspace is ready
  (`embedding-status.ts semanticBlocker`: disabled, no embedder, dimension unknown,
  `pgvector_unavailable`, `reembed_in_progress`), so a query never mixes models and keyword search runs alone
  meanwhile. Routes (`http/routes/embeddings.ts`, owner/admin; anonymous 401, outsider 404, member 403):
  `GET/PUT /api/orgs/:orgId/embeddings/settings` (PUT audited, area System; its answer and audit row are the
  settings read inside its own transaction, before COMMIT, so two PUTs at once never report each other's) and `GET …/embeddings/status`
  (counts and codes, never a vector, title, text or key); MCP `get_index_health` (`system/mcp.ts`, same
  gate as `list_admin_audit`). Vectors are deleted with the note (`purgeNoteIndex`) and the vault (FK).
  The retrieval eval's fifth entry point is vectors only over the chunks: the hashed stand-in in CI, and
  `RETRIEVAL_EVAL_CHUNK_EMBEDDER=local|openai` must beat keyword chunks on the paraphrase questions.
  Vector search is EXACT over the readable candidates (a MATERIALIZED CTE keeps the planner from an HNSW
  scan, which takes its `ef_search` nearest chunks of the whole fingerprint first and filters after, so
  readable chunks went missing at random). Known gaps: the default server image is Alpine, where the built-in
  model cannot run (refused up front); vector search is not wired to web/MCP/Ask (#202), and the HNSW index is
  built but not used for search yet; an old fingerprint's index is not dropped; a settings change landing in
  the milliseconds between `stillCurrent` and the embed call still sends that one batch. Proofs:
  `tests/embeddings.test.ts`, `tests/embedder-contract.test.ts`.
- `db/migrate.ts` — plain SQL in `migrations/*.sql`, applied in filename order, tracked in `_migrations`.

**Postgres tables** — Better Auth (`user`, `session`, `account`, `organization`, `member`, `invitation`;
camelCase quoted, migration 001), app tables (all ids `TEXT`, migration 002+): `vaults`, `folders`, `notes`
(id==doc_id, soft-delete via `deleted_at`), `files` (id==doc_id), `shares`, `doc_updates`, `doc_snapshots`,
`blobs`, `org_join_codes`, `note_index`, `note_links`, `mcp_tokens`, `public_links` (one plaintext
token per note; revoke = DELETE), `note_approvals` (append-only; newest row per `doc_id` is the current
approval), `groups` / `group_members` / `group_stewards` (migration 030; `shares.principal_type` is
`user` | `org` | `group` | `agent` (041)), `scim_tokens` (sha256 only), `scim_users` (per-org SCIM view of a user; migration 031 adds
`created_account`, `deactivated_role`, `orgs_at_deactivation`), `managed_folders`, `egress_allowlist`,
`service_identities` / `service_identity_folders` / `service_tokens` (sha256 only), `egress_taint`,
`egress_audit` (append-only; migration 033), the `factory_*` tables (migration 034, see
`factory/` above; `factory_triggers` + `factory_requests.trigger_id`, migration 036), `governance_policies` / `governance_folder_rules` / `note_freshness` /
`note_reviews` (migration 035; `note_reviews` is append-only), `governance_type_rules` / `page_verification` / `note_lifecycle` (migration 043), and `feature_presets` / `feature_settings` / `feature_group_presets` /
`feature_audiences` / `feature_user_overrides` / `feature_opt_in_policy` / `feature_user_choices` /
`sidebar_prefs` / `personal_spaces` (migration 037), `ask_audit` (migration 038, append-only), and `org_home` (migration 039; one row per org, the Home page's banner, links, Featured pages and News posts since 049), and `sources` / `source_items` / `source_runs` (migration 040; connected sources, see `sources/` above; the token is encrypted in `sources.secret_enc`). `comment_threads` / `comments` (migration 044; inline comments, see `comments/` above). `note_reads` / `note_read_texts` (migration 045; per-person last read of a note and the texts those reads saw, see the Ask's "What changed since I last read it" above). `knowledge_base_settings` / `knowledge_base_type_rules` (migration 047; a knowledge base's settings, see `knowledge/base-settings*.ts` above). `knowledge_bases` (migration 046; one marked folder per space, see `knowledge/` above). Migration 048 adds `scim_users.manager_ref` and `groups.parent_group_id` / `parent_override` / `lead_user_id` / `lead_override` (the team tree). `user_helper_prefs` (migration 050; one row per user, how their Ask mascot looks and talks, see the Ask's Your helper above; it also adds `ask_audit.style`). `saved_filters` (migration 052; a person's own saved filters per vault, see **Saved filters** above). `page_types` (migration 053; the types a workspace set up, each with its properties, see **Page types** above). `inbox_dismissals` (migration 054; a person's "leave it without a type" per page, see **The Inbox's To sort** above). `page_view_days` / `page_feedback` (migration 055; page views per person per day and helpful votes, see `analytics/` above). `system_runs` / `system_samples` / `system_problems` / `system_problem_days` / `system_tokens` / `system_settings` / `admin_audit` (migration 056; System health and the append-only admin audit log, see `system/` above). Migration 041 adds no table: `shares.principal_type` gains `agent`, plus `notes.created_participant`, `factories.run_as_participant_id`, `factory_drafts.run_as_participant_id` and the agent-deactivation trigger. `org_ai_settings` (migration 058; whose AI people can use and the Ask key, see **Workspace AI settings** above). `space_admins` (migration 060; the admins a team space's admins added, see `spaces/admins*.ts` above). `space_rename_review` (migration 059; whether a space sends renames of verified pages to review, plus `note_lifecycle.renamed_from` / `renamed_by` / `renamed_at`, see **Rename review** above). `knowledge_base_section_reviewers` (migration 061; reviewers per knowledge base section, plus `knowledge_base_settings.also_notify` and `note_freshness.watchers`, see **Reviewers by section** above). `note_chunks` / `note_chunk_state` / `chunk_backfill` (migration 062; the passage index, see `index/` above; migration 063 adds `note_chunks.term_count`). `embedding_settings` / `embedding_jobs` (migration 064; meaning search's per-workspace embedder choice and the worker's lease, plus `note_chunks.embedding_state` and its retry columns, see **Meaning search** above).

## Server env vars (`app/apps/server/.env`)
`DATABASE_URL` (Docker host port **5439**→5432) · `JWT_SECRET` (Better Auth crypto **and** sync JWTs —
change in prod) · `BETTER_AUTH_URL` (https required under `NODE_ENV=production` off loopback, or startup fails;
`ALLOW_INSECURE_HTTP=on` overrides; an https address also turns on HSTS, `src/http/transport-security.ts`,
`docs/SECURITY.md`) · `PORT` (3010) · `HOCUSPOCUS_PORT` (3011) · `SYNC_TOKEN_TTL_SECONDS`
(600) · `COMPACTION_THRESHOLD` (50) · `CORS_ORIGINS` (optional) · `OPENAI_API_KEY` (optional) ·
`EMAIL_FROM` + `SMTP_URL` | `RESEND_API_KEY` (optional; turns on password reset, sign-up verification
and invitation emails — `src/email/mailer.ts`; unset ⇒ none offered, like Google OAuth) ·
`EGRESS_RUN_WINDOW_MINUTES` (30; MCP run taint window) · `ACTIVITY_AGENT_WINDOW_MINUTES` (15) ·
`OIDC_ISSUER` + `OIDC_CLIENT_ID` + `OIDC_CLIENT_SECRET` (optional, all or none; workforce SSO) with
`OIDC_DISPLAY_NAME`, `OIDC_SCOPES` (default `openid email profile`), `OIDC_JIT` (default false) and
`OIDC_LINK_UNVERIFIED` (`reclaim` default | `refuse`) ·
`FACTORY_WORKER` (`on`|`off`, default on; keep it on for at least one instance, or nothing runs requests
or sweeps pending publications) · `FACTORY_LEASE_SECONDS` (120) · `FACTORY_POLL_MS` (2000) ·
`FACTORY_MAX_ATTEMPTS` (3) · `FACTORY_TRIGGER_POLL_SECONDS` (30; 0 = off) ·
`AGENT_PRESENCE_ENABLED` (`on`|`off`, default off; presence frames for agent writes, off until the
agent presence UI is picked) ·
`FRESHNESS_SWEEP_MINUTES` (60; 0 = off) ·
`ASK_ANTHROPIC_API_KEY` (optional; unset ⇒ the web Ask is off, 503) · `ASK_MODEL` (`claude-sonnet-5-5`) ·
`ASK_REQUESTS_PER_MINUTE` (10) · `ASK_MAX_QUESTION_CHARS` (4000) · `ASK_MAX_CONTEXT_CHARS` (48000) · `EXPORT_RENDER_TIMEOUT_MS` (60000) · `SOURCES_POLL_SECONDS` (300; 0 = off) ·
`SOURCES_ALLOW_PRIVATE_NETWORKS` (off) · `SOURCES_UPLOAD_MAX_MB` (50) · `SOURCES_MAX_ITEMS` (5000) ·
`SOURCES_SECRET_KEY` (optional; else `JWT_SECRET`) · `SOURCES_EXPORT_MAX_UNZIPPED_MB` (100) ·
`SOURCES_EXPORT_MAX_ENTRIES` (20000) · `LOG_FORMAT` (`json` | `pretty`) · `LOG_LEVEL` (info) ·
`METRICS_TOKEN` (optional) · `SYSTEM_ADMIN_EMAILS` (optional) · `STORAGE_LIMIT_GB` (optional) ·
`SYSTEM_SAMPLE_MINUTES` (5) · `SYSTEM_SAMPLE_RETENTION_DAYS` (90) · `SYSTEM_PROBLEM_RETENTION_DAYS` (90) ·
`ADMIN_AUDIT_RETENTION_DAYS` (365) · `EMBEDDINGS_WORKER` (on) · `EMBEDDINGS_POLL_MS` (5000) ·
`EMBEDDINGS_BATCH_SIZE` (32) · `EMBEDDINGS_BATCH_PAUSE_MS` (250) · `EMBEDDINGS_LEASE_SECONDS` (120) ·
`EMBEDDINGS_MAX_ATTEMPTS` (5) · `EMBEDDINGS_PURGE_GRACE_HOURS` (168) · `EMBEDDINGS_PGVECTOR` (on) ·
`EMBEDDINGS_ALLOW_PRIVATE_NETWORKS` (off) ·
`NOAM_EMBED_CACHE_DIR` (optional) · `NOAM_EMBED_OFFLINE` (off).

## Conventions & gotchas

- **`doc_id` is identity.** Never resolve or store a note by path across layers.
- **Top-level folders are admin-only** (the spaces rule: company, team and personal are the only
  spaces, and only owners/admins add a shared one). `POST /api/folders` at the root and a `PATCH` that
  moves a folder to the root answer 403 `root_folder_admin_only` to a member (after the write gate and
  the frozen root; adopting an existing root folder still works), and MCP `create_folder`/`move_folder`
  at the root refuse the same way. Members create folders inside any folder they can edit; My notes is
  made by the server. The desktop toasts the refusal once per path, like `root_frozen`.
- **`rel_path` and `folder_id` must agree.** A note/file/folder's location is stored twice; the server
  derives or validates the parent from the path on every create and move
  (`registry/tree-ops.ts` `resolveParentFolder` / `planNoteMove` / `planFolderMove`; mismatch → 400
  `path_folder_mismatch`) and the root-freeze latch judges the *resolved* parent. Migration 022 repaired
  the drift that let a phantom root folder appear (2026-08-27).
- **`.context/` is sacred and hidden** — never walk, sync, or index it. It holds `index.sqlite`, the CRDT
  store, and `config.json` (server vault id + doc-id map; travels with the vault).
- **Reuse patterns, not code.** We study OSS references (Noteriv, Relay, Hocuspocus, Better Auth) but write
  our own implementation.
- **Debounce timings are load-bearing:** watcher/ingest ~150ms, egest ~300ms. Changing them affects the
  echo-loop and convergence tests.
- **IDs are `TEXT`, not `UUID`** server-side (Better Auth emits TEXT; lets `shares.resource_id` reference a
  folder or a file, and lets clients supply stable doc_ids).
- **Intentional spec deviations** (documented in-code): `index.rs` uses a *self-contained* FTS5 table (not
  the spec's contentless one) because `snippet()` needs content; `SearchPanel` renders the Rust FTS snippet
  via `dangerouslySetInnerHTML`, relying on Rust emitting only sanitized `<mark>` tags.
- Product identifier: `com.noam.app`; Tauri `productName` is "Noam".
- **Terminology — "Workspace" on screen, `vault` in code (2026-11-26).** *Workspace* is the single
  user-facing name for the unified entity (Local / Synced / Remote states): UI copy, toasts, emails, the
  server's human-readable error text, the public README and the in-app Ask prompts all say "workspace"
  (capitalised only where a label is title-like, e.g. "Workspace settings"). People already know the word
  from Notion, Slack and Confluence; "vault" read as jargon. **Everything a machine reads keeps `vault`:**
  identifiers (`vaultId`, `refreshVault`), routes (`/api/vaults/...`, `/vault-sync`), tables and columns
  (`vaults`, `vault_id`), grant values (`resource_type = 'vault'`), doc names (`vault:<id>/note:<id>`),
  error codes (`vault_limit_reached`, `same_vault`), CSS classes (`web-vault-*`), log tags (`[vault]`),
  the env var `FREE_MAX_VAULTS`, the on-disk default folder `Noam Vaults`, Rust error strings, and the
  **whole MCP surface** (tool names like `list_vaults`, their descriptions and `vaultId` params, since
  agents depend on them; renaming those is an open product question). The word "Obsidian vault" stays
  where the UI talks about Obsidian. Under the hood the two internal things are still 1:1: (1) the
  **user-facing workspace = the Better Auth `organization`** (data key `organizationId`), and (2) the
  **note collection = the Postgres `vaults` table row** (`vaultId`). History: an earlier pre-launch
  rename went the other way (workspace→vault, migration 013 rewrote `resource_type = 'workspace'` →
  `'vault'`); that wire/DB naming is deliberately left alone. When you add copy, write "workspace"; when
  you add a wire name, keep `vault`. Client code must never compare against server wording (map the
  `code` instead); the one legacy compare in `web/billingModel.ts` accepts both spellings.
- **Terminology — "Automations" on screen, `factory` in code (2026-11-26).** The repeatable jobs that
  draft a page from source notes for review (the server's `factory/`) are called *Automations* everywhere a
  person reads them: the sidebar section, the Features label, the review page and the server's
  human-readable error text on the HTTP routes. Everything a machine reads keeps `factory`: identifiers,
  routes (`/api/factories`), tables, the `factories_section` feature id, error codes, CSS classes
  (`web-factory-*`), log tags, and the whole MCP surface (`list_factories`, `submit_factory_request`,
  `get_factory_request` and their descriptions and errors). "Agents" was not used because the sidebar
  already has an Agents section for agent participants.
- **Terminology — "Verification" on screen, `governance` in code (2026-11-30).** The settings page for
  review rules (intervals, who verifies, stale rules, the Needs review feed) is *Verification* in the
  Settings nav, its heading and every message that names it ("Verification isn't on for this
  workspace"), matching the Verified badge people already see on pages. "Governance" and "curated" are
  never user-facing words. Everything a machine reads keeps `governance`: the `governance` tab id and
  `/settings/governance` route, `/api/orgs/:orgId/governance`, tables, the `governance_off` code, CSS
  classes (`web-gov-*`) and identifiers.

## Build state (see `docs/STATUS.md`)

Phases 0–3 are complete and wired end-to-end: local Obsidian-lite → local CRDT bridge → sync server
(multi-device) → team collaboration (orgs, folder ACL, presence, attachments) — plus MCP, locks, join
codes, semantic search, and a graph view. Deferred to Phase 4: structural WYSIWYG CRDT, richer vector
search, AI-as-CRDT-peer, at-rest encryption, OAuth, and an iOS app.

<!-- factory-init: review-budget -->
## Factory review protocol

Run `factory review` (`python3 factory/core/cli.py review` in the skills checkout).
Use one PR or work order per budget; carry its identity across worktrees.
The defaults are two fix rounds and max(1.5× first diff, first +100) added lines.
A recorded override adds one fix round at most.
Only a P0 or a P1 on a changed line is fix work; P2 and P3 go in the PR body, not issues.
At the round cap, review passes a PR whose open findings are P1s with no security angle
and files one follow-up (none when the PR fixes a follow-up). A P0 or security finding
goes to the owner. A redo of the same issue keeps the rounds already spent.
Review must cover the exact head. One reviewer blocks per round; after a fix round,
review only confirms those fixes and any new P0 or P1 on the lines the fix changed.
The pre-push gate runs lint, types and the tests that cover the change. The full suite
runs on clean main (`factory health`), which keeps one "main is red" issue;
a red main is fixed there and never blocks a push.
Use an independent reviewer and report blockers; do not bypass the gate.
Merge only with `factory merge` (`python3 factory/core/cli.py merge` in the skills checkout):
it refuses a PR without `factory/reviewed` on its exact head.

## Factory build protocol

Before the first edit, name the owning module, an example in this repo to follow,
what must not change, and the cheapest check that proves the change.
A bug starts with a repro. A small fix needs no plan beyond that one line.

## Factory test protocol

Extend or replace an existing test before you add one. A new test says what would
slip through without it. A bug's test fails on the old behavior and passes after the fix.
No test per review finding, no test count to hit and no coverage target.

## Factory verify protocol

While you edit, run the checks that cover what you changed, not the whole suite.
A UI change needs evidence from the real app. Shared UI also gets a phone-width check,
and a bug that shows on one device is checked on that device.
Widen the checks for auth, migrations, shared infrastructure, or when the impact is unclear.
A run stops only what it started: a service that was already up stays up.
<!-- /factory-init: review-budget -->
