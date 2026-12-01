-- Passage index (issue #200, epic #198): each note cut into heading-aware
-- chunks by the pure `@noam/contracts/chunks` chunker, for passage-level
-- keyword search now and embeddings next (#201).
--
-- A DERIVED index like note_index (migration 005): rebuilt from the canonical
-- Yjs state and `note_approvals`, so nothing here is the only copy of anything.
--
-- Keyed by doc_id, never by path. Two READINGS per note, indexed apart:
--   live      the note's current text (src/index/indexer.ts, debounced)
--   approved  the text of its current approval (newest note_approvals row),
--             so a published-only reader or an approved-first answer is
--             searched in the words that were approved, never the draft's.
--
-- `embedding` is plain JSONB and stays NULL until #201 fills it; this
-- migration needs no extension (pgvector is optional per #198). A re-chunk
-- keeps a chunk's embedding while its `chunk_id` and `content_hash` (hash of
-- the heading path + text an embedder sees) are unchanged, and clears it
-- otherwise.
--
-- Rows follow their note: hard deletes cascade through the FKs, and every
-- soft delete already calls `purgeNoteIndex`, which deletes them too (a
-- restored note is re-chunked by the indexer).
CREATE TABLE note_chunks (
  doc_id       TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
  reading      TEXT NOT NULL CHECK (reading IN ('live', 'approved')),
  chunk_id     TEXT NOT NULL,
  vault_id     TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  -- sha256 of the whole text this chunk was cut from (as read_note's revision).
  revision     TEXT NOT NULL,
  ordinal      INT NOT NULL,
  heading_path TEXT NOT NULL DEFAULT '',
  block_id     TEXT,
  text         TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  start_offset INT NOT NULL,
  end_offset   INT NOT NULL,
  note_type    TEXT,
  tags         TEXT[] NOT NULL DEFAULT '{}',
  -- Same 'simple' config and windows as note_index.search_tsv (migration 042).
  search_tsv   tsvector GENERATED ALWAYS AS (
    to_tsvector('simple'::regconfig, left(heading_path, 1000) || ' ' || left(text, 100000))
  ) STORED,
  embedder_id  TEXT,
  embedding    JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (doc_id, reading, chunk_id)
);
CREATE INDEX note_chunks_vault_idx ON note_chunks (vault_id, reading);
-- Chunk search filters by readable doc first, then matches words; with an OR
-- query over many chunks the index is what keeps the match cheap.
CREATE INDEX note_chunks_tsv_idx ON note_chunks USING gin (search_tsv);

-- What each (note, reading) was last chunked from, so the indexer and the
-- backfill can tell a current reading from a stale one without decoding the
-- note. A note with no text still gets a row (zero chunks, but current).
CREATE TABLE note_chunk_state (
  doc_id          TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
  reading         TEXT NOT NULL CHECK (reading IN ('live', 'approved')),
  vault_id        TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  revision        TEXT NOT NULL,
  title           TEXT NOT NULL,
  chunker_version INT NOT NULL,
  chunk_count     INT NOT NULL,
  chunked_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (doc_id, reading)
);
CREATE INDEX note_chunk_state_vault_idx ON note_chunk_state (vault_id);

-- The resumable backfill (src/index/chunk-backfill.ts): one row per vault,
-- walking its notes in doc_id order. `cursor` is the last doc_id done, so a
-- restart resumes after it, and a note whose readings are already current is
-- skipped without being decoded.
CREATE TABLE chunk_backfill (
  vault_id    TEXT PRIMARY KEY REFERENCES vaults (id) ON DELETE CASCADE,
  status      TEXT NOT NULL CHECK (status IN ('pending', 'running', 'done', 'failed')),
  cursor      TEXT NOT NULL DEFAULT '',
  total       INT NOT NULL DEFAULT 0,
  processed   INT NOT NULL DEFAULT 0,
  chunked     INT NOT NULL DEFAULT 0,
  failed      INT NOT NULL DEFAULT 0,
  last_error  TEXT,
  started_at  TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
