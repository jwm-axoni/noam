-- Reverse of migrations/033_managed_spaces_egress.sql. Lives OUTSIDE
-- migrations/ on purpose: the runner applies every *.sql in that directory.
--
--   psql "$DATABASE_URL" -1 -f scripts/rollback/033_managed_spaces_egress.down.sql
--
-- Data loss on rollback: managed-folder markers, the egress allowlist, every
-- service identity and its tokens, run taint, and the egress audit. The agent
-- participant rows the identities acted as are left (deactivated or not).
BEGIN;

-- Dropping the table drops its triggers (no_update_delete, no_truncate).
DROP TABLE IF EXISTS egress_audit;
DROP FUNCTION IF EXISTS egress_audit_append_only();
DROP TABLE IF EXISTS egress_taint;
DROP TABLE IF EXISTS service_tokens;
DROP TABLE IF EXISTS service_identity_folders;
DROP TABLE IF EXISTS service_identities;
DROP TABLE IF EXISTS egress_allowlist;
DROP TABLE IF EXISTS managed_folders;
DELETE FROM _migrations WHERE name = '033_managed_spaces_egress.sql';

COMMIT;
