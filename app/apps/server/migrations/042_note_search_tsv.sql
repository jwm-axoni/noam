-- Full-text search for the web client (`GET /api/vaults/:vaultId/search`,
-- `src/http/routes/search.ts`). ADDITIVE: a derived column on the existing
-- derived index, so there is still ONE search index (note_index) and nothing
-- the indexer writes changes.
--
-- `search_tsv` is a STORED generated column, so every write the indexer
-- already makes keeps it current, and a query never re-parses note bodies.
--
--   'simple' config  no stemming and no stopwords: vault text is in any
--                    language, and a language-specific dictionary would drop
--                    or mangle words it does not know. A whole word matches;
--                    a prefix does not (the route adds a title/path substring
--                    match for that).
--   left(…, 100000)  a tsvector is capped at 1 MB and to_tsvector RAISES past
--                    it, which here would fail the indexer's insert. 100k
--                    characters stays far below the cap for any script, and
--                    snippets are cut from the same window. The title is cut
--                    to 1000 characters for the same reason: notes.title has no
--                    length limit, and an over-long one would otherwise fail
--                    the indexer's insert (and this migration on existing rows).
--
-- No GIN index: the route intersects with the caller's readable set and ORs
-- the tsquery with title/path substring matches, so the planner would not use
-- one, and it would only add write cost to every index update.
--
-- The body still includes frontmatter, so a frontmatter value (a tag, a type)
-- finds its note; the snippet strips it.
ALTER TABLE note_index
  ADD COLUMN search_tsv tsvector
  GENERATED ALWAYS AS (
    to_tsvector('simple'::regconfig, left(coalesce(title, ''), 1000) || ' ' || left(content, 100000))
  ) STORED;
