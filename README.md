<div align="center">

<img alt="Noam. Team knowledge. Still your files. Peekaboo waves in the corner." src="docs/assets/readme-hero.webp">

# noam

### A self-hosted knowledge base that people and AI agents can both trust.

Pages are plain Markdown. Every read, from the browser, the built-in Ask or an outside agent over MCP, goes through the same access rules. Ask answers from the approved version first, and agents can ask for it directly. Run it on your Mac alone, or on a server you host for your whole team.

[Download for macOS](https://github.com/jwm-axoni/noam-releases/releases/latest) · [Website](https://noamapp.io) · [Self-hosting](docs/PRODUCTION-CHECKLIST.md) · [Contributing](CONTRIBUTING.md)

</div>

## Why Noam

Most wikis were built for people browsing pages. Agents need something else: a way to find the right page, know whether it is current, read only what the person they act for may read, and change one paragraph without rewriting the whole page. Noam is built around that.

- **Permission-checked retrieval.** Search, Ask and MCP narrow to the pages the caller can read before anything is scored. An agent can't search its way into a page it couldn't open.
- **Approved text first.** A verified page keeps its approved text alongside the live draft. Ask answers from the approved version, and agents can ask for it directly.
- **Freshness you can see.** With verification on, pages carry a review state (verified, in review, due, overdue, stale, never approved, retired), and agents get that state on reads and search hits.
- **Small, safe edits.** Agents edit by exact anchors or blocks and can pass the revision they read, so a stale write fails instead of overwriting newer work.

## Documentation

- [Use Noam](docs/USER-GUIDE.md) for Home, team spaces, verification, page relationships, and Ask.
- [Install the Mac app](#install) or follow the [production checklist](docs/PRODUCTION-CHECKLIST.md) to run your own server.
- [Review security](docs/SECURITY-REVIEW.md) and [look up server settings](docs/SERVER-SETTINGS.md).
- [Browse the documentation](docs/Noam.md) for architecture, tasks, and advanced workflows.

## Where knowledge lives

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-architecture-dark.svg">
  <img alt="People, Ask and agents over MCP reach one Noam server, which checks every request with one permission resolver. Postgres holds page content, a derived search index and link graph, approved text and review state." src="docs/assets/readme-architecture-light.svg">
</picture>

- **Content.** Each page is a Yjs document holding its raw Markdown. Edits travel as CRDT operations, so a person typing and an agent rewriting a paragraph merge instead of clobbering each other. On a Mac the `.md` file on disk stays the durable copy.
- **Index and graph.** The server derives a search index (title, text and a Postgres full-text column), the `[[wikilink]]` graph with backlinks, and page properties and relationships from the synced content. All of it can be rebuilt. The Mac app keeps its own SQLite FTS5 index.
- **Approved text.** Each approval is an append-only row holding the exact Markdown that was approved and its revision hash. Pruning old versions never touches it.
- **Identity.** A page is keyed by a stable id shared by the file, the CRDT, the index and the database, so renames and moves never fork it and links keep resolving.

## How a question gets answered

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-retrieval-dark.svg">
  <img alt="Five steps: narrow to readable pages, apply workspace rules, match, read approved text, answer with sources. Known gap: matching is keyword based, with no embedding model or vector index yet." src="docs/assets/readme-retrieval-light.svg">
</picture>

1. **Readable set first.** Grants, private spaces, knowledge base rules and an agent's scope decide which pages exist for this caller. Nothing outside that set is scored or counted.
2. **Workspace rules.** A workspace can hide stale pages from AI or serve their approved text instead. Retired pages drop out of Ask and agent search (the web search box still finds them, since a person is reading). Pages in a managed space reach Ask and company service identities only through models on the workspace's allowlist.
3. **Match.** `search_notes` ranks by keywords over title and text. `query_knowledge` filters by declared page properties and walks declared relationships up to four hops. The web search box uses Postgres full-text search.
4. **Read.** Ask reads each hit's approved text when it has one, and a draft never stands in for it. MCP's `read_note` returns the live text with its approval status and freshness, and `read_approved_note` returns the approved text.
5. **Answer.** Ask cites its sources with their revisions. Any edit it suggests stays a suggestion until a person applies it, and it applies only while the page is still at that revision.

**Known gaps.** Matching is keyword based today. The server's word vectors are hashed word counts, not a language model's embeddings, so a search for "PTO" won't find a page that only says "vacation". There's no embedding model, vector index or chunking yet, and Ask sends each retrieved page's first 12,000 characters as context. The embedder is pluggable (`index/embedder.ts`), so real embeddings can be added without changing the permission or approval steps.

## Agents over MCP

Point an MCP client at `https://<your-server>/api/mcp`. The server exposes 68 tools, and every one checks the same grants as the UI. Company service identities get their own scoped grants on top.

| Family | Tools (examples) | What matters |
| --- | --- | --- |
| Find | `search_notes`, `query_knowledge`, `list_notes`, `list_relationships`, `list_knowledge_base` | Results come only from the caller's readable set. Search and query hits carry freshness when verification is on. |
| Read | `read_note`, `read_approved_note`, `list_blocks` | Reads return a revision hash and the page's approval status. |
| Edit | `edit_note`, `edit_block`, `anchor_block`, `append_note`, `update_note`, `create_note`, `move_note` | Exact-anchor and block edits. Pass `expectedRevision` and a stale write fails. `append_note` takes an idempotency key that stops a quick retry from appending twice (best effort: the server holds keys in memory, so a restart forgets them). |
| Review | `submit_for_review`, `list_comments`, `add_comment` | Agents can submit knowledge base drafts for review and comment on pages. They never verify a page. |
| Structure | `set_page_property`, `add_relationship`, `file_page`, `create_database` | Property and relationship changes are minimal frontmatter edits, so they land in the Markdown like typing. |

A verified page (outside knowledge bases and My notes, which have their own review flow) refuses agent writes unless the call passes `editVerified: true`, and a real change sends the page back to review.

**Who an agent acts as.** A personal tool signs in as its person and can do what that person can. A company agent gets its own scoped identity (agent tokens or a service identity) with its own grants, and admins can turn off personal tools without touching company agents. Every tool call is written to an audit log, and anything sent to a model from a managed space is recorded too.

A local agent on your Mac doesn't need MCP at all. Give it the folder, and the file watcher carries its edits into the live document like any other editor's.

### Ask with Peekaboo

Peekaboo is the face of Ask, the built-in assistant. Company Ask follows the five steps above with the server's or the workspace's Anthropic key. On a connected Mac, when the workspace allows personal AI, a signed-in Claude Code or Codex can answer questions about the open page instead. Customizing Peekaboo (name, color, tone) never changes what it can read. Hosting Noam doesn't host the model: company Ask sends the selected context to Anthropic.

## How a page stays trustworthy

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-verification-dark.svg">
  <img alt="Draft, submit, in review, approve, verified, then due, overdue or stale as time passes. Editing a verified page sends it back to review; still accurate or a new approval verifies it again; retired pages leave search and Ask." src="docs/assets/readme-verification-light.svg">
</picture>

- **Rules per workspace, folder, type or page.** Choose recurring checks every N days or approval for every edit, and who reviews. Admins set this in **Settings → Verification**, with no config files.
- **A sweep that catches drift.** It flags pages that are overdue, untouched for too long, or edited well past their last approval, and sends them to the reviewer's Inbox.
- **No self sign-off.** Someone who edits a verified page can't approve their own change, unless they're a workspace owner or admin.
- **Knowledge bases.** Each space can have a knowledge base where readers see only the published (approved) version and the draft stays with its writers and reviewers.

## Working as a team

![The To approve tab in the Inbox beside the draft Expense reimbursement policy](docs/assets/readme-connected-review.webp)

*The review Inbox in a connected workspace.*

Connect to a Noam server and teammates edit together live in the browser or the Mac app. Pages sit in team spaces with view and edit grants, can carry properties and relationships, and can be browsed as lists, tables and boards. Home holds featured pages and news, and the Inbox shows what's waiting on you.

## On your Mac, without a server

Open any folder of Markdown files. No account is needed. Your notes stay ordinary `.md` files you can open in another editor, track with Git or script against. The local app adds search, backlinks, Obsidian-style tasks, a calendar of daily notes, Kanban boards and command workflows, all stored as plain Markdown.

## Privacy and hosting

- **You run the server.** A connected workspace stores its data on the server you choose. Sync is not end-to-end encrypted: the server can rebuild page content. See the [deployment guide](docs/DEPLOY.md) for TLS and backups.
- **Ask is optional.** Company Ask sends selected context to Anthropic. A personal CLI sends context to its own provider under that tool's settings.
- **Local mode is offline.** Editing, search and indexing run on your Mac. By default the app checks GitHub for updates without sending note content, and you can turn that off in Settings.

## Release and source status

Noam is in active development. [Signed Apple Silicon builds](https://github.com/jwm-axoni/noam-releases/releases) and the server source ship separately, and new connected features can need a server update. The current macOS download opens the local workspace until you connect a server. Check [build status](docs/STATUS.md) and the [changelog](CHANGELOG.md) for what your version includes.

## Install

### macOS (recommended)

**[Download the latest Noam for macOS](https://github.com/jwm-axoni/noam-releases/releases/latest)** (the `.dmg` under Assets). Open it and drag **Noam** to **Applications**. (Or grab any version from [Releases](https://github.com/jwm-axoni/noam-releases/releases).) Builds are Developer ID-signed and notarized by Apple, so the app opens normally.

- **Apple Silicon only.** Intel Macs are not supported yet.
- Version 0.1.60 and later check for updates and show an **Install & Restart** prompt. Version 0.1.59 needs a one-time manual download of the new app.

## Build from source

For contributors. Everything below builds the app and local server from the repo.

### Requirements

- Node.js 22 or newer
- Corepack and the pinned pnpm version
- Rust and Cargo from [rustup](https://rustup.rs)
- Docker for the local Postgres server

### Install

```bash
git clone https://github.com/jwm-axoni/noam.git
cd noam/app
corepack enable
pnpm install
```

### Start the local server

```bash
cd apps/server
cp .env.example .env
pnpm run db:up
pnpm run migrate
pnpm run dev
```

The HTTP API and sync WebSocket run on port `3010`; sync uses `/sync`.

### Start the desktop app

In a second terminal:

```bash
cd noam/app
pnpm run dev:desktop
```

Open any folder of Markdown files and start writing.

## Run your own server

Use the [production checklist](docs/PRODUCTION-CHECKLIST.md) to start the web app, API, and PostgreSQL with Docker Compose. It covers HTTPS, first-run checks, and backup recovery. See [server settings](docs/SERVER-SETTINGS.md) for optional services and limits, or the [Compose guide](deploy/compose/README.md) for more on operating the stack.

## Technology

| Layer | Choice | Responsibility |
| :--- | :--- | :--- |
| Live state | Yjs `Y.Text` | Merges concurrent changes to the raw Markdown as operations |
| Sync | Hocuspocus + WebSocket | Authenticated document sync and awareness |
| Server data | Postgres | Yjs updates, approvals, review state, accounts, grants |
| Server search | Postgres full-text + derived link graph | Keyword search, backlinks, properties and relationships |
| Agent access | Model Context Protocol | Permission-checked reads and revision-checked writes |
| Identity | Better Auth | Accounts, sessions, workspaces, invitations, SSO |
| Desktop shell | Tauri v2 + Rust | Filesystem access, file watching, atomic writes, packaging |
| Local index | SQLite FTS5 | Local search, backlinks, tags and note identity |
| Interface | React + TypeScript + Vite, CodeMirror 6 | Browser and Mac interface; the editor works on raw Markdown |

See the [architecture specs](docs/specs/00-architecture-overview.md) for how the desktop bridge, server sync and file model fit together.

## Repository map

```text
app/
├── apps/desktop/   Tauri desktop app: Rust core and React interface
└── apps/server/    Node/TypeScript API, sync, auth, permissions, and MCP
deploy/             Docker and Compose deployment assets
docs/               Product notes, architecture specs, status, and operations
```

## Contributing

Read the [contribution guide](CONTRIBUTING.md) before proposing a change.
Agree with a maintainer before submitting code or documentation. For an overview
of the codebase, start with the [architecture notes](docs/specs/00-architecture-overview.md).

Security reports belong in [SECURITY.md](SECURITY.md), not a public issue.

## License

Noam is licensed under the [Apache License 2.0](LICENSE). It is based on
[Baalda](https://github.com/naveedharri/baalda) by Naveed Harri, also under
Apache-2.0; see [NOTICE](NOTICE) for the required attribution. "Baalda" and
"Context" are trademarks of that project, used here only to describe origin.
