-- Reverse of migrations/041_agent_principals.sql. Kept OUT of migrations/,
-- whose runner applies every *.sql it finds. Agent share rows are deleted
-- (they grant nothing once the principal type is gone).
--
--   psql "$DATABASE_URL" -1 -f scripts/rollback/041_agent_principals.down.sql
BEGIN;

DROP TRIGGER IF EXISTS participants_agent_deactivated_trg ON participants;
DROP FUNCTION IF EXISTS participants_agent_deactivated();
ALTER TABLE factory_drafts DROP COLUMN IF EXISTS run_as_participant_id;
ALTER TABLE factories DROP COLUMN IF EXISTS run_as_participant_id;
ALTER TABLE notes DROP COLUMN IF EXISTS created_participant;
DELETE FROM shares WHERE principal_type = 'agent';
ALTER TABLE shares DROP CONSTRAINT IF EXISTS shares_agent_grant_only_chk;
ALTER TABLE shares DROP CONSTRAINT IF EXISTS shares_principal_type_check;
ALTER TABLE shares
  ADD CONSTRAINT shares_principal_type_check
  CHECK (principal_type IN ('user', 'org', 'group'));
DELETE FROM _migrations WHERE name = '041_agent_principals.sql';

COMMIT;
