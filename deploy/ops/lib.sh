# Shared helpers for backup.sh / restore.sh. Sourced, not run.
#
# Two ways to reach Postgres, picked the same way by every script:
#
#   1. DATABASE_URL is set   -> the host's own psql / pg_dump / pg_restore talk
#                               to it directly. Use client tools of the same
#                               major version as the server (16) or newer.
#   2. DATABASE_URL is unset -> the Compose bundle in deploy/compose: commands
#                               run inside its `postgres` container through
#                               `docker compose exec`, so the host needs only
#                               Docker. COMPOSE_FILE (one file or a list, as
#                               docker compose reads it) / COMPOSE_PROJECT_NAME /
#                               NOAM_PG_USER / NOAM_PG_DB override the defaults.

set -euo pipefail

OPS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# With COMPOSE_FILE set, docker compose reads it itself (lists included);
# otherwise point it at the bundle beside this folder.
NOAM_COMPOSE_FILE="${COMPOSE_FILE:-$OPS_DIR/../compose/docker-compose.yml}"
# The Compose bundle's role and database are named `thread` (the project's
# original name). Renaming them would orphan every existing volume, so they stay.
NOAM_PG_USER="${NOAM_PG_USER:-thread}"
NOAM_PG_DB="${NOAM_PG_DB:-thread}"

die() { echo "error: $*" >&2; exit 1; }
note() { echo "==> $*" >&2; }

using_url() { [[ -n "${DATABASE_URL:-}" ]]; }

target_label() {
  if using_url; then
    # Never print the password.
    echo "$DATABASE_URL" | sed -E 's#(://[^:/@]+):[^@]*@#\1:***@#'
  else
    echo "compose postgres ($NOAM_COMPOSE_FILE, db $NOAM_PG_DB)"
  fi
}

compose() {
  if [[ -n "${COMPOSE_FILE:-}" ]]; then docker compose "$@"
  else docker compose -f "$NOAM_COMPOSE_FILE" "$@"; fi
}

# pg <tool> [args...]  — run a Postgres client tool against the target, stdin
# and stdout passed through (binary-safe: `exec -T` allocates no TTY).
pg() {
  local tool="$1"; shift
  if using_url; then
    command -v "$tool" >/dev/null || die "$tool not found; install the PostgreSQL 16 client tools"
    case "$tool" in
      psql) "$tool" "$DATABASE_URL" "$@" ;;
      pg_dump) "$tool" --dbname="$DATABASE_URL" "$@" ;;
      pg_restore) "$tool" --dbname="$DATABASE_URL" "$@" ;;
      *) die "unknown tool $tool" ;;
    esac
  else
    command -v docker >/dev/null || die "docker not found, and DATABASE_URL is unset"
    case "$tool" in
      psql) compose exec -T postgres psql -U "$NOAM_PG_USER" -d "$NOAM_PG_DB" "$@" ;;
      pg_dump) compose exec -T postgres pg_dump -U "$NOAM_PG_USER" -d "$NOAM_PG_DB" "$@" ;;
      pg_restore) compose exec -T postgres pg_restore -U "$NOAM_PG_USER" -d "$NOAM_PG_DB" "$@" ;;
      *) die "unknown tool $tool" ;;
    esac
  fi
}

# fingerprint [snapshot] — one line per table: name, row count, and an
# order-independent hash of every row. Two databases with equal fingerprints
# hold the same rows byte for byte (bytea CRDT updates and blobs included).
# Output is sorted. With a snapshot id (from pg_export_snapshot) it reads that
# exact snapshot, which is how backup.sh fingerprints what it dumped even while
# the server keeps writing.
fingerprint() {
  local snap="${1:-}"
  {
    # Fix every setting that changes a value's text form, so a backup taken on
    # one server and restored on another (a different default TimeZone or
    # DateStyle, say) still fingerprints the same.
    echo "SET TimeZone = 'UTC'; SET DateStyle = 'ISO, MDY'; SET IntervalStyle = 'postgres'; SET extra_float_digits = 1; SET bytea_output = 'hex';"
    if [[ -n "$snap" ]]; then
      echo "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;"
      echo "SET TRANSACTION SNAPSHOT '$snap';"
    fi
    cat "$OPS_DIR/fingerprint.sql"
    [[ -n "$snap" ]] && echo "COMMIT;"
    true
  } | pg psql -X -q -At -v ON_ERROR_STOP=1 -f - | LC_ALL=C sort
}

sha256_of() {
  if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}
