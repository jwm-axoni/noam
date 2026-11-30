# Security: how Noam protects data

What is encrypted, where, and what a deployment has to turn on itself. Written for the
IT or security team reviewing a self-hosted Noam. Every Noam server is run by the
organization that uses it; there is no managed service.

Short version: everything on the wire is TLS as long as the server has an https
address, and the server now refuses to start in production without one. Secrets and
credentials are encrypted or hashed by Noam itself. Page content at rest is protected
by the disk it lives on, so the database volume, its backups and each Mac need disk
encryption turned on.

## In transit

Every client reaches the server through one origin, the address in `BETTER_AUTH_URL`:
the browser app, the Mac app, MCP clients (`/api/mcp`), SCIM (`/scim/v2`) and the two
live-sync WebSockets (`/sync`, `/vault-sync`). TLS for that origin covers all of them.

| Path | Protection |
|---|---|
| Browser, Mac app, MCP, SCIM → server | TLS, terminated by your reverse proxy or platform edge (the Compose bundle has an optional Caddy profile that gets a certificate automatically, see [DEPLOY.md](DEPLOY.md)). |
| Live sync (`/sync`, `/vault-sync`) | `wss://` on the same origin, so the same TLS. Page content travels as binary Yjs updates, never as Markdown. |
| Server → Postgres | Your choice. Add `?sslmode=verify-full` (or `require`) to `DATABASE_URL` when the database is not on the same private network. |
| Server → Redis (multi-instance only) | Live page updates pass through Redis. Use a `rediss://` URL when Redis is not on the same private network. |
| Server → email | Use `smtps://` (TLS from the first byte) or Resend over https. Plain `smtp://` upgrades with STARTTLS only when the mail server offers it, so an attacker on the path could strip it. |
| Server → Anthropic (Ask), Google | https only. |
| Server → your identity provider (SSO) | https: in production the server refuses an `OIDC_ISSUER` that is plain http off loopback (unless `ALLOW_INSECURE_HTTP=on`). |
| Mac app → updates | https from GitHub Releases, and every update is checked against the app's built-in signing key before it installs. |
| Mac app → GitHub (optional vault sync) | https. |

What enforces it:

- **The server.** With `NODE_ENV=production` (the Docker image sets it), a plain-http
  `BETTER_AUTH_URL` is a startup error. Loopback addresses (`localhost`, `*.localhost`,
  `127.x.x.x`, `::1`) are exempt, because nothing leaves the machine. `ALLOW_INSECURE_HTTP=on` overrides this for a
  closed lab network; do not set it anywhere else.
- **HSTS.** When the address is https, every response carries
  `Strict-Transport-Security: max-age=31536000`, so a browser that has reached the server
  once never falls back to http. It leaves out `includeSubDomains`, since Noam cannot know
  what else runs on your domain; add it at your proxy if you want it. Responses also carry
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`
  and `X-Frame-Options: DENY` (the read-only public page `/p/…` keeps its own stricter
  headers and can be embedded).
- **Session cookies** (browser) are `HttpOnly`, `SameSite=Lax`, and `Secure` whenever the
  address is https.
- **The Mac app** only lets `https:` and `wss:` leave the app, plus plain http to
  `localhost` / `127.0.0.1`. This is the installed app's webview policy
  (`connect-src` in `tauri.conf.json`, pinned by a test), and the app also refuses to save
  a plain-http server address off loopback. A plain-http address saved by an older
  version is still blocked by that policy. A password typed for `http://192.168.1.5`
  never leaves the Mac.

## At rest on the server

| Data | Where | Protection |
|---|---|---|
| Page content and history | Postgres (`doc_updates`, `doc_snapshots`, versions) | Disk encryption of the database volume. Stored as binary Yjs, which is an encoding, not encryption. |
| Search index | Postgres (`note_index`) | Disk encryption. Holds page text in plain form so search works. |
| Attachments and images | Postgres (`blobs`) | Disk encryption. |
| Passwords | Postgres (`account`) | argon2id hashes. |
| Agent (MCP), service, SCIM and metrics tokens | Postgres | sha256 hashes only. The plaintext is shown once when it is made. |
| Connected-source tokens, the Ask's Anthropic key | Postgres | AES-256-GCM, key derived with HKDF from `SOURCES_SECRET_KEY` (falls back to `JWT_SECRET`). Never returned by any route. |
| Google sign-in access and refresh tokens | Postgres (`account`) | Encrypted with the server secret. Noam never reads them back. |
| Google ID token | Postgres (`account`) | Plain, as the sign-in library stores it. A signed token that names the person's email. |
| Session tokens | Postgres (`session`) | Plain, as the sign-in library stores them. They are random, revocable, and expire after 30 days unused. |
| MCP browser sign-in (OAuth) tokens and client secrets | Postgres (`oauthAccessToken`, `oauthApplication`) | Plain, as the sign-in library stores them. Tokens are revocable from Settings › Connections. |
| Password-reset tokens, sign-in flow state, MCP authorization codes | Postgres (`verification`) | Plain, as the sign-in library stores them. Short-lived; a reset token is used once. (Email-verification links are signed tokens and are not stored.) |
| Public link tokens | Postgres (`public_links`) | Plain: the token is the link. Revoking it deletes the row. |
| Backups (`deploy/ops/backup.sh`) | Wherever you put them | Not encrypted by Noam. Store them on encrypted storage. |

So a copy of the database gives its holder the pages and files, plus live session and
OAuth tokens and OAuth client secrets. Treat database access, snapshots and backups like production
credentials, and turn on encryption at rest for the database volume and backup storage.
Managed Postgres services do this by default; a self-run database needs encrypted disks.

The server secret (`JWT_SECRET`) signs sessions and sync tokens, and keys the encrypted
fields when `SOURCES_SECRET_KEY` is unset. Keep it in your platform's secret store.
Rotating it signs everyone out and makes stored source tokens and the Ask key unreadable,
so admins re-enter them.

## At rest on a Mac

| Data | Where | Protection |
|---|---|---|
| Session token, GitHub token, the Ask key | macOS Keychain (service `com.noam.app`) | Keychain. Never written to a file. |
| Notes | The workspace folder (default `~/Noam/<name>`), plain `.md` files | FileVault. |
| Search index and edit history | `<folder>/.context/index.sqlite` | FileVault. |
| Notes opened without a folder | The app's web storage (IndexedDB) | FileVault. |
| Preferences | The app's web storage | No secrets. |

The notes on disk are plain files on purpose, so people and AI tools can open them.
That makes FileVault (or your MDM's disk-encryption policy) the control for a lost or
stolen laptop. Signing out removes the session token from the Keychain; the folder
stays until someone deletes it.

**Local mode** (a Mac with no server): notes never leave the Mac, apart from the
optional GitHub sync and update checks, both over https.

## Checklist for a deployment

1. Give the server an https address and set `BETTER_AUTH_URL` to it.
2. Turn on encryption at rest for the database volume and for backup storage.
3. Use `sslmode=verify-full` for Postgres and `rediss://` for Redis when either is
   reachable over a network you do not control.
4. Keep `JWT_SECRET` (and `SOURCES_SECRET_KEY`, if set) in a secret store, never in the repo.
5. Require FileVault on Macs that run the app.
6. Leave `ALLOW_INSECURE_HTTP` unset.

## Known gaps

- Page content is not encrypted by Noam itself. It relies on the disk encryption above.
- Session tokens, MCP OAuth tokens and client secrets, the Google ID token and reset tokens
  are stored as the sign-in library writes them, not hashed or encrypted.
- Plain `smtp://` does not insist on STARTTLS; use `smtps://`.
- Only the SSO issuer address is checked for https, not the token and key endpoints its
  discovery document names. A normal identity provider serves them all over https.
- A sync token minted before a session was revoked (10 minutes by default), and a live
  sync connection opened with one, can outlast the revocation until the token expires.
