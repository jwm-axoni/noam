-- Saved filters (src/filters/): a person's own named lists of pages, drawn as
-- the web sidebar's "Filters" group. A filter is a name and up to eight rules
-- ("Type is Policy", "Team is HR", "Status is Needs review"), all of which a
-- page must meet.
--
-- A filter is PERSONAL: one person's, in one workspace's note collection. Only
-- that person reads, changes or deletes their rows (the routes take the user
-- id from the session, and the MCP tools from the token's person). It is a
-- view, never a grant: `notes-list?filterId=` narrows the caller's own
-- readable set and nothing else, so a rule can never show a page its owner
-- cannot already read.
--
-- `rules` is the validated array `parseFilterRules` returns:
--   [{ field: type|team|tag|status|owner|updated, op: is|is_not|within, value }]
-- A team is stored by its group id and a person by their user id ("me" is the
-- filter's owner), so a rename never breaks a rule. The CHECKs back up the
-- route's own validation.
CREATE TABLE saved_filters (
  id         TEXT PRIMARY KEY,
  vault_id   TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  name       TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  rules      JSONB NOT NULL CHECK (
               jsonb_typeof(rules) = 'array'
               AND jsonb_array_length(rules) BETWEEN 1 AND 8
               AND octet_length(rules::text) <= 8192
             ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A person's filters, oldest first (the order the sidebar lists them in).
CREATE INDEX saved_filters_owner_idx ON saved_filters (vault_id, user_id, created_at, id);
-- Two filters of one person never share a name, whatever the case.
CREATE UNIQUE INDEX saved_filters_name_idx ON saved_filters (vault_id, user_id, lower(name));
