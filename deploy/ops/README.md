# Backup and restore

Everything a Noam server keeps is in Postgres: accounts and sessions, vaults,
the folder tree, every note's CRDT history, attachments (stored in the `blobs`
table), versions, approvals, shares and tokens. One consistent `pg_dump` is a
complete backup. There is no file store to copy alongside it.

## Back up

```bash
deploy/ops/backup.sh --out /srv/noam-backups --keep 14
```

That writes three files:

| File | What it is |
|---|---|
| `noam-<UTC stamp>.dump` | `pg_dump` custom format, compressed |
| `noam-<UTC stamp>.dump.sha256` | its checksum; restore refuses a dump that does not match |
| `noam-<UTC stamp>.fingerprint` | per-table row count and content hash at backup time |

The server keeps running. The dump and the fingerprint read the same database
snapshot, so writes that land mid-backup are in neither and the fingerprint
always matches the dump. The files are written readable by their owner only:
they hold password hashes and session tokens.

`--keep N` prunes all but the newest N dumps in that folder after a successful
run, and is off unless you pass it.

By default the scripts talk to the Compose bundle in `deploy/compose` through
`docker compose exec`, so the host needs only Docker. Set `DATABASE_URL` to
back up any other Postgres directly (with PostgreSQL 16 client tools installed),
for example a managed database:

```bash
DATABASE_URL=postgres://user:pass@db.internal:5432/noam deploy/ops/backup.sh
```

If you run Compose under a different project name or file, set
`COMPOSE_PROJECT_NAME` / `COMPOSE_FILE` the same way you do for `docker compose`.

Schedule it with cron or a systemd timer, and copy the folder somewhere off the
machine. A backup that lives only on the server's own disk does not survive
losing that disk.

```cron
15 2 * * *  cd /opt/noam && deploy/ops/backup.sh --out /srv/noam-backups --keep 14 && rclone sync /srv/noam-backups remote:noam-backups
```

## Restore

```bash
docker compose -f deploy/compose/docker-compose.yml stop server
deploy/ops/restore.sh /srv/noam-backups/noam-20261125T021500Z.dump --force
docker compose -f deploy/compose/docker-compose.yml up -d
```

`restore.sh` checks the checksum, refuses a database that already has tables
unless you pass `--force`, restores in a single transaction, and then compares
the restored database with the fingerprint taken at backup time. With
`--force` the existing tables are moved to a side schema first and dropped only
once the restore and the fingerprint check have both passed. If anything fails
or the run is interrupted, the old schema is put back, so a failed restore
leaves the target as it was.

**Onto a new machine:** bring up only Postgres (`docker compose up -d postgres`),
run `restore.sh` without `--force`, then `docker compose up -d`. Reuse the old
server's `JWT_SECRET`: it signs sessions and sync tokens, so with a new one
expect people to have to sign in again. Their notes are unaffected either way
(a restore onto a server with a different `JWT_SECRET` was tested: password
sign-in and every note read back fine).

**What a restore loses:** anything written after the backup was taken. Desktop
clients that were online since then still hold those edits in their local CRDT
store and push them again when they reconnect, so a restore to "last night"
usually loses less than it sounds. Browser clients keep an IndexedDB cache and
do the same for notes they had open.

## Prove it works

```bash
deploy/ops/test-backup-restore.sh
```

It starts a throwaway Postgres container (`noam-ops-restore-test`), seeds a
sample vault with notes, an attachment and versions, and checks that a backup
restores byte for byte into an empty database and with `--force` over a
different one, that a tampered dump and a non-empty target are refused, and
that the real server boots on the restored database, signs the sample user in
and serves the same notes with the same content over `/sync`. It also checks
that a `--force` restore that fails part-way leaves the target untouched, that
a backup taken while writes keep landing still matches its fingerprint, and
that the files are mode 600. The container is
removed at the end. Needs Docker, the PostgreSQL 16 client tools, and
`pnpm install` in `app/`.

Run a restore drill on your own deployment too, into a scratch database, a few
times a year. A backup nobody has restored is a guess.
