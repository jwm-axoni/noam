-- Factories: a repeatable, server-side job a team can submit, inspect, maintain
-- and improve (for example a weekly project update). See src/factory/.
--
--   factories            one per job: org, vault, owner, status, output folder
--   factory_recipes      immutable published versions (instructions, source
--                        selector, output template)
--   factory_recipe_pins  which version runs; the NEWEST row is the pin, so a
--                        rollback is a new row naming an older version
--   factory_requests     the queue (+ the lease of the attempt that holds it)
--   factory_attempts     one row per try, with the recipe version it used
--   factory_sources      every note an attempt read, with its revision and
--                        approval status AT READ TIME
--   factory_drafts       the produced markdown (at most ONE per request)
--   factory_reviews      approve/reject bound to the draft revision seen (ONE
--                        per request)
--   factory_receipts     the publication of an approved draft (ONE per request)
--   factory_eval_cases   a rejected draft kept as a test for later versions
--   factory_eval_runs / factory_eval_results   dry runs of a version over them
--
-- Exactly-once is enforced HERE, by unique constraints, not only by the code:
-- a crashed and retried worker or a double-clicked approve hits a constraint.

CREATE TABLE factories (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  vault_id         TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  -- The factory reads AS its owner. Null once that account is deleted, which
  -- stops the factory (the worker fails its requests) rather than reading as
  -- nobody in particular.
  owner_user_id    TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  -- Folders are hard-deleted; a factory whose output folder is gone refuses to
  -- publish (409 output_folder_missing) instead of writing to the vault root.
  output_folder_id TEXT REFERENCES folders (id) ON DELETE SET NULL,
  created_by       TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX factories_vault_name_uq ON factories (vault_id, lower(name));
CREATE INDEX factories_org_idx ON factories (organization_id);

CREATE TABLE factory_recipes (
  id               BIGSERIAL PRIMARY KEY,
  factory_id       TEXT NOT NULL REFERENCES factories (id) ON DELETE CASCADE,
  version          INTEGER NOT NULL CHECK (version >= 1),
  instructions     TEXT NOT NULL,
  -- { query?: <query_knowledge input minus vaultId>, docIds?: string[], maxSources?: int }
  source_selector  JSONB NOT NULL,
  output_template  TEXT NOT NULL,
  -- The FactoryGenerator id (src/factory/generator.ts). Only the deterministic
  -- built-in exists today.
  generator        TEXT NOT NULL DEFAULT 'builtin:assemble',
  published_by     TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  published_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (factory_id, version)
);

-- A published version is immutable: what a receipt says ran must still be
-- what that version says. Deleting the factory still cascades (no DELETE rule).
-- The one UPDATE let through is the FK's own ON DELETE SET NULL on
-- `published_by` (deleting the account that published it): attribution goes,
-- every other column must be unchanged.
CREATE FUNCTION factory_recipes_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.published_by IS NULL AND OLD.published_by IS NOT NULL
     AND (to_jsonb(NEW) - 'published_by') = (to_jsonb(OLD) - 'published_by') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'factory_recipes rows are immutable once published (publish a new version)';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER factory_recipes_no_update
  BEFORE UPDATE ON factory_recipes
  FOR EACH ROW EXECUTE FUNCTION factory_recipes_immutable();

CREATE TABLE factory_recipe_pins (
  id               BIGSERIAL PRIMARY KEY,
  factory_id       TEXT NOT NULL REFERENCES factories (id) ON DELETE CASCADE,
  recipe_version   INTEGER NOT NULL,
  -- 'pin' moves forward (or is the first pin), 'rollback' names an older version.
  kind             TEXT NOT NULL CHECK (kind IN ('pin', 'rollback')),
  pinned_by        TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  pinned_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (factory_id, recipe_version) REFERENCES factory_recipes (factory_id, version)
);
CREATE INDEX factory_recipe_pins_current_idx ON factory_recipe_pins (factory_id, id DESC);

CREATE TABLE factory_requests (
  id               TEXT PRIMARY KEY,
  factory_id       TEXT NOT NULL REFERENCES factories (id) ON DELETE CASCADE,
  submitted_by     TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  submitted_via    TEXT NOT NULL CHECK (submitted_via IN ('ui', 'mcp', 'api')),
  inputs           JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key  TEXT,
  status           TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (
                     'queued', 'running', 'draft_ready', 'approved',
                     'rejected', 'failed', 'cancelled')),
  -- Bound at the FIRST claim from the factory's pin, then reused by every
  -- later attempt, so a retry runs the same recipe as the try it replaces.
  recipe_version   INTEGER,
  -- The fencing token: the attempt number that currently holds the lease.
  -- Every write an attempt makes is conditional on it still matching.
  attempt_count    INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 3,
  lease_owner      TEXT,
  lease_expires_at TIMESTAMPTZ,
  last_error       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at     TIMESTAMPTZ
);
-- A retried submit with the same key returns the first request (NULL keys are distinct).
-- An idempotency key is scoped to its SUBMITTER: another member reusing the
-- same key gets their own request, never someone else's.
CREATE UNIQUE INDEX factory_requests_idem_uq ON factory_requests (factory_id, submitted_by, idempotency_key);
CREATE INDEX factory_requests_factory_idx ON factory_requests (factory_id, created_at DESC);
-- The claim scan: queued work, and running work whose lease may have expired.
CREATE INDEX factory_requests_claim_idx ON factory_requests (status, created_at)
  WHERE status IN ('queued', 'running');

CREATE TABLE factory_attempts (
  id               BIGSERIAL PRIMARY KEY,
  request_id       TEXT NOT NULL REFERENCES factory_requests (id) ON DELETE CASCADE,
  attempt_number   INTEGER NOT NULL,
  worker_id        TEXT NOT NULL,
  recipe_version   INTEGER NOT NULL,
  status           TEXT NOT NULL DEFAULT 'running' CHECK (status IN (
                     'running', 'succeeded', 'failed', 'abandoned', 'paused', 'cancelled')),
  -- Last step reached: claimed → sources_read → draft_written.
  step             TEXT NOT NULL DEFAULT 'claimed',
  lease_expires_at TIMESTAMPTZ NOT NULL,
  skipped_sources  INTEGER NOT NULL DEFAULT 0,
  -- How many factory_sources rows this attempt recorded, written in the SAME
  -- transaction as those rows. NULL until then. A reader that sees a draft
  -- whose attempt's visible source rows do not add up to this treats the draft
  -- as restricted (fail closed), so "no rows visible" never means "nothing to
  -- check" unless the attempt really read zero sources.
  source_count     INTEGER,
  error            TEXT,
  started_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at      TIMESTAMPTZ,
  UNIQUE (request_id, attempt_number)
);

CREATE TABLE factory_sources (
  id                BIGSERIAL PRIMARY KEY,
  attempt_id        BIGINT NOT NULL REFERENCES factory_attempts (id) ON DELETE CASCADE,
  request_id        TEXT NOT NULL REFERENCES factory_requests (id) ON DELETE CASCADE,
  ordinal           INTEGER NOT NULL,
  -- No FK: the trace must outlive a source note's deletion.
  doc_id            TEXT NOT NULL,
  rel_path          TEXT NOT NULL,
  title             TEXT NOT NULL,
  -- sha256 of the live body read — the same value read_note returns as `revision`.
  revision          TEXT NOT NULL,
  approval_status   TEXT NOT NULL CHECK (approval_status IN ('approved', 'draft', 'none')),
  approved_revision TEXT,
  -- Which text the generator used: the approved text, or the live text.
  used_text         TEXT NOT NULL CHECK (used_text IN ('approved', 'live')),
  read_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (attempt_id, doc_id)
);
CREATE INDEX factory_sources_request_idx ON factory_sources (request_id);

CREATE TABLE factory_drafts (
  id               TEXT PRIMARY KEY,
  -- ONE draft per request: a retried attempt can never produce a second one.
  request_id       TEXT NOT NULL UNIQUE REFERENCES factory_requests (id) ON DELETE CASCADE,
  attempt_id       BIGINT NOT NULL REFERENCES factory_attempts (id) ON DELETE CASCADE,
  recipe_version   INTEGER NOT NULL,
  generator        TEXT NOT NULL,
  content          TEXT NOT NULL,
  revision         TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE factory_reviews (
  id               BIGSERIAL PRIMARY KEY,
  -- ONE decision per request: a second approve (or approve-after-reject) is refused.
  request_id       TEXT NOT NULL UNIQUE REFERENCES factory_requests (id) ON DELETE CASCADE,
  draft_id         TEXT NOT NULL REFERENCES factory_drafts (id) ON DELETE CASCADE,
  decision         TEXT NOT NULL CHECK (decision IN ('approve', 'reject')),
  -- The draft revision the reviewer saw (their expectedRevision).
  draft_revision   TEXT NOT NULL,
  reviewer_id      TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  reason           TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE factory_receipts (
  id               BIGSERIAL PRIMARY KEY,
  -- ONE publication per request.
  request_id       TEXT NOT NULL UNIQUE REFERENCES factory_requests (id) ON DELETE CASCADE,
  review_id        BIGINT NOT NULL REFERENCES factory_reviews (id) ON DELETE CASCADE,
  vault_id         TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  note_id          TEXT NOT NULL,
  rel_path         TEXT NOT NULL,
  revision         TEXT NOT NULL,
  recipe_version   INTEGER NOT NULL,
  -- [{ docId, revision, approvalStatus }] — the trace, frozen with the receipt.
  sources          JSONB NOT NULL,
  -- 'pending' between the note row and its content landing; the worker's
  -- publication sweep finishes a pending one (idempotently).
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published')),
  -- Set when published: true if the draft is the note's body, false if the
  -- note already held other text (a human edit landed first) and the draft
  -- was left unwritten. NULL while pending.
  body_written     BOOLEAN,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at     TIMESTAMPTZ
);
CREATE INDEX factory_receipts_pending_idx ON factory_receipts (status) WHERE status = 'pending';

CREATE TABLE factory_eval_cases (
  id               TEXT PRIMARY KEY,
  factory_id       TEXT NOT NULL REFERENCES factories (id) ON DELETE CASCADE,
  -- One case per rejected request.
  request_id       TEXT UNIQUE REFERENCES factory_requests (id) ON DELETE SET NULL,
  recipe_version   INTEGER NOT NULL,
  inputs           JSONB NOT NULL,
  rejected_output  TEXT NOT NULL,
  rejected_revision TEXT NOT NULL,
  reason           TEXT NOT NULL,
  -- { mustInclude?: string[], mustNotInclude?: string[], differsFromRejected?: bool,
  --   minSources?: int, maxChars?: int }
  expected         JSONB NOT NULL,
  created_by       TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX factory_eval_cases_factory_idx ON factory_eval_cases (factory_id, created_at);

CREATE TABLE factory_eval_runs (
  id               BIGSERIAL PRIMARY KEY,
  factory_id       TEXT NOT NULL REFERENCES factories (id) ON DELETE CASCADE,
  recipe_version   INTEGER NOT NULL,
  passed           INTEGER NOT NULL,
  failed           INTEGER NOT NULL,
  run_by           TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (factory_id, recipe_version) REFERENCES factory_recipes (factory_id, version)
);

CREATE TABLE factory_eval_results (
  id               BIGSERIAL PRIMARY KEY,
  run_id           BIGINT NOT NULL REFERENCES factory_eval_runs (id) ON DELETE CASCADE,
  case_id          TEXT NOT NULL REFERENCES factory_eval_cases (id) ON DELETE CASCADE,
  passed           BOOLEAN NOT NULL,
  -- [{ check, detail }] for every expectation that did not hold.
  failures         JSONB NOT NULL,
  output_revision  TEXT NOT NULL,
  -- [{ docId, revision }] the dry run read.
  sources          JSONB NOT NULL,
  UNIQUE (run_id, case_id)
);
