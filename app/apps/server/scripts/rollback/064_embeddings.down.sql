-- Reverse of migrations/064_embeddings.sql. Kept OUT of migrations/, whose
-- runner applies every *.sql it finds. The vectors stay in
-- note_chunks.embedding (a column of 062), as do any HNSW indexes on it; the
-- pgvector extension is left installed. egress_audit is append-only, so rows
-- the embedding worker wrote are kept and the narrower checks are restored
-- NOT VALID (they bind new rows only).
--
--   psql "$DATABASE_URL" -1 -f scripts/rollback/064_embeddings.down.sql
BEGIN;

DROP TABLE IF EXISTS embedding_jobs;
DROP TABLE IF EXISTS embedding_settings;
DROP INDEX IF EXISTS note_chunks_embed_queue_idx;
ALTER TABLE note_chunks
  DROP COLUMN IF EXISTS embedding_state,
  DROP COLUMN IF EXISTS embedding_attempts,
  DROP COLUMN IF EXISTS embedding_next_retry_at,
  DROP COLUMN IF EXISTS embedding_error,
  DROP COLUMN IF EXISTS embedding_policy_key;
ALTER TABLE egress_audit DROP CONSTRAINT IF EXISTS egress_audit_actor_kind_check;
ALTER TABLE egress_audit ADD CONSTRAINT egress_audit_actor_kind_check
  CHECK (actor_kind IN ('user', 'service', 'agent_token', 'user_token', 'oauth')) NOT VALID;
ALTER TABLE egress_audit DROP CONSTRAINT IF EXISTS egress_audit_action_check;
ALTER TABLE egress_audit ADD CONSTRAINT egress_audit_action_check
  CHECK (action IN ('public_link', 'export', 'share', 'read', 'write', 'move')) NOT VALID;
DELETE FROM _migrations WHERE name = '064_embeddings.sql';

COMMIT;
