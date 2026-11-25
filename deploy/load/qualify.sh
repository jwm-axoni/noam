#!/usr/bin/env bash
# One-command load qualification of a Noam image on this machine.
#
#   deploy/load/qualify.sh [--profile smoke|company|storm] [--image noam:local] [--keep]
#
# Starts its OWN Postgres container (`noam-load-pg`, database `noam_load`) and
# its own server container (`noam-load-server`, from --image) on free local
# ports, seeds a company-sized vault, runs the harness, writes the report to
# .load/reports/, and removes both containers (unless --keep). It never touches
# any other database or container.
#
# Needs: Docker, Node 22 and `pnpm install` done in app/ (the harness runs from
# the server workspace). Build the image first:
#
#   docker build -f deploy/Dockerfile -t noam:local .
#
# Numbers are only as good as the machine: run the server on hardware like the
# one you will deploy to, and for quotable numbers run the harness from a
# second machine with `scripts/load/run.ts --server <url>` instead.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SERVER_DIR="$ROOT/app/apps/server"
profile="smoke"
image="noam:local"
keep=0
extra=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile) profile="${2:?}"; shift 2 ;;
    --image) image="${2:?}"; shift 2 ;;
    --keep) keep=1; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) extra+=("$1"); shift ;;  # passed through to run.ts, e.g. --duration 300
  esac
done

case "$profile" in
  smoke) users=50 ;;
  company|storm) users=700 ;;
  *) echo "unknown profile $profile" >&2; exit 2 ;;
esac

PG=noam-load-pg
SRV=noam-load-server
PW="load-$(date +%s)"
JWT="load-jwt-$(date +%s)-0123456789abcdef0123456789"
OUT="$ROOT/.load"
mkdir -p "$OUT"
free_port() { node -e 'const s=require("net").createServer().listen(0,()=>{console.log(s.address().port);s.close()})'; }

cleanup() {
  if [[ "$keep" == 1 ]]; then
    echo "Kept $PG and $SRV running (docker rm -f $PG $SRV to remove)." >&2
  else
    docker rm -f "$SRV" "$PG" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

docker image inspect "$image" >/dev/null 2>&1 || { echo "no image $image; build it first (see --help)" >&2; exit 2; }
docker rm -f "$SRV" "$PG" >/dev/null 2>&1 || true

PG_PORT="$(free_port)"
docker run -d --name "$PG" -e POSTGRES_PASSWORD="$PW" -e POSTGRES_DB=noam_load \
  -p "127.0.0.1:$PG_PORT:5432" postgres:16-alpine -c max_connections=200 >/dev/null
DB="postgres://postgres:$PW@127.0.0.1:$PG_PORT/noam_load"
for _ in $(seq 1 60); do psql "$DB" -Atc 'select 1' >/dev/null 2>&1 && break; sleep 1; done

echo "==> Migrating and seeding $users people" >&2
cd "$SERVER_DIR"
DATABASE_URL="$DB" JWT_SECRET="$JWT" pnpm exec tsx src/db/migrate.ts >/dev/null
DATABASE_URL="$DB" JWT_SECRET="$JWT" pnpm exec tsx scripts/load/seed.ts --users "$users" --out "$OUT/fixture.json" >/dev/null

PORT="$(free_port)"
HPORT="$(free_port)"
echo "==> Starting $image on :$PORT" >&2
# Host networking so the server reaches the Postgres port published above.
docker run -d --name "$SRV" --network host \
  -e DATABASE_URL="$DB" -e JWT_SECRET="$JWT" \
  -e BETTER_AUTH_URL="http://127.0.0.1:$PORT" -e PORT="$PORT" -e HOCUSPOCUS_PORT="$HPORT" \
  "$image" >/dev/null
for _ in $(seq 1 60); do curl -fs "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break; sleep 1; done
curl -fs "http://127.0.0.1:$PORT/health" >/dev/null || { docker logs "$SRV" >&2; exit 1; }

pid="$(docker inspect -f '{{.State.Pid}}' "$SRV")"
status=0
pnpm exec tsx scripts/load/run.ts --server "http://127.0.0.1:$PORT" --fixture "$OUT/fixture.json" \
  --profile "$profile" --pid "$pid" --database-url "$DB" --report-dir "$OUT/reports" ${extra[@]+"${extra[@]}"} || status=$?
docker logs "$SRV" >"$OUT/reports/server-$profile.log" 2>&1 || true
exit "$status"
