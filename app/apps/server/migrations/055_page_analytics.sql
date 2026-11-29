-- Page and usage analytics (src/analytics/): how many people read a page, how
-- often, and whether they found it helpful.
--
--   page_view_days  one row per (page, person, day) with how many times that
--                   person opened the page that day. Counted on every `open`
--                   the reads route records (POST /api/notes/:id/reads), so a
--                   view is a visit start, not a keystroke. Kept per person so
--                   "people" can be counted over any window, and so a person's
--                   rows go with the person (ON DELETE CASCADE). Names are
--                   only ever shown to the page's owner and workspace admins;
--                   the workspace Usage report reads counts only.
--   page_feedback   one vote per (page, person): helpful yes/no, plus an
--                   optional short note on a "no" for the page's owner.
--                   Changing a vote replaces it; clearing deletes it.
CREATE TABLE page_view_days (
  doc_id    TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
  user_id   TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  vault_id  TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  day       DATE NOT NULL,
  views     INTEGER NOT NULL DEFAULT 1 CHECK (views > 0),
  last_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (doc_id, user_id, day)
);
CREATE INDEX page_view_days_vault_day_idx ON page_view_days (vault_id, day);
CREATE INDEX page_view_days_doc_day_idx ON page_view_days (doc_id, day);

CREATE TABLE page_feedback (
  doc_id     TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  vault_id   TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  helpful    BOOLEAN NOT NULL,
  note       TEXT CHECK (note IS NULL OR length(note) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (doc_id, user_id)
);
CREATE INDEX page_feedback_vault_idx ON page_feedback (vault_id, updated_at);
