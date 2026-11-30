# Run Noam in production

This checklist covers a first deployment of the Noam web app, API, and PostgreSQL with Docker Compose. Use an isolated staging server first. For all server options and the Railway path, see [Deploying the server](DEPLOY.md).

**Source reviewed:** [`ec544775`](https://github.com/jwm-axoni/noam/commit/ec544775d99dd3e11a47535c6f0a34a866de9992). **Desktop release checked:** [v0.1.73](https://github.com/jwm-axoni/noam-releases/releases/tag/v0.1.73), published November 30, 2026. The Apple Silicon installer and server source ship separately. Record the exact versions you tested together; this checklist is not a compatibility certification.

## 1. Choose how to run Noam

- **Local desktop only:** Download the signed and notarized Apple Silicon `.dmg` from [Releases](https://github.com/jwm-axoni/noam-releases/releases), drag Noam to Applications, and open a Markdown folder. You do not need to deploy a server for a local workspace.
- **Connected workspaces:** Run the server to use the web app and share connected vaults. Desktop users point their Server settings at the same HTTPS URL. Test both clients before opening access.
- **Build from source:** Use Node.js 22 or later, Corepack, pnpm 10.34.5 (the version pinned in `app/package.json`), Rust/Cargo for the desktop build, and Docker for the development database. Follow [Build from source](../README.md#build-from-source). The development Compose file under `app/apps/server` is not the production bundle.

## 2. Prepare the host

Use a host with Docker Engine and Compose v2. The Compose file uses long-form `env_file.required`, which needs Compose 2.24 or later. Put persistent storage under PostgreSQL and reserve a separate encrypted backup destination. Choose a DNS name and decide whether Caddy or your own proxy will terminate HTTPS. With bundled Caddy, point DNS at the host and allow inbound TCP 80/443; the bundle also publishes UDP 443. Keep PostgreSQL off the public network and keep the Noam HTTP port bound to loopback unless a separately secured proxy needs it.

Check out the reviewed source or another commit that you have approved for deployment. From the repository root:

```sh
cd deploy/compose
umask 077
cp .env.example .env
docker compose version
```

Set these values in `.env`. Don't commit that file or paste its contents into tickets.

| Setting | Set it to |
| --- | --- |
| `POSTGRES_PASSWORD` | A unique random value from `openssl rand -hex 24`. Compose places this value in a PostgreSQL URL without escaping it; hex avoids special URL characters. |
| `JWT_SECRET` | A different secret from `openssl rand -base64 32`. Keep an encrypted recovery copy. Changing it invalidates sessions and sync tokens. |
| `BETTER_AUTH_URL` | The client-facing HTTPS URL, such as `https://noam.example.com`, with no trailing slash. Auth and invitation links use it. |
| `NOAM_DOMAIN` | For bundled Caddy only, the matching host name without `https://`. |
| `BIND_ADDR` / `PORT` | Leave at `127.0.0.1` / `3010` for a local TLS proxy. These change the **host** binding; the server container listens on 3010. |

If you enable email, specify `EMAIL_FROM` plus `SMTP_URL` or `RESEND_API_KEY`. Verify invitation, address verification, and password reset using a test account. Without email, plan for copy-link invitations and account recovery. If you enable Google sign-in, use a web OAuth client with redirect URI `https://<host>/api/auth/callback/google`. For enterprise identity, review [Security](SECURITY.md) and agree on provisioning, deprovisioning, and a break-glass account before rollout. Don't assume configuring an identity provider by itself shuts off other sign-in paths.

Leave `REDIS_URL` unset for one server. Leave billing off unless you intend to configure Polar. For the first pilot, leave AI providers, external sources, and connector credentials unconfigured unless they are in scope. Review and test their data destinations and access separately before enabling them.

## 3. Start the stack and verify it

```sh
docker compose config --quiet
docker compose --profile tls up -d --build
docker compose --profile tls ps -a
docker compose logs --tail=100 migrate server
curl -fsS https://noam.example.com/health
```

Omit `--profile tls` when using your own HTTPS proxy. That proxy must support WebSocket upgrades on both `/sync` and `/vault-sync` on the same host/port as the API. See the [Compose guide](../deploy/compose/README.md) for proxy settings.

Expect PostgreSQL and the server to be healthy, the migration container to have exited with code 0, and `/health` to return HTTP 200. `/health` is a process check, not a database dependency check. It does not prove login, permissions, or sync work:

1. Open the browser app and sign in with a test account. Point the desktop app at the same server.
2. Create a test connected workspace. Edit a note and add an attachment in one client; verify both reach the other client.
3. Invite a test member, confirm the expected role and access, and check that a nonmember cannot open a private note. Remove the test member and verify access is revoked.
4. Verify invitations, password reset, or SSO if enabled. If you configured monitoring, verify your scrape is authenticated and alerts reach the on-call owner.
5. Record the server commit or built image digest, desktop version, reviewer, and date. Run the [load harness](../deploy/load/README.md) against a comparable staging deployment before sizing a company rollout. Published reference runs are not a capacity guarantee.

## 4. Back up, restore and upgrade

Use the [backup and restore runbook](../deploy/ops/README.md). From the repository root, you can back up the Compose instance with `deploy/ops/backup.sh --out /srv/noam-backups --keep 14`. The command keeps 14 dumps in that directory, not 14 days. Copy the dump, checksum, and fingerprint to an encrypted off-host location with restricted access. Keep deployment secrets separately. Track backup completion and test restoration into a scratch database. Never use a production database as a restore drill target.

The named PostgreSQL volume contains accounts, sessions, note history, and attachments. Do not use `docker compose down -v` during normal maintenance; it deletes named volumes, including the database. The backup covers server-side data, not desktop-only vaults.

Before upgrading, take a fresh backup, verify a scratch restore, and test the new server/desktop pair on staging. Use the same TLS profile and override files you used for deployment. Confirm migrations completed successfully, repeat the smoke checks, and record the deployed version. Don't assume rolling back the app image can reverse a schema migration. Plan recovery against the tested database backup and agree how to handle writes made after the restore point.

## Before opening access

Assign owners for identity, network/TLS, database/backup, logs/alerts, and upgrades. Record where data, logs, and backups live, which external services are enabled, the supported desktop/server combination, and the most recent successful restore. Use the [security review](SECURITY-REVIEW.md) to collect staging evidence. See [server settings](SERVER-SETTINGS.md) for identity, AI, and monitoring parameters. Treat anything you haven't tested as unverified.
