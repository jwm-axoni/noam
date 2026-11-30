#!/usr/bin/env bash
# Start one Noam instance for verification: a scratch database, migrations, the demo seed,
# the web bundle, and the real server serving that bundle. Prints READY when a browser can
# sign in. Everything it starts is recorded in $VERIFY_NOAM_STATE so cleanup.sh stops
# exactly that and nothing else.
#
#   bash .claude/skills/verify-noam/scripts/launch.sh
#
# Env (all optional):
#   VERIFY_NOAM_PORT      HTTP port (default 4510; WS is PORT+1). Pick another per instance.
#   VERIFY_NOAM_DB        scratch database name (default context_verify_<port>). It is WIPED.
#   VERIFY_NOAM_PG        Postgres base URL without a database (default
#                         postgres://context:context@localhost:5439)
#   VERIFY_NOAM_STATE     state folder (default ${TMPDIR:-/tmp}/verify-noam-<port>)
#   VERIFY_NOAM_SEED      demo (default), quick (10 notes), or none (keep what the db holds)
#   VERIFY_NOAM_BUILD     1 forces `build:web`; otherwise it builds only when dist-web is
#                         missing, or older than HEAD or than a changed source file
set -euo pipefail
# shellcheck source=instance-lib.sh
. "$(dirname "$0")/instance-lib.sh"

repo="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
app="$repo/app"
server_dir="$app/apps/server"
desktop_dir="$app/apps/desktop"
port="${VERIFY_NOAM_PORT:-4510}"
db="${VERIFY_NOAM_DB:-context_verify_$port}"
pg_base="${VERIFY_NOAM_PG:-postgres://context:context@localhost:5439}"
state="${VERIFY_NOAM_STATE:-${TMPDIR:-/tmp}/verify-noam-$port}"
seed="${VERIFY_NOAM_SEED:-demo}"
origin="http://127.0.0.1:$port"
database_url="$pg_base/$db"

say() { printf 'launch: %s\n' "$*"; }
fail() { printf 'launch: FAIL: %s\n' "$*" >&2; exit 1; }

case "$db" in context_verify*) ;; *) fail "VERIFY_NOAM_DB must start with context_verify (it is wiped): $db" ;; esac

mkdir -p "$state"
if [ -f "$state/server.pid" ] && kill -0 "$(cat "$state/server.pid")" 2>/dev/null; then
  fail "an instance from $state is still running (pid $(cat "$state/server.pid")). Run cleanup.sh first, or set VERIFY_NOAM_PORT"
fi
if curl -fsS -o /dev/null --max-time 2 "$origin/health" 2>/dev/null; then
  fail "something else already answers on port $port. Set VERIFY_NOAM_PORT to a free port"
fi

# 1. Postgres must be up. This script never starts or stops it: it may be shared.
pg_host="$(printf '%s' "$pg_base" | sed -E 's#^[a-z]+://([^@]*@)?([^:/]+).*#\2#')"
pg_port="$(printf '%s' "$pg_base" | sed -nE 's#^[a-z]+://([^@]*@)?[^:/]+:([0-9]+).*#\2#p')"
pg_isready -h "$pg_host" -p "${pg_port:-5432}" >/dev/null 2>&1 \
  || fail "Postgres is not answering at $pg_host:${pg_port:-5432}. Start it (app/apps/server: pnpm run db:up) and run this again"

# 2. Dependencies. A fresh clone has none; an install also installs the git guards.
[ -d "$app/node_modules" ] || (say "installing dependencies"; cd "$app" && pnpm install --frozen-lockfile)

# 3. The scratch database: created if missing, migrated, seeded.
psql "$pg_base/postgres" -tAc "SELECT 1 FROM pg_database WHERE datname = '$db'" | grep -q 1 \
  || psql "$pg_base/postgres" -qc "CREATE DATABASE \"$db\"" >/dev/null
say "migrating $db"
(cd "$server_dir" && DATABASE_URL="$database_url" pnpm exec tsx src/db/migrate.ts >"$state/migrate.log" 2>&1) \
  || fail "migrations failed, see $state/migrate.log"
case "$seed" in
  demo)  say "seeding the demo workspace (about a minute)"; seed_args=(--reset) ;;
  quick) say "seeding the quick demo workspace"; seed_args=(--reset --quick) ;;
  none)  seed_args=() ;;
  *) fail "VERIFY_NOAM_SEED must be demo, quick or none: $seed" ;;
esac
if [ "$seed" != none ]; then
  (cd "$server_dir" && DATABASE_URL="$database_url" pnpm exec tsx scripts/demo/seed-demo-org.ts "${seed_args[@]}" \
    >"$state/seed.log" 2>&1) || fail "the demo seed failed, see $state/seed.log"
fi

# 4. The web bundle the server serves. Stale when older than the HEAD commit or than any
#    input of the web build: everything under app/apps/desktop (its config, public/, src/...)
#    except the bundle itself, the Rust shell and node_modules, plus app/packages/ and the
#    workspace's own config files.
head_time="$(git -C "$repo" log -1 --format=%ct)"
bundle="$desktop_dir/dist-web/index.html"
bundle_time=0
[ -f "$bundle" ] && bundle_time="$(date -r "$bundle" +%s 2>/dev/null || stat -c %Y "$bundle")"
if [ "${VERIFY_NOAM_BUILD:-0}" = 1 ] || [ "$bundle_time" -lt "$head_time" ] \
   || [ -n "$(find "$desktop_dir" "$app/packages" "$app/package.json" "$app/pnpm-lock.yaml" \
          \( -path "$desktop_dir/dist-web" -o -path "$desktop_dir/src-tauri" -o -name node_modules \) -prune \
          -o -type f -newer "$bundle" -print -quit 2>/dev/null)" ]; then
  say "building the web bundle"
  (cd "$app" && pnpm --filter desktop build:web >"$state/build-web.log" 2>&1) \
    || fail "build:web failed, see $state/build-web.log"
fi

# 5. The server, in its own process group so cleanup can stop all of it.
say "starting the server on $origin"
(
  cd "$server_dir"
  export DATABASE_URL="$database_url" PORT="$port" HOCUSPOCUS_PORT="$((port + 1))" \
    BETTER_AUTH_URL="$origin" WEB_APP_DIR="$desktop_dir/dist-web" NODE_ENV=development
  # Ask off (an empty key, which a .env cannot override), and nothing scheduled, so
  # seeded states hold still.
  export ASK_ANTHROPIC_API_KEY=
  export FRESHNESS_SWEEP_MINUTES=0 FACTORY_TRIGGER_POLL_SECONDS=0 SOURCES_POLL_SECONDS=0
  if command -v setsid >/dev/null 2>&1; then
    setsid pnpm exec tsx src/index.ts >"$state/server.log" 2>&1 < /dev/null &
  else
    # macOS has no setsid: perl's setpgrp gives the same new process group.
    perl -e 'setpgrp(0,0); exec @ARGV' pnpm exec tsx src/index.ts >"$state/server.log" 2>&1 < /dev/null &
  fi
  echo $! >"$state/server.pid"
)
source="$(source_fingerprint "$repo")"
[ -n "$source" ] || fail "could not fingerprint the checkout (needs git and sha256sum or shasum)"
{
  echo "origin=$origin"
  echo "port=$port"
  echo "database_url=$database_url"
  echo "repo=$repo"
  echo "head=$(git -C "$repo" rev-parse HEAD)"
  echo "source=$source"
  echo "seed=$seed"
  echo "started=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
} >"$state/instance.env"

# 6. Ready means a browser could sign in, not just that a port answers.
for _ in $(seq 1 150); do
  curl -fsS -o /dev/null --max-time 2 "$origin/health" 2>/dev/null && break
  kill -0 "$(cat "$state/server.pid")" 2>/dev/null || fail "the server exited, see $state/server.log"
  sleep 0.2
done
curl -fsS -o /dev/null --max-time 2 "$origin/health" || fail "no /health after 30 s, see $state/server.log"
if [ "$seed" != none ]; then
  code="$(curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -H "origin: $origin" \
    -d '{"email":"demo-owner@example.invalid","password":"demopass1234"}' "$origin/api/auth/sign-in/email")"
  [ "$code" = 200 ] || fail "the demo owner cannot sign in (HTTP $code), see $state/server.log"
fi
say "READY $origin (state $state, pid $(cat "$state/server.pid"))"
