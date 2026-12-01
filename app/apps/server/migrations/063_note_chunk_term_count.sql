-- BM25 document length for the passage index (issue #230).
--
-- `length(tsvector)` counts DISTINCT lexemes, so a chunk that repeats one
-- filler word 200 times looked as short as "target filler" and its repeated
-- query word was never discounted for length. `term_count` is the number of
-- term OCCURRENCES (the sum of each lexeme's positions), which is what BM25's
-- `dl` and `avgdl` mean. Stored, so search reads one integer per chunk instead
-- of unnesting every candidate's tsvector.
--
-- Postgres keeps at most 256 positions per lexeme, so a word repeated more
-- often than that counts 256 times; a lexeme with no positions counts once.
CREATE FUNCTION tsvector_term_count(tsvector) RETURNS INT
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  AS $$ SELECT coalesce(sum(coalesce(array_length(u.positions, 1), 1)), 0)::int FROM unnest($1) AS u $$;

-- The same expression as `search_tsv` (a generated column cannot read another).
ALTER TABLE note_chunks ADD COLUMN term_count INT GENERATED ALWAYS AS (
  tsvector_term_count(to_tsvector('simple'::regconfig, left(heading_path, 1000) || ' ' || left(text, 100000)))
) STORED;
