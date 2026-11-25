-- Connected sources (src/sources/): import content from another system into a
-- target folder, and keep it updated on re-runs.
--
--   sources       one row per configured source: org + vault + target folder,
--                 the provider id, its NON-secret config (jsonb), its secret
--                 (an API token) AES-256-GCM encrypted in secret_enc and never
--                 returned by any route, the creator (imports are written as,
--                 and gated on, this user), an optional schedule and the
--                 last run's state.
--   source_items  one row per imported upstream item: external id -> doc_id.
--                 A re-run updates the SAME note (keyed by doc_id, never by
--                 path), skips it when nothing changed (content_hash) and
--                 refuses to overwrite a note edited in Noam since the last
--                 import (last_revision = sha256 of the body the import wrote).
--   source_runs   one row per run: status, counts, the report (gaps such as
--                 unmapped macros, pages missing upstream, conflicts) and error.

CREATE TABLE sources (
  id               TEXT PRIMARY KEY,
  org_id           TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  vault_id         TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  target_folder_id TEXT NOT NULL REFERENCES folders (id) ON DELETE CASCADE,
  provider         TEXT NOT NULL,
  name             TEXT NOT NULL,
  config           JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- base64(iv | tag | ciphertext); NULL when the provider needs no secret.
  secret_enc       TEXT,
  created_by       TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  enabled          BOOLEAN NOT NULL DEFAULT true,
  -- A page gone upstream is soft-deleted here only when this is on; otherwise
  -- the note stays and the run reports it as missing.
  delete_missing   BOOLEAN NOT NULL DEFAULT false,
  -- NULL = manual only. Ignored for providers that cannot pull on their own
  -- (an uploaded export).
  schedule_minutes INTEGER CHECK (schedule_minutes IS NULL OR schedule_minutes BETWEEN 15 AND 10080),
  next_run_at      TIMESTAMPTZ,
  last_run_at      TIMESTAMPTZ,
  last_run_status  TEXT,
  last_error       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX sources_org_idx ON sources (org_id, created_at);
CREATE INDEX sources_due_idx ON sources (next_run_at) WHERE enabled AND schedule_minutes IS NOT NULL;

CREATE TABLE source_items (
  source_id        TEXT NOT NULL REFERENCES sources (id) ON DELETE CASCADE,
  external_id      TEXT NOT NULL,
  doc_id           TEXT NOT NULL,
  external_version TEXT,
  content_hash     TEXT NOT NULL,
  last_revision    TEXT NOT NULL,
  upstream_url     TEXT,
  -- The path this source last ASKED for. A note is moved only when upstream
  -- changes this (a rename or re-parent), never back from where a person put it.
  planned_path     TEXT NOT NULL,
  missing_since    TIMESTAMPTZ,
  last_synced_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, external_id)
);
CREATE UNIQUE INDEX source_items_doc_uq ON source_items (source_id, doc_id);

CREATE TABLE source_runs (
  id           BIGSERIAL PRIMARY KEY,
  source_id    TEXT NOT NULL REFERENCES sources (id) ON DELETE CASCADE,
  trigger      TEXT NOT NULL CHECK (trigger IN ('manual', 'schedule', 'upload')),
  status       TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed')),
  counts       JSONB NOT NULL DEFAULT '{}'::jsonb,
  report       JSONB NOT NULL DEFAULT '{}'::jsonb,
  error        TEXT,
  started_by   TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ
);
CREATE INDEX source_runs_source_idx ON source_runs (source_id, id DESC);
