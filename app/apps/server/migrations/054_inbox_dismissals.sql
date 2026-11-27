-- The Inbox's "To sort" list (src/inbox/): the pages a person, or an agent
-- acting for them, made in the last 30 days that have no type yet. Nothing is
-- stored for the list itself: it is read off `notes` each time. This table
-- holds only a person's "leave it without a type", which takes one page out of
-- THEIR list. It is a view choice, never a grant, and it goes with the page
-- and with the account.

CREATE TABLE inbox_dismissals (
  user_id      TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  doc_id       TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
  dismissed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, doc_id)
);
CREATE INDEX inbox_dismissals_doc_idx ON inbox_dismissals (doc_id);
