#!/usr/bin/env bash
# Stop the instance launch.sh started, and only that: the server's own process group, by the
# pid it recorded. Never kills by process name. Keeps the evidence folder, and copies the
# server log into it first. Leaves Postgres running (it may be shared).
#
#   bash .claude/skills/verify-noam/scripts/cleanup.sh            # stop the server, keep the db
#   bash .claude/skills/verify-noam/scripts/cleanup.sh --drop-db  # also drop the scratch db
set -uo pipefail

port="${VERIFY_NOAM_PORT:-4510}"
state="${VERIFY_NOAM_STATE:-${TMPDIR:-/tmp}/verify-noam-$port}"
evidence="${VERIFY_NOAM_EVIDENCE:-${TMPDIR:-/tmp}/verify-noam-evidence}"

if [ ! -f "$state/instance.env" ]; then
  echo "cleanup: nothing recorded in $state"
  exit 0
fi
# shellcheck source=instance-lib.sh
. "$(dirname "$0")/instance-lib.sh"
database_url="$(instance_value database_url)"

pid="$(cat "$state/server.pid" 2>/dev/null || true)"
if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid"
  for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
  kill -0 "$pid" 2>/dev/null && kill -KILL -- "-$pid" 2>/dev/null
  echo "cleanup: stopped server process group $pid"
else
  echo "cleanup: server process ${pid:-?} was not running"
fi

mkdir -p "$evidence"
[ -f "$state/server.log" ] && cp "$state/server.log" "$evidence/server-$port.log"

if [ "${1:-}" = "--drop-db" ]; then
  db="${database_url##*/}"
  case "$db" in
    context_verify*) psql "${database_url%/*}/postgres" -qc "DROP DATABASE IF EXISTS \"$db\"" \
                       && echo "cleanup: dropped $db" ;;
    *) echo "cleanup: refusing to drop $db (not a context_verify* scratch db)" ;;
  esac
fi

rm -rf "$state"
echo "cleanup: removed $state; evidence kept in $evidence"
