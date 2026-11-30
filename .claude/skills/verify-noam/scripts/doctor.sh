#!/usr/bin/env bash
# Read-only: is the instance launch.sh started worth driving? Prints one OK/BAD line per
# check and exits 1 if any is BAD. Changes nothing, starts nothing.
#
#   bash .claude/skills/verify-noam/scripts/doctor.sh
#
# Reads $VERIFY_NOAM_STATE (default ${TMPDIR:-/tmp}/verify-noam-${VERIFY_NOAM_PORT:-4510}).
set -uo pipefail

port="${VERIFY_NOAM_PORT:-4510}"
state="${VERIFY_NOAM_STATE:-${TMPDIR:-/tmp}/verify-noam-$port}"
bad=0
ok() { printf 'OK   %s\n' "$*"; }
no() { printf 'BAD  %s\n' "$*"; bad=1; }

if [ ! -f "$state/instance.env" ]; then
  no "no instance recorded in $state (run launch.sh)"
  exit 1
fi
# shellcheck source=instance-lib.sh
. "$(dirname "$0")/instance-lib.sh"
origin="$(instance_value origin)"; repo="$(instance_value repo)"; head="$(instance_value head)"
seed="$(instance_value seed)"; database_url="$(instance_value database_url)"; recorded_source="$(instance_value source)"

pid="$(cat "$state/server.pid" 2>/dev/null || true)"
if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
  ok "server process $pid is alive"
else
  no "server process ${pid:-?} is not running (see $state/server.log)"
fi

# The port must be answered by OUR server: its log names the port it bound.
if curl -fsS --max-time 3 "$origin/health" 2>/dev/null | grep -q '"ok":true'; then
  if grep -q ":$port" "$state/server.log" 2>/dev/null; then
    ok "$origin/health answers and our server's log names port $port"
  else
    no "$origin/health answers, but our server's log never names port $port: another process may own it"
  fi
else
  no "$origin/health does not answer"
fi

# The served bundle is the one on disk (a rebuild after launch is fine; a different checkout is not).
served="$(curl -fsS --max-time 3 "$origin/" 2>/dev/null | grep -o 'assets/index-[A-Za-z0-9_-]*\.js' | head -1)"
on_disk="$(grep -o 'assets/index-[A-Za-z0-9_-]*\.js' "$repo/app/apps/desktop/dist-web/index.html" 2>/dev/null | head -1)"
if [ -n "$served" ] && [ "$served" = "$on_disk" ]; then
  ok "the web app served is this checkout's dist-web ($served)"
else
  no "the web app served (${served:-none}) is not this checkout's dist-web (${on_disk:-none})"
fi

now_head="$(git -C "$repo" rev-parse HEAD 2>/dev/null)"
if [ "$now_head" != "$head" ]; then
  no "checkout moved from ${head:0:12} to ${now_head:0:12} since launch: relaunch before you prove anything"
elif [ -z "$recorded_source" ]; then
  no "this instance recorded no source fingerprint (launched by an older launch.sh): relaunch"
elif [ "$(source_fingerprint "$repo")" != "$recorded_source" ]; then
  no "checkout has uncommitted changes under app/ since launch (still at ${head:0:12}): the server runs the old code, relaunch"
else
  ok "checkout is still at the commit and source it launched on (${head:0:12})"
fi

if [ "$seed" != none ]; then
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H 'content-type: application/json' \
    -H "origin: $origin" -d '{"email":"demo-owner@example.invalid","password":"demopass1234"}' \
    "$origin/api/auth/sign-in/email")"
  if [ "$code" = 200 ]; then ok "the demo owner can sign in"; else no "the demo owner cannot sign in (HTTP $code)"; fi
  notes="$(psql "$database_url" -tAc "SELECT count(*) FROM notes n JOIN vaults v ON v.id = n.vault_id JOIN organization o ON o.id = v.organization_id WHERE o.slug = 'demo-vault' AND n.deleted_at IS NULL" 2>/dev/null)"
  if [ "${notes:-0}" -gt 0 ] 2>/dev/null; then ok "the demo workspace holds $notes notes"; else no "the demo workspace has no notes"; fi
fi

exit "$bad"
