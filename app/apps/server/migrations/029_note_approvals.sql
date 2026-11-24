-- Note approvals: a reviewer's decision, bound to the exact text they reviewed.
--
-- Its own table ON PURPOSE. `note_versions` is pruned to the newest 50 per note
-- and the CRDT update log is compacted away, so neither can hold "the approved
-- text" durably: a busy note would silently lose its approved wording. Nothing
-- prunes or compacts this table.
--
-- Append-only: an approval is never updated or deleted by the app. The CURRENT
-- approval of a note is its newest row; older rows are the decision history.
--
-- `content` is MARKDOWN TEXT (never Yjs bytes, same reasoning as migration 016)
-- and `revision` is its sha256 — the same value `read_note` hands out as
-- `revision` (`revisionOf` in src/mcp/doc-writer.ts), so "approved" always names
-- one exact body.

CREATE TABLE note_approvals (
  id          BIGSERIAL PRIMARY KEY,
  -- No FK on doc_id, like note_versions: a note is soft-deleted (and can be
  -- restored by a vault revert), so its approvals must outlive that churn.
  doc_id      TEXT NOT NULL,
  vault_id    TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  revision    TEXT NOT NULL,
  content     TEXT NOT NULL,
  approved_by TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- "What is the current approval of this note" is the only hot read.
CREATE INDEX note_approvals_doc_idx ON note_approvals (doc_id, id DESC);
