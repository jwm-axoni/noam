#!/usr/bin/env bash
# End-to-end proof that backup.sh + restore.sh round-trip a real Noam database.
#
#   deploy/ops/test-backup-restore.sh
#
# Needs Docker, Node 22 with `pnpm install` done in app/, and the PostgreSQL 16
# client tools on the host. It uses its OWN throwaway Postgres container
# (`noam-ops-restore-test`, a random free host port) and never touches any
# other database. The container is removed at the end, pass or fail.
#
# What it proves:
#   1. backup.sh dumps a seeded database (users, sessions, vault, folders,
#      notes with Yjs updates, an attachment blob, versions, shares).
#   2. restore.sh refuses a non-empty target without --force.
#   3. restore.sh into an empty database reproduces every table byte for byte
#      (its own fingerprint check, re-done here independently).
#   4. --force over a database with other content replaces it exactly.
#   5. A tampered dump is refused by the checksum.
#   6. The real server boots on the restored database, the seeded user signs in
#      with their password, and the API returns the same vaults and notes as it
#      does on the source database.
#   7. A --force restore that fails part-way leaves the target exactly as it was.
#   8. A backup taken while writes keep landing still restores to a database
#      that matches its fingerprint (dump and fingerprint share one snapshot).
#   9. Backup files are readable by their owner only.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OPS="$ROOT/deploy/ops"
SERVER="$ROOT/app/apps/server"
NAME="noam-ops-restore-test"
WORK="$(mktemp -d)"
PG_PASS="restore-test-$(date +%s)"
JWT="restore-test-secret-$(date +%s)-0123456789abcdef"
SERVER_PID=""

cleanup() {
  [[ -n "$SERVER_PID" ]] && kill "$SERVER_PID" 2>/dev/null || true
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*" >&2; exit 1; }

free_port() { node -e 'const s=require("net").createServer().listen(0,()=>{console.log(s.address().port);s.close()})'; }

PG_PORT="$(free_port)"
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -e POSTGRES_PASSWORD="$PG_PASS" -p "127.0.0.1:$PG_PORT:5432" postgres:16-alpine >/dev/null
for _ in $(seq 1 60); do
  docker exec "$NAME" pg_isready -U postgres >/dev/null 2>&1 && break
  sleep 1
done
# pg_isready answers before the init script's restart; wait for a real query.
for _ in $(seq 1 30); do
  PGPASSWORD="$PG_PASS" psql -h 127.0.0.1 -p "$PG_PORT" -U postgres -Atc 'select 1' >/dev/null 2>&1 && break
  sleep 1
done

url() { echo "postgres://postgres:$PG_PASS@127.0.0.1:$PG_PORT/$1"; }
for db in noam_src noam_restored noam_other noam_live; do
  PGPASSWORD="$PG_PASS" psql -h 127.0.0.1 -p "$PG_PORT" -U postgres -qc "CREATE DATABASE $db"
done
# The restore target defaults to another time zone, the way a server in
# another region or a managed database often does. The fingerprint must not
# care. (DateStyle is normalized too, but a non-ISO DateStyle breaks the
# server's own session handling, so the boot check below could not run on it.)
PGPASSWORD="$PG_PASS" psql -h 127.0.0.1 -p "$PG_PORT" -U postgres -q \
  -c "ALTER DATABASE noam_restored SET TimeZone = 'Asia/Kolkata'"

# ---- seed the source --------------------------------------------------------
cd "$SERVER"
export JWT_SECRET="$JWT"
DATABASE_URL="$(url noam_src)" pnpm exec tsx src/db/migrate.ts >/dev/null
DATABASE_URL="$(url noam_src)" pnpm exec tsx scripts/web-e2e-seed.ts >"$WORK/seed.json"
# A second, different database for the --force case.
DATABASE_URL="$(url noam_other)" pnpm exec tsx src/db/migrate.ts >/dev/null
PGPASSWORD="$PG_PASS" psql -h 127.0.0.1 -p "$PG_PORT" -U postgres -d noam_other -qc \
  "INSERT INTO organization (id, name, slug, \"createdAt\") VALUES ('stray', 'Stray', 'stray', now())"
cd "$ROOT"

counts=$(DATABASE_URL="$(url noam_src)" psql "$(url noam_src)" -Atc \
  "select (select count(*) from \"user\")||' users, '||(select count(*) from notes)||' notes, '||(select count(*) from doc_updates)||' updates, '||(select count(*) from blobs)||' blobs'")
echo "Seeded source: $counts"

# ---- 1. backup --------------------------------------------------------------
dump=$(DATABASE_URL="$(url noam_src)" "$OPS/backup.sh" --out "$WORK/backups")
[[ -s "$dump" && -s "$dump.sha256" && -s "${dump%.dump}.fingerprint" ]] || fail "backup files missing"
grep -q '^doc_updates|[1-9]' "${dump%.dump}.fingerprint" || fail "fingerprint has no doc_updates rows"
grep -q '^blobs|[1-9]' "${dump%.dump}.fingerprint" || fail "fingerprint has no blobs rows"
pass "backup.sh wrote dump, checksum and fingerprint ($(du -h "$dump" | cut -f1))"

# ---- 2. refuses a non-empty target -----------------------------------------
if DATABASE_URL="$(url noam_other)" "$OPS/restore.sh" "$dump" 2>"$WORK/refuse.log"; then
  fail "restore into a non-empty database succeeded without --force"
fi
grep -q "pass --force" "$WORK/refuse.log" || fail "refusal did not name --force: $(cat "$WORK/refuse.log")"
pass "restore.sh refuses a non-empty target without --force"

# ---- 3. restore into an empty database --------------------------------------
DATABASE_URL="$(url noam_restored)" "$OPS/restore.sh" "$dump"
# Independent re-check, not relying on restore.sh's own diff.
src_fp=$(DATABASE_URL="$(url noam_src)" bash -c "source '$OPS/lib.sh'; fingerprint")
dst_fp=$(DATABASE_URL="$(url noam_restored)" bash -c "source '$OPS/lib.sh'; fingerprint")
[[ "$src_fp" == "$dst_fp" ]] || fail "restored fingerprint differs from source"
pass "restore.sh into an empty database with another default TimeZone: all $(echo "$src_fp" | wc -l | tr -d ' ') tables identical"

# ---- 4. --force replaces other content exactly -------------------------------
DATABASE_URL="$(url noam_other)" "$OPS/restore.sh" "$dump" --force
other_fp=$(DATABASE_URL="$(url noam_other)" bash -c "source '$OPS/lib.sh'; fingerprint")
[[ "$src_fp" == "$other_fp" ]] || fail "--force restore differs from source"
pass "restore.sh --force replaced a different database exactly"

# ---- 5. tampered dump --------------------------------------------------------
cp "$dump" "$WORK/tampered.dump"; cp "$dump.sha256" "$WORK/tampered.dump.sha256"
printf 'x' >>"$WORK/tampered.dump"
if DATABASE_URL="$(url noam_restored)" "$OPS/restore.sh" "$WORK/tampered.dump" --force 2>"$WORK/tamper.log"; then
  fail "a tampered dump was restored"
fi
grep -q "checksum mismatch" "$WORK/tamper.log" || fail "tampered dump refused for the wrong reason: $(cat "$WORK/tamper.log")"
pass "restore.sh refuses a dump that fails its checksum"

# ---- 6. the server works on the restored database ---------------------------
api_snapshot() { # $1 = database name; prints vault + note listing as the seeded user sees it
  local port hport out
  port="$(free_port)"; hport="$(free_port)"
  out="$WORK/server-$1.log"
  (cd "$SERVER" && NODE_ENV=development DATABASE_URL="$(url "$1")" PORT="$port" HOCUSPOCUS_PORT="$hport" \
     BETTER_AUTH_URL="http://127.0.0.1:$port" exec pnpm exec tsx src/index.ts) >"$out" 2>&1 &
  SERVER_PID=$!
  for _ in $(seq 1 60); do curl -fs "http://127.0.0.1:$port/health" >/dev/null 2>&1 && break; sleep 1; done
  curl -fs "http://127.0.0.1:$port/health" >/dev/null || { cat "$out" >&2; fail "server did not boot on $1"; }
  node "$OPS/api-snapshot.mjs" "http://127.0.0.1:$port" reader@example.com sample-password-123
  kill "$SERVER_PID" 2>/dev/null || true; wait "$SERVER_PID" 2>/dev/null || true; SERVER_PID=""
}
src_api=$(api_snapshot noam_src)
dst_api=$(api_snapshot noam_restored)
[[ -n "$src_api" ]] || fail "empty API snapshot from the source"
# Every note the seeded user reads must come back with real content.
grep -q '^note ' <<<"$src_api" || fail "no notes in the API snapshot"
if grep -E '^note ' <<<"$src_api" | grep -Eq ' (0:|no-access)'; then
  fail "a note came back empty or unreadable: $src_api"
fi
[[ "$src_api" == "$dst_api" ]] || { diff <(echo "$src_api") <(echo "$dst_api") >&2; fail "API answers differ after restore"; }
pass "server boots on the restored DB; sign-in works and the API matches the source ($(echo "$src_api" | head -1))"

# ---- 7. a failed --force restore changes nothing ------------------------------
before=$(DATABASE_URL="$(url noam_other)" bash -c "source '$OPS/lib.sh'; fingerprint")
head -c 20000 "$dump" >"$WORK/short.dump"
( cd "$WORK" && sha256sum short.dump | cut -d' ' -f1 >short.dump.sha256 )
if DATABASE_URL="$(url noam_other)" "$OPS/restore.sh" "$WORK/short.dump" --force 2>"$WORK/short.log"; then
  fail "a truncated dump restored successfully"
fi
grep -q "putting the previous database back" "$WORK/short.log" || { cat "$WORK/short.log" >&2; fail "the failed restore never reached the rollback"; }
after=$(DATABASE_URL="$(url noam_other)" bash -c "source '$OPS/lib.sh'; fingerprint")
[[ "$before" == "$after" ]] || { cat "$WORK/short.log" >&2; fail "a failed --force restore changed the target"; }
leftover=$(psql "$(url noam_other)" -Atc "select count(*) from pg_namespace where nspname like 'noam_replaced_%'")
[[ "$leftover" == "0" ]] || fail "a failed --force restore left a noam_replaced_ schema behind"
pass "a --force restore that fails part-way leaves the target untouched"

# ---- 8. backup under live writes ----------------------------------------------
psql "$(url noam_src)" -qc "CREATE TABLE zz_write (id serial primary key, at timestamptz default now())"
( while [[ ! -f "$WORK/stop-writes" ]]; do psql "$(url noam_src)" -qc "INSERT INTO zz_write DEFAULT VALUES" >/dev/null 2>&1; done ) &
writer=$!
sleep 1
live=$(DATABASE_URL="$(url noam_src)" "$OPS/backup.sh" --out "$WORK/live")
sleep 1
touch "$WORK/stop-writes"; wait "$writer" || true
dumped=$(grep '^zz_write|' "${live%.dump}.fingerprint" | cut -d'|' -f2)
total=$(psql "$(url noam_src)" -Atc "select count(*) from zz_write")
[[ "$dumped" -gt 0 && "$total" -gt "$dumped" ]] || fail "writes did not overlap the backup (dumped $dumped of $total)"
DATABASE_URL="$(url noam_live)" "$OPS/restore.sh" "$live" || fail "a backup taken under live writes failed its restore check"
pass "backup under live writes ($dumped rows dumped, $total by the end) restores and matches its fingerprint"

# ---- 9. permissions -------------------------------------------------------------
for f in "$live" "$live.sha256" "${live%.dump}.fingerprint"; do
  perms=$(stat -c '%a' "$f" 2>/dev/null || stat -f '%Lp' "$f")
  [[ "$perms" == "600" ]] || fail "$f is mode $perms, expected 600"
done
pass "backup files are mode 600"

echo "All backup/restore checks passed."
