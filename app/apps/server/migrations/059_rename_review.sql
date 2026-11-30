-- Renaming a verified page sends it back to review (src/governance/rename-review.ts).
--
-- A new name breaks every [[link]] to the page, so by default a rename of a
-- page whose badge says Verified (`verified-lock.ts isVerifiedLocked`) puts it
-- in review exactly like a text edit: `note_lifecycle` in_review, origin
-- `edited_after_verified`, now with the name it had.
--
--   note_lifecycle.renamed_from   the page's path before the first rename that
--                                 sent it (or kept it) in review; NULL when
--                                 the review is for a text edit only. Cleared
--                                 with the row when the review ends.
--   note_lifecycle.renamed_by/_at who made that rename and when (the review's
--                                 own set_by is the first editor, which may
--                                 be someone else on a stacked review).
--   space_rename_review           per space: whether renames go to review.
--                                 One row per (vault, team); group_id NULL is
--                                 the company space. No row = on (the default).
--                                 A page reads its team's row (the team a list
--                                 row names, `groups/note-teams.ts`), else the
--                                 company's, else the default.

ALTER TABLE note_lifecycle ADD COLUMN IF NOT EXISTS renamed_from TEXT;
ALTER TABLE note_lifecycle ADD COLUMN IF NOT EXISTS renamed_by TEXT REFERENCES "user" (id) ON DELETE SET NULL;
ALTER TABLE note_lifecycle ADD COLUMN IF NOT EXISTS renamed_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS space_rename_review (
  id                  BIGSERIAL PRIMARY KEY,
  org_id              TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  vault_id            TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  group_id            TEXT REFERENCES groups (id) ON DELETE CASCADE,
  renames_need_review BOOLEAN NOT NULL DEFAULT true,
  updated_by          TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS space_rename_review_company_uq ON space_rename_review (vault_id) WHERE group_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS space_rename_review_team_uq ON space_rename_review (vault_id, group_id) WHERE group_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS space_rename_review_org_idx ON space_rename_review (org_id);
