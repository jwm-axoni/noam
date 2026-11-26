-- When each person last read each note, and what it said then (src/reads/).
--
-- Behind the web Ask's "What changed since I last read it": the page action
-- asks about the difference between the text a person last read and the text
-- now, and its "N edits" count is the saved versions since then.
--
--   note_reads       one row per (user, note). `seen_*` is the person's
--                    latest view (moved on every open and on leaving the
--                    page). `baseline_*` is frozen for a whole visit: when an
--                    open arrives more than a visit gap after the last view,
--                    the old `seen_*` becomes the baseline, so "since I last
--                    read it" means since the previous visit, not since this
--                    page load.
--   note_read_texts  the note text a read pointed at, stored ONCE per
--                    (note, sha256) however many people read that state, and
--                    removed when no read row points at it any more.
--
-- The text is only ever used for its own reader, through the Ask, after the
-- same read gates as the note itself (`readNote` as that reader), so losing
-- the note loses this too. A text whose note never reached the server, or
-- that is too long to keep, is stored as a NULL sha256 (an unknown read).

CREATE TABLE note_read_texts (
  doc_id   TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
  sha256   TEXT NOT NULL,
  content  TEXT NOT NULL,
  PRIMARY KEY (doc_id, sha256)
);

CREATE TABLE note_reads (
  user_id          TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  doc_id           TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
  vault_id         TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  seen_at          TIMESTAMPTZ NOT NULL,
  seen_sha256      TEXT,
  baseline_at      TIMESTAMPTZ,
  baseline_sha256  TEXT,
  PRIMARY KEY (user_id, doc_id)
);
-- The clean-up after each write ("does any read still point at this text?").
CREATE INDEX note_reads_doc_seen_idx ON note_reads (doc_id, seen_sha256);
CREATE INDEX note_reads_doc_baseline_idx ON note_reads (doc_id, baseline_sha256);
