# Self-host Noam with Docker Compose

One command, one machine you control, no vendor account. Noam is free and
self-hosted only — there is no managed option. If you'd rather not manage
Docker Compose directly, use the [Railway one-click deploy](../../docs/DEPLOY.md#option-b-railway-one-click)
instead — the desktop app is identical either way, you just point Server settings somewhere else.

```bash
cd deploy/compose
umask 077
cp .env.example .env          # set POSTGRES_PASSWORD, JWT_SECRET, BETTER_AUTH_URL
# Set NOAM_DOMAIN if using bundled Caddy. Then:
docker compose --profile tls up -d --build
```

Needs Docker Compose 2.24 or newer. Generate `POSTGRES_PASSWORD` with `openssl rand -hex 24` because Compose inserts it into a URL without escaping. Omit `--profile tls` if you already have a TLS proxy. Use the [production checklist](../../docs/PRODUCTION-CHECKLIST.md) for first-run and recovery checks.

Then open your `BETTER_AUTH_URL` in a browser: the server serves the Noam web
app on the same origin. The desktop app works against the same server too
(**account menu → Server settings →** your `BETTER_AUTH_URL` → **Save**).

The image is built from `deploy/Dockerfile`, which bundles the server and the
browser app. The first `up` builds it (a few minutes); to build once and
reuse, `docker compose build` and set `NOAM_IMAGE` to tag it, or push it to
your own registry and point `NOAM_IMAGE` there.

## What comes up

| Service | What it does |
| --- | --- |
| `postgres` | Postgres 16 on a named volume. Never published to the host. |
| `migrate` | Runs `dist/db/migrate.js` to completion, *then* exits. |
| `server` | Hono HTTP + Hocuspocus WS + the browser app on **one** port (`3010`). Runs as the unprivileged `node` user. |
| `caddy` | Only with `--profile tls`: TLS on 80/443 in front of `server`. |

The ordering is the point: `server` waits on `migrate` finishing successfully,
which waits on PostgreSQL being healthy. The server health check confirms HTTP responds; it does not check sign-in, database access, or sync.

**One port, not two.** The CRDT WebSocket is served on the HTTP port at `/sync`,
so there is nothing else to open or route. The dedicated `HOCUSPOCUS_PORT` exists
for local dev only.

## TLS — read this before exposing it

`server` binds to **127.0.0.1 by default**, on purpose. The API carries session
tokens and note content, so it must not be served over plain HTTP across a
network.

**Simplest: the bundled Caddy.** Point your domain's DNS at the machine, open
ports 80 and 443, then in `.env` set `NOAM_DOMAIN=noam.example.com` and
`BETTER_AUTH_URL=https://noam.example.com`, and start with the profile:

```bash
docker compose --profile tls up -d
```

Caddy gets and renews the certificate itself and proxies the API, the web app
and both WebSockets. It also sets `X-Forwarded-For`, which matters: the
sign-in rate limiter keys on the client address, and without a proxy that
forwards it every client shares one bucket (the server logs a warning saying
so).

**Your own proxy instead** — let it reach port 3010:

```nginx
# nginx — the two Upgrade lines are mandatory, sync is a WebSocket
location / {
    proxy_pass http://127.0.0.1:3010;
    proxy_http_version 1.1;
    proxy_set_header Upgrade    $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host       $host;
    proxy_read_timeout 3600s;   # don't cut idle sync sockets
}
```

Caddy needs no WebSocket config — `reverse_proxy 127.0.0.1:3010` is enough, and
it gets you a certificate automatically.

Only set `BIND_ADDR=0.0.0.0` when something else already terminates TLS (a cloud
load balancer, a Tailscale/WireGuard network, another host's proxy).

## Operating it

```bash
docker compose logs -f server        # follow
docker compose ps                    # health
docker compose pull --ignore-buildable && docker compose up -d --build   # upgrade
```

**Back up the database.** `thread_pgdata` holds everything: accounts, every
note's CRDT history and every attachment. Browser users keep no files of their
own, so for them the server *is* the copy of their writing. Use the scripts in
[`deploy/ops`](../ops/README.md), which checksum each dump and verify a restore
table by table:

```bash
../ops/backup.sh --out /srv/noam-backups --keep 14     # from this folder
```

⚠️ `docker compose down -v` deletes that volume. `down` without `-v` does not.

## Optional pieces

- **Google sign-in** — set `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` with the
  redirect URI `https://<your-server>/api/auth/callback/google`. Unset, the
  desktop app hides the Google button and email + password still works.
- **Billing stays off.** Leave the Polar block alone. Billing off means *no*
  limits — unlimited vaults, unlimited members.
- **Multiple instances** — only then set `REDIS_URL`, so every instance shares
  the vault replication feed. A single server uses in-memory pub/sub and needs no
  Redis.
- **Sizing** — `PG_POOL_MAX`, `PG_MAX_CONNECTIONS` and `PG_SHARED_BUFFERS` in
  `.env`. To check a machine before rolling it out to a whole company, run the
  load harness in [`deploy/load`](../load/README.md).

Every optional setting in `.env` is passed to the server, so anything in the
[env var reference](../../docs/DEPLOY.md#environment-variables) can go there.

Full env var reference: [`docs/DEPLOY.md`](../../docs/DEPLOY.md).
