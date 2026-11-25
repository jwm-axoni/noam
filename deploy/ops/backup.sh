#!/usr/bin/env bash
# Back up a Noam server: one consistent Postgres dump.
#
# Everything the server keeps lives in Postgres: accounts and sessions, vaults,
# the folder tree, every note's CRDT history (doc_updates + doc_snapshots),
# attachments (blobs.data), versions, approvals, shares and tokens. There is no
# file store to copy alongside it. (blobs.storage_url is reserved for a future
# object store; if a deployment ever sets it, back that bucket up as well.)
#
#   deploy/ops/backup.sh [--out DIR] [--keep N]
#
#   --out DIR   where to write (default ./backups)
#   --keep N    after a successful backup, remove all but the newest N
#               noam-*.dump files in DIR (and their sidecars). Off by default.
#
# Target: DATABASE_URL if set, else the deploy/compose bundle (see lib.sh).
#
# Writes three files that belong together:
#   noam-<UTC stamp>.dump         pg_dump custom format (compressed, restorable
#                                 table by table with pg_restore)
#   noam-<UTC stamp>.dump.sha256  checksum restore.sh verifies before it starts
#   noam-<UTC stamp>.fingerprint  per-table row counts + hashes of exactly what
#                                 was dumped; restore.sh compares against it
#
# The server keeps running; nothing needs to stop. One read-only transaction
# exports a snapshot, and both pg_dump and the fingerprint read that same
# snapshot, so writes landing during the backup are in neither and the
# fingerprint always describes the dump exactly.
#
# The files hold password hashes and session tokens, so they are written
# readable by the owner only.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

out="./backups"
keep=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) out="${2:?--out needs a directory}"; shift 2 ;;
    --keep) keep="${2:?--keep needs a number}"; shift 2 ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done
[[ -z "$keep" || "$keep" =~ ^[1-9][0-9]*$ ]] || die "--keep must be a positive whole number"

umask 077
mkdir -p "$out"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
base="$out/noam-$stamp"
dump="$base.dump"
work="$(mktemp -d)"
# Each run writes into its own staging folder beside the backups (same
# filesystem, so publishing is a hard link) and claims the final names with
# `ln`, which refuses a name that already exists. Two runs in the same second
# cannot overwrite each other's files: the second one stops instead.
stage="$(mktemp -d "$out/.noam-backup.XXXXXX")"
partial="$stage/dump"
fpart="$stage/fingerprint"
holder=""

cleanup() {
  exec 3>&- 2>/dev/null || true
  [[ -n "$holder" ]] && kill "$holder" 2>/dev/null || true
  rm -rf "$work" "$stage"
}
# Write into the staging folder and publish only on success, so a failed or
# interrupted run never leaves a file that looks like a good backup.
trap cleanup EXIT

note "Backing up $(target_label)"

# Hold one read-only transaction open for the whole backup and export its
# snapshot. A fifo rather than a coprocess, so the stock bash 3.2 on macOS
# runs it too.
mkfifo "$work/in"
pg psql -X -q -At -v ON_ERROR_STOP=1 <"$work/in" >"$work/out" 2>"$work/err" &
holder=$!
exec 3>"$work/in"
# The holder sits idle in its transaction while pg_dump runs, so switch off an
# idle-in-transaction timeout (common on managed Postgres) for this session.
echo "SET idle_in_transaction_session_timeout = 0; BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SELECT pg_export_snapshot();" >&3
snap=""
for _ in $(seq 1 300); do
  snap="$(head -n 1 "$work/out" 2>/dev/null || true)"
  [[ -n "$snap" ]] && break
  kill -0 "$holder" 2>/dev/null || die "could not open a snapshot: $(cat "$work/err")"
  sleep 0.1
done
[[ "$snap" =~ ^[0-9A-Fa-f-]+$ ]] || die "could not open a snapshot: ${snap:-timed out} $(cat "$work/err")"

# `3>&-`: the children must not inherit the fifo's write end, or closing it in
# cleanup would not end the holder.
pg pg_dump --snapshot="$snap" --format=custom --compress=6 --no-owner --no-acl >"$partial" 3>&-
[[ -s "$partial" ]] || die "pg_dump produced an empty file"
fingerprint "$snap" >"$fpart" 3>&-
[[ -s "$fpart" ]] || die "fingerprint came back empty"

echo "COMMIT;" >&3
exec 3>&-
wait "$holder" || die "snapshot transaction failed: $(cat "$work/err")"
holder=""

sha256_of "$partial" >"$stage/sha256"
# The dump's name is the claim; once it is ours, so are its two sidecars.
ln "$partial" "$dump" 2>/dev/null || die "$dump already exists (another backup in the same second?); nothing was written"
ln "$stage/sha256" "$dump.sha256"
ln "$fpart" "$base.fingerprint"

tables=$(wc -l <"$base.fingerprint" | tr -d ' ')
size=$(du -h "$dump" | cut -f1)
note "Wrote $dump ($size, $tables tables)"

if [[ -n "$keep" ]]; then
  # Newest first by the stamp in the name; everything past N goes. (A while
  # loop rather than mapfile, so the stock bash 3.2 on macOS runs it too.)
  ls -1 "$out"/noam-*.dump 2>/dev/null | LC_ALL=C sort -r | tail -n +"$((keep + 1))" |
    while IFS= read -r f; do
      note "Removing old backup $f"
      rm -f "$f" "$f.sha256" "${f%.dump}.fingerprint"
    done
fi

echo "$dump"
