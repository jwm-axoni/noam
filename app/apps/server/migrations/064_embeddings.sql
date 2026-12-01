-- Embeddings for the passage index (issue #201, epic #198): each workspace
-- may turn on "meaning search", and its admin picks the embedder: the
-- built-in model (runs in the server, on CPU) or an OpenAI-compatible
-- endpoint the company controls. Nothing is embedded until they do.
--
-- Runs on plain Postgres. pgvector is OPTIONAL: when the extension can be
-- installed it is (below), and vector search uses it (`halfvec` with an HNSW
-- index per embedder, made at runtime by src/index/vector-index.ts); without
-- it, vectors are still stored as JSONB in note_chunks.embedding and keyword
-- search carries on alone.

-- 1. One row per workspace: the switch, the chosen embedder and its state.
--    The API key is AES-256-GCM (src/index/embedding-settings.ts) and is never
--    returned by any route or tool. `fingerprint` = `<adapter>:<model>:<dim>`,
--    what every stored vector records as `note_chunks.embedder_id`; it is NULL
--    while the dimension is not known yet (learned from the endpoint).
--    `vectors_purge_after`: set when the switch goes off; the worker deletes
--    the vectors once it passes, and turning back on first clears it.
CREATE TABLE embedding_settings (
  org_id              TEXT PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  enabled             BOOLEAN NOT NULL DEFAULT false,
  adapter             TEXT NOT NULL DEFAULT 'none' CHECK (adapter IN ('none', 'local', 'openai')),
  model               TEXT,
  base_url            TEXT,
  api_key_enc         TEXT,
  dim                 INT CHECK (dim BETWEEN 1 AND 4000),
  fingerprint         TEXT,
  -- Bumped on every change, so a worker holding an older embedder writes nothing.
  generation          INT NOT NULL DEFAULT 0,
  reembed_required    BOOLEAN NOT NULL DEFAULT false,
  vectors_purge_after TIMESTAMPTZ,
  -- A fixed code (e.g. `unauthorized`, `model_not_cached`), never upstream text.
  last_error          TEXT,
  last_error_at       TIMESTAMPTZ,
  updated_by          TEXT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (NOT enabled OR adapter <> 'none')
);

-- 2. The worker's lease, one row per workspace (src/index/embedding-worker.ts):
--    any number of instances may run the worker; a workspace is worked by the
--    one holding an unexpired lease, renewed by a heartbeat, so a crashed
--    instance's workspace is taken over once its lease runs out.
--    `next_run_at` is the workspace-wide backoff after a rate limit or outage.
CREATE TABLE embedding_jobs (
  org_id           TEXT PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  lease_owner      TEXT,
  lease_expires_at TIMESTAMPTZ,
  next_run_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  backoff_count    INT NOT NULL DEFAULT 0,
  last_run_at      TIMESTAMPTZ,
  last_error       TEXT,
  embedded_total   BIGINT NOT NULL DEFAULT 0,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Per chunk: where it stands with the embedder.
--      pending         waiting (new, changed, or the model changed)
--      embedded        `embedding` holds a vector of `embedder_id`
--      egress_blocked  a managed page whose space does not allow the external
--                      model: never sent, keyword-only; looked at again when
--                      the egress rules change (`embedding_policy_key`) or at
--                      `embedding_next_retry_at`
--      failed          the embedder refused or broke; retried with backoff at
--                      `embedding_next_retry_at` while attempts remain
--    `embedding_error` is a fixed code, never text.
ALTER TABLE note_chunks
  ADD COLUMN embedding_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (embedding_state IN ('pending', 'embedded', 'egress_blocked', 'failed')),
  ADD COLUMN embedding_attempts INT NOT NULL DEFAULT 0,
  ADD COLUMN embedding_next_retry_at TIMESTAMPTZ,
  ADD COLUMN embedding_error TEXT,
  ADD COLUMN embedding_policy_key TEXT;
UPDATE note_chunks SET embedding_state = 'embedded' WHERE embedding IS NOT NULL;
CREATE INDEX note_chunks_embed_queue_idx ON note_chunks (vault_id, embedding_state, embedding_next_retry_at);

-- 4. The embedding worker writes egress decisions too: a system actor, and
--    the `embed` action (page text sent to an embedding model).
ALTER TABLE egress_audit DROP CONSTRAINT egress_audit_actor_kind_check;
ALTER TABLE egress_audit ADD CONSTRAINT egress_audit_actor_kind_check
  CHECK (actor_kind IN ('user', 'service', 'agent_token', 'user_token', 'oauth', 'system'));
ALTER TABLE egress_audit DROP CONSTRAINT egress_audit_action_check;
ALTER TABLE egress_audit ADD CONSTRAINT egress_audit_action_check
  CHECK (action IN ('public_link', 'export', 'share', 'read', 'write', 'move', 'embed'));

-- 5. pgvector, when this Postgres has it and we may install it. Any refusal
--    (not installed, not permitted) is swallowed: the server checks for the
--    extension at runtime and reports `pgvectorAvailable: false`.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
    BEGIN
      CREATE EXTENSION IF NOT EXISTS vector;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'pgvector is available but could not be installed (%); vector search stays off', SQLERRM;
    END;
  END IF;
END
$$;
