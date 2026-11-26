-- Inline comments on notes (src/comments/).
--
--   comment_threads  one per highlighted range (or the whole page when the
--                    anchor quote is NULL). The anchor is text, never a
--                    position the server must keep in step with edits:
--                    `quote` is the highlighted text, `prefix`/`suffix` the
--                    text around it at the time, so a client can find it again
--                    after edits. `anchor_rel` is optional opaque client data
--                    (Yjs relative positions) the web uses first when it
--                    still resolves; the server only stores and returns it.
--   comments         the thread's messages, oldest first. The first one is
--                    the thread's opening comment.
--
-- Comments are NOT part of the note's markdown: the .md file, the CRDT, the
-- search index, approvals and exports never see them. Who may read them is who
-- may read the note (`effectivePermission`), checked on every request.
--
-- Authorship: `author_user_id` is the accountable person (NULL for a service
-- identity, which has no user), `author_participant_id` the participant row
-- that wrote it (an agent's row when an agent token or service identity did).
-- `via` says which way in it came: the web app or MCP.

CREATE TABLE comment_threads (
  id                    TEXT PRIMARY KEY,
  org_id                TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  vault_id              TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  doc_id                TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
  quote                 TEXT CHECK (quote IS NULL OR (length(quote) BETWEEN 1 AND 1000)),
  prefix                TEXT NOT NULL DEFAULT '' CHECK (length(prefix) <= 64),
  suffix                TEXT NOT NULL DEFAULT '' CHECK (length(suffix) <= 64),
  anchor_rel            TEXT CHECK (anchor_rel IS NULL OR length(anchor_rel) <= 2048),
  created_by            TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  created_participant   TEXT REFERENCES participants (id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at           TIMESTAMPTZ,
  resolved_by           TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  resolved_participant  TEXT REFERENCES participants (id) ON DELETE SET NULL,
  deleted_at            TIMESTAMPTZ
);
CREATE INDEX comment_threads_doc_idx ON comment_threads (doc_id, created_at) WHERE deleted_at IS NULL;

CREATE TABLE comments (
  id                    TEXT PRIMARY KEY,
  thread_id             TEXT NOT NULL REFERENCES comment_threads (id) ON DELETE CASCADE,
  doc_id                TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
  author_user_id        TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  author_participant_id TEXT REFERENCES participants (id) ON DELETE SET NULL,
  via                   TEXT NOT NULL CHECK (via IN ('web', 'mcp')),
  body                  TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  -- user ids the body @mentions (validated as members of the org when written).
  mentions              TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(mentions) <= 20),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  edited_at             TIMESTAMPTZ,
  deleted_at            TIMESTAMPTZ
);
CREATE INDEX comments_thread_idx ON comments (thread_id, created_at);
