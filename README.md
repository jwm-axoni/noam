<div align="center">

<img alt="Noam. Team knowledge. Still your files." src="docs/assets/readme-hero.webp">

# noam

### A Markdown workspace for you, your team, and your AI.

Open a folder on your Mac and work in plain Markdown. Connect to a Noam server you run when your team needs shared spaces, live editing, and a knowledge base with review and approval.

[Download for macOS](https://github.com/jwm-axoni/noam-releases/releases/latest) · [Website](https://noamapp.io) · [Self-hosting](docs/DEPLOY.md) · [Contributing](CONTRIBUTING.md)

</div>

## Choose how to use Noam

| | Local on your Mac | Connected to a Noam server |
| --- | --- | --- |
| **Start** | Open an existing Markdown folder. No account or server required. | Deploy your own server and sign in to a workspace. |
| **Write and organize** | Edit notes, search, follow backlinks, and use tasks, calendars, and boards. | Edit together live, organize pages into spaces, and browse views such as lists, tables, and boards. |
| **Control what gets shared** | Your files stay in the folder you choose. | Set view and edit access, assign reviewers, and publish verified versions. |
| **Work with AI** | Give a local agent access to files you choose. | Configure Ask to answer from accessible pages, or give a remote client scoped access through MCP. |

The current macOS download opens the classic local workspace if you haven't connected a server. The screenshots show a sample connected workspace built from source. See the [release notes](https://github.com/jwm-axoni/noam-releases/releases/latest) for the installer, and [build status](docs/STATUS.md) for what's in source.

![Studio North Home with featured pages, team news, and quick links](docs/assets/readme-connected-home.webp)

*Connected workspace Home in the browser.*

## A knowledge base your team can trust

A teammate shouldn't have to guess whether they're reading a draft or the current policy. Keep pages in team spaces, route edits to reviewers, and publish a verified version when the changes are ready. The review Inbox shows what's waiting for you.

![The To approve tab in the Inbox beside the draft Expense reimbursement policy](docs/assets/readme-connected-review.webp)

*Connected workspace Inbox with a policy awaiting approval.*

Use page properties and named relationships to connect policies, projects, and decisions. Browse project pages in a list, table, or board without moving each item to a separate copy.

![The Expense reimbursement policy's Properties panel linking to Benefits overview, Budget owners, and related pages](docs/assets/readme-connected-relationships.webp)

*Connected workspace relationships in the Properties panel.*

## Ask from the workspace

When Ask is configured, you can start from Home or an open page. Answers cite pages you can access and prefer the approved text when it's available to you. AI suggestions can be reviewed before they change the page. The current source also supports using an installed Claude Code or Codex CLI for page questions on a connected Mac when workspace policy allows it. Check your installed build before relying on this option.

For external agents, [use a scoped MCP token](#connect-an-ai-through-mcp) rather than handing over a copy of the workspace.

## Why Markdown still matters

Your local notes are ordinary `.md` files. Open them in another editor, track them with Git, or use your own scripts. When a workspace is connected, Noam syncs authorized edits using Yjs, so teammates can edit at the same time without passing copies around.

## Architecture

![Noam architecture diagram: the desktop bridge keeps local Markdown files and the editor in sync through Y.Text. An optional server relays binary Yjs updates to a teammate's device](docs/assets/noam-bridge.png)

*The desktop bridge runs locally. The server relays updates when sync is enabled.*

The bridge does the hard part:

1. A person, Git operation, text editor, or local AI changes a `.md` file.
2. The Rust watcher computes the change and applies it to a Yjs `Y.Text` document.
3. CodeMirror and authorized peers edit the same Yjs document.
4. Remote operations are serialized back to the local file with echo-loop suppression and atomic writes.
5. SQLite indexes search, links, and tags from the files. It is derived data and can be rebuilt.

On the server, Hocuspocus authenticates each document connection. Postgres stores binary Yjs updates and collaboration metadata. The desktop app recreates the readable Markdown file on each authorized device.

## Release and source status

Noam is in active development. [Signed Apple Silicon builds](https://github.com/jwm-axoni/noam-releases/releases) and the server source ship separately. New connected features can require a server update. Use the [build checklist](docs/STATUS.md) and [changelog](CHANGELOG.md) to check the version you're running.

## Capabilities

Beyond the core editor and sync, Noam adds a layer of automation and structured views. All of it is built on the same plain Markdown files, so nothing here locks a note into Noam.

**Command workflows.** A workflow is an ordinary Markdown note that describes a prompt, a template, and a target. Run it from the action palette (`⌘⇧P`), the editor's `/` slash menu, or a keyboard shortcut you assign. Workflows fill in variables such as the date, the current selection, or the clipboard, then create a note from a template or append to an existing one. Because a workflow is a note, it syncs, versions, and travels like any other file.

**Tasks.** Checkbox tasks use the familiar Obsidian Tasks markers: due `📅`, scheduled `⏳`, start `🛫`, done `✅`, a priority, and recurrence `🔁`. A Tasks panel lists them with a small query language and saved filters, and a task can be completed, rescheduled, or reprioritized from the keyboard. Completing a recurring task spawns its next occurrence with a stable identity, so two devices completing it at once converge instead of duplicating. A Rust index keeps the list fast in large vaults.

**Calendar.** A month view marks the days that have notes and counts the tasks due on each. Opening a day creates or opens its daily note from your template; the weekly note works the same way. Its date tokens, including ISO week numbers, are shared with the workflow engine, so dates work the same way in both.

**Kanban boards.** A note marked as a board renders as columns of cards that move between lanes by keyboard, with a one-click switch back to the raw Markdown. The format is compatible with Obsidian Kanban, and a move re-resolves its target against the live text, so a concurrent edit elsewhere never misplaces a card.

**Packages and import.** Workflows and templates bundle into a portable package to share or reinstall; applying one is atomic and rolls back on failure. A QuickAdd importer converts many Obsidian QuickAdd macros into Noam workflows and reports anything it cannot translate rather than guessing.

## Privacy and hosting

- **Local mode does not need an account.** Editing, search, indexing, and local task views run on your Mac. By default, the app checks GitHub for updates without sending note content. You can turn checks off in Settings.
- **You run the sync server.** A connected workspace stores collaboration data on the server you choose. Sync is not end-to-end encrypted: the server can reconstruct note content. See the [deployment guide](docs/DEPLOY.md) for TLS and backups.
- **Ask is optional.** Selected context goes to the AI provider you configure for that request. Your server can record workspace-level activity and feedback for its admins. That is separate from the app's update checks.
- **AI access is scoped.** Remote MCP clients need a workspace token and are subject to Noam permissions. A local agent with direct filesystem access is governed by the access you give it on your Mac, not by the MCP token.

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

The Compose bundle starts the app server and Postgres:

```bash
cd deploy/compose
cp .env.example .env
# Set POSTGRES_PASSWORD, JWT_SECRET, and BETTER_AUTH_URL.
docker compose up -d
```

See [`deploy/compose/README.md`](deploy/compose/README.md) for TLS, backups, and upgrades, or [`docs/DEPLOY.md`](docs/DEPLOY.md) for the complete environment reference.

## Connect an AI through MCP

A local agent needs no Noam-specific integration. Give it access to the workspace folder and the file watcher will carry its edits into the live document.

For an agent that cannot reach the disk:

1. Open **Workspace settings → MCP** and create a token.
2. Point an MCP client at `https://<your-server>/api/mcp`.
3. Send the token as `Authorization: Bearer mcp_…`.

The MCP server exposes tools including `read_note`, `search_notes`, `create_note`, `edit_note`, and `update_note`. Reads return a revision. Supplying it as `expectedRevision` makes a stale write fail instead of replacing newer work.

## Technology

| Layer | Choice | Responsibility |
| :--- | :--- | :--- |
| Desktop shell | Tauri v2 + Rust | Filesystem access, file watching, atomic writes, and native packaging |
| Interface | React + TypeScript + Vite | File tree, editor chrome, sharing, settings, and presence |
| Editor | CodeMirror 6 | Edits raw Markdown without a second document model |
| Live state | Yjs `Y.Text` | Merges concurrent changes as operations |
| Sync | Hocuspocus + WebSocket | Authenticated document sync and awareness |
| Local index | SQLite FTS5 | Derived search, backlinks, tags, and note identity |
| Server data | Postgres | Binary Yjs updates, accounts, vaults, ACLs, and metadata |
| Identity | Better Auth | Accounts, sessions, organizations, and invitations |
| Agent access | Model Context Protocol | Permissioned remote reads and writes |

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
