#!/usr/bin/env bash
# Restore a Noam backup made by backup.sh, then prove it matches.
#
#   deploy/ops/restore.sh <noam-….dump> [--force]
#
# Target: DATABASE_URL if set, else the deploy/compose bundle (see lib.sh).
#
# Steps, each one fatal on failure:
#   1. Verify the dump against its .sha256 sidecar.
#   2. Refuse a target that already has tables, unless --force. With --force
#      the target's current public schema (that is the whole database as far
#      as Noam is concerned) is renamed aside, not dropped yet.
#   3. pg_restore in a single transaction.
#   4. Fingerprint the restored database and compare it with the one taken at
#      backup time. Any difference is printed and the script exits non-zero.
#
# Only when 3 and 4 both succeed is the old schema dropped. If either fails,
# or the script is interrupted, the half-restored schema is removed and the old
# one renamed back, so a failed --force leaves the target as it was.
#
# Restoring into the Compose bundle: stop the server first so nothing writes
# mid-restore, and start it again afterwards (its migrate step re-runs and is
# a no-op on a restored schema):
#
#   docker compose -f deploy/compose/docker-compose.yml stop server
#   deploy/ops/restore.sh backups/noam-….dump --force
#   docker compose -f deploy/compose/docker-compose.yml up -d
#
# Restoring onto a NEW server is the same, minus --force: bring up only
# Postgres (`docker compose up -d postgres`), restore, then `up -d`. Reuse the
# old server's JWT_SECRET; with a new one expect everyone to sign in again
# (their notes are unaffected).
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

dump=""
force=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --force) force=1; shift ;;
    -h|--help) sed -n '2,32p' "$0"; exit 0 ;;
    -*) die "unknown argument: $1" ;;
    *) [[ -z "$dump" ]] || die "one dump file at a time"; dump="$1"; shift ;;
  esac
done
[[ -n "$dump" ]] || die "usage: restore.sh <noam-….dump> [--force]"
[[ -f "$dump" ]] || die "no such file: $dump"

# 1. Checksum.
if [[ -f "$dump.sha256" ]]; then
  [[ "$(sha256_of "$dump")" == "$(tr -d ' \n' <"$dump.sha256")" ]] \
    || die "checksum mismatch: $dump does not match $dump.sha256"
  note "Checksum OK"
else
  die "missing $dump.sha256; refusing to restore an unverified dump"
fi

# 2. Empty target, or --force.
note "Restoring into $(target_label)"
existing=$(pg psql -X -At -v ON_ERROR_STOP=1 -c \
  "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'")
aside=""
done_ok=0
rollback() {
  [[ -n "$aside" && "$done_ok" != 1 ]] || return 0
  note "Restore did not complete; putting the previous database back"
  pg psql -X -q -v ON_ERROR_STOP=1 -c \
    "SET client_min_messages TO warning; DROP SCHEMA IF EXISTS public CASCADE; ALTER SCHEMA $aside RENAME TO public;" \
    || echo "error: could not put it back; the previous data is in schema $aside" >&2
}
actual="$(mktemp)"
trap 'rollback; rm -f "$actual"' EXIT
trap 'exit 130' INT TERM

if [[ "$existing" != "0" ]]; then
  if [[ "$force" != 1 ]]; then
    die "target already has $existing tables; pass --force to replace them"
  fi
  name="noam_replaced_$(date -u +%Y%m%d%H%M%S)_$$"
  note "--force: moving the target's current $existing tables aside to schema $name"
  # One implicit transaction: if either statement fails, nothing moved, and
  # `aside` stays empty so the rollback does not touch anything.
  pg psql -X -q -v ON_ERROR_STOP=1 -c "ALTER SCHEMA public RENAME TO $name; CREATE SCHEMA public;" \
    || die "could not move the current tables aside; nothing was changed"
  aside="$name"
fi

# 3. Restore. The dump streams on stdin, so the Compose path needs no file
# copied into the container.
pg pg_restore --single-transaction --exit-on-error --no-owner --no-acl <"$dump"
note "pg_restore finished"

# 4. Prove it.
expected="${dump%.dump}.fingerprint"
if [[ -f "$expected" ]]; then
  fingerprint >"$actual"
  if diff -u "$expected" "$actual" >&2; then
    note "Restored database matches the backup fingerprint ($(wc -l <"$actual" | tr -d ' ') tables)"
  else
    die "restored database differs from the backup fingerprint (diff above)"
  fi
else
  note "No fingerprint beside the dump; skipped the content check"
fi

done_ok=1
if [[ -n "$aside" ]]; then
  pg psql -X -q -v ON_ERROR_STOP=1 -c "SET client_min_messages TO warning; DROP SCHEMA $aside CASCADE;"
  note "Dropped the previous database (schema $aside)"
fi
