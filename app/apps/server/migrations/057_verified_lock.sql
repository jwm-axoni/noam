-- The verified lock (src/governance/verified-lock.ts): a page outside every
-- knowledge base and every personal space whose badge says Verified opens
-- read-only, and editing it sends it back to review.
--
--   note_lifecycle.origin   why a page is in review. NULL = someone asked for
--                           a review (POST /lifecycle request_review, a
--                           knowledge base's Submit for review);
--                           'edited_after_verified' = it was edited while it
--                           was verified, which the server records on the
--                           first real change. Only that origin may also be
--                           ended by a reviewer's "Still accurate" (a
--                           recurring check has nothing to approve).
--   verified_edit_unlocks   one row per knowing "Edit page" (the web's
--                           confirm) or `editVerified: true` (an agent): who
--                           chose to edit a verified page, when, and how. An
--                           audit trail only; it grants nothing and the lock
--                           never reads it.
--
-- Idempotent: a dev database that ran this file under its first number (055,
-- before main took 055/056) already has both, and migrates cleanly.

ALTER TABLE note_lifecycle
  ADD COLUMN IF NOT EXISTS origin TEXT CHECK (origin IS NULL OR (origin = 'edited_after_verified' AND state = 'in_review'));

CREATE TABLE IF NOT EXISTS verified_edit_unlocks (
  id             BIGSERIAL PRIMARY KEY,
  doc_id         TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
  org_id         TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id        TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  participant_id TEXT,
  channel        TEXT NOT NULL CHECK (channel IN ('web', 'mcp', 'http')),
  unlocked_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS verified_edit_unlocks_doc_idx ON verified_edit_unlocks (doc_id, unlocked_at DESC);
