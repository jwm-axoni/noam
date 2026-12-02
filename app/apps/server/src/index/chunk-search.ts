import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { listPublishedReadableDocsInVault, listReadableDocsInVault } from "../permissions/vault-docs.js";
import { approvedTitleSql, type ChunkReading } from "./chunks.js";

/**
 * Keyword search over the passage index (migration 062), readable set FIRST.
 *
 * The caller says which notes may be searched and in which reading:
 *
 *   live      notes the caller reads live (their current text);
 *   approved  notes the caller may read ONLY as published (a knowledge base
 *             page for a published-only reader): only their approved chunks
 *             are searched, so a never-approved one finds nothing;
 *   approvedFirst  a note in `live` that has an approval is searched in its
 *             approved reading instead, as the Ask answers from approved text.
 *
 * "Approved" is always the CURRENT approval: an approved chunk counts only
 * while its revision is the note's newest note_approvals row's.
 *
 * Only chunks of those notes, in that reading, of live notes in this vault are
 * ever scored, so a chunk the caller may not read is never matched, counted
 * or returned. Works with `embedding IS NULL` everywhere: nothing here reads
 * an embedding (`hybrid-search.ts` fuses this with vectors).
 *
 * Ranking is BM25 over the chunk's `search_tsv` ('simple' config: heading
 * path + text), with the query's words OR'd so a natural-language question
 * matches the chunks holding its rarer words. Term statistics (document
 * frequency, average length) are taken over the caller's candidate chunks
 * only, so they cannot leak anything about chunks outside it. A chunk's length
 * is its count of term occurrences (`term_count`, migration 063), never its
 * distinct lexemes, so repeated filler is discounted. A short English
 * stopword list keeps "what"/"the" from matching every chunk; a query of only
 * such words keeps them.
 */

type Queryable = Pick<pg.Pool, "query">;

/** Most chunks one search returns: `HYBRID_MAX_PAGES` pages × 3 passages. */
export const CHUNK_SEARCH_MAX_K = 3000;
const K1 = 1.2;
const B = 0.75;

const STOPWORDS = new Set(
  (
    "a an and are as at be been but by can could did do does for from had has have how i if in into is it its " +
    "me my of on or our should so than that the their them then there these they this those to was we were " +
    "what when where which who whom why will with would you your about after any all also before between " +
    "both each get gets got more most must new not only other over same some such under up us very"
  ).split(" "),
);

export interface ChunkSearchHit {
  docId: string;
  reading: ChunkReading;
  chunkId: string;
  ordinal: number;
  headingPath: string;
  blockId: string | null;
  text: string;
  revision: string;
  score: number;
}

/** The query's searchable lexemes, as Postgres' 'simple' parser splits them. */
export async function queryLexemes(query: string, db: Queryable = defaultPool): Promise<string[]> {
  const { rows } = await db.query<{ lexeme: string }>(
    "SELECT DISTINCT lexeme FROM unnest(to_tsvector('simple'::regconfig, left($1, 1000))) ORDER BY lexeme",
    [query],
  );
  // A lexeme is used verbatim in a tsquery literal: keep quoting trivial.
  const all = rows.map((r) => r.lexeme).filter((l) => l.length > 0 && !/['\\]/.test(l));
  const kept = all.filter((l) => !STOPWORDS.has(l));
  return kept.length > 0 ? kept : all;
}

/**
 * The explicit web-search operators in a query, read the way
 * `websearch_to_tsquery` reads them, left to right:
 *
 *   `"a phrase"`  its words side by side; everything inside the quotes is the
 *                 phrase, a `-` or `or` included (an unclosed quote runs to
 *                 the end);
 *   `-word`, `-"a phrase"`  (a `-` that starts a term) excluded;
 *   `or`          (a bare word between terms) starts another alternative.
 *
 * Everything else stays a natural-language question whose words are OR'd
 * (`positive`, the text the passage lists rank by), so only what the person
 * spelled out as an operator constrains the result: a page must hold every
 * phrase of at least ONE alternative (`requiredAny`), and an alternative with
 * no phrase asks for nothing, so then no phrase is required at all. Exclusions
 * hold for the whole query.
 */
export interface QueryOperators {
  positive: string;
  /** Alternatives, each a list of phrases that must all hold; empty = none required. */
  requiredAny: string[][];
  excluded: string[];
}

export function queryOperators(query: string): QueryOperators {
  const excluded: string[] = [];
  const branches: string[][] = [[]];
  const positive: string[] = [];
  const n = query.length;
  let i = 0;
  const isSpace = (c: string) => /\s/.test(c);
  /** A quoted run from just after its opening quote; returns [text, next index]. */
  const quoted = (from: number): [string, number] => {
    const close = query.indexOf('"', from);
    return close < 0 ? [query.slice(from), n] : [query.slice(from, close), close + 1];
  };
  /** A bare word: up to whitespace or a quote. */
  const word = (from: number): [string, number] => {
    let j = from;
    while (j < n && !isSpace(query[j]) && query[j] !== '"') j++;
    return [query.slice(from, j), j];
  };
  while (i < n) {
    const c = query[i];
    if (isSpace(c)) {
      i++;
    } else if (c === '"') {
      const [text, next] = quoted(i + 1);
      const t = text.trim();
      if (t) {
        branches[branches.length - 1].push(t);
        positive.push(t);
      }
      i = next;
    } else if (c === "-" && i + 1 < n && !isSpace(query[i + 1])) {
      const [text, next] = query[i + 1] === '"' ? quoted(i + 2) : word(i + 1);
      const t = text.trim();
      if (t) excluded.push(t);
      i = next;
    } else {
      const [w, next] = word(i);
      if (w.toLowerCase() === "or") branches.push([]);
      else positive.push(w);
      i = next === i ? i + 1 : next;
    }
  }
  const live = branches.filter((b) => b.length > 0);
  return {
    positive: positive.join(" ").replace(/"/g, " ").replace(/\s+/g, " ").trim(),
    // An alternative that asks for no phrase satisfies the query on its own.
    requiredAny: live.length === branches.length ? live : [],
    excluded,
  };
}

/**
 * The pages of `live` / `approved` (same readings and the same candidacy as
 * {@link searchChunksRanked}) that meet a query's explicit operators
 * ({@link queryOperators}): some passage of the page's reading holds each
 * phrase of at least one alternative, and none holds an excluded word or
 * phrase. A live page with no passages yet is judged on its note-index text
 * instead, and an approved reading whose current approval has no passages yet
 * on that approval's text. A phrase is matched within one passage (heading path + text), never
 * across two. A published-only page counts only while the rankers would search
 * it (an approval, and approved chunks cut under the approved name), so a
 * legacy chunk carrying the draft's title can never decide it. Every list a
 * search fuses is computed over these pages, so `alpha -beta` never returns a
 * page that says beta, by keyword, meaning or name.
 */
export async function pagesMeetingOperators(opts: {
  vaultId: string;
  live: string[];
  approved: string[];
  approvedFirst: boolean;
  requiredAny: string[][];
  excluded: string[];
  db?: Queryable;
}): Promise<Set<string>> {
  const db = opts.db ?? defaultPool;
  if (opts.live.length + opts.approved.length === 0) return new Set();
  // A page is judged on its passages; a live page with none yet on its note
  // index, and an approved reading whose CURRENT approval has none yet (a
  // reapproval the indexer has not cut) on that approval's own text, under its
  // approved name, never on an older approval's passages.
  const match = (q: string) => `CASE WHEN r.by_index
      THEN EXISTS (SELECT 1 FROM note_index ni WHERE ni.doc_id = r.id AND ni.search_tsv @@ ${q})
      WHEN r.by_approval
      THEN EXISTS (SELECT 1 FROM (SELECT ${approvedTitleSql("a")} AS title, a.content FROM note_approvals a
                                    WHERE a.doc_id = r.id ORDER BY a.id DESC LIMIT 1) ap
                    WHERE to_tsvector('simple'::regconfig, left(coalesce(ap.title, ''), 1000) || ' ' || left(ap.content, 100000)) @@ ${q})
      ELSE EXISTS (SELECT 1 FROM note_chunks c
                    WHERE c.doc_id = r.id AND c.reading = r.reading AND c.vault_id = $1
                      AND (c.reading = 'live' OR c.revision = r.approved_rev) AND c.search_tsv @@ ${q}) END`;
  const phrases = opts.requiredAny.flat();
  const branchOf = opts.requiredAny.flatMap((b, i) => b.map(() => i));
  const { rows } = await db.query<{ id: string }>(
    `WITH d AS (
       SELECT x.id, x.approved_only,
              -- The rankers' guard (\`searchChunksRanked\`): approved chunks count
              -- for a published-only reader only once cut under the approved name.
              CASE WHEN x.approved_only THEN EXISTS (
                SELECT 1 FROM note_chunk_state s
                 WHERE s.doc_id = x.id AND s.reading = 'approved'
                   AND s.title = (SELECT ${approvedTitleSql("a")} FROM note_approvals a
                                   WHERE a.doc_id = x.id ORDER BY a.id DESC LIMIT 1)
              ) END AS title_ok,
              CASE WHEN x.approved_only OR $4 THEN
                (SELECT a.revision FROM note_approvals a WHERE a.doc_id = x.id ORDER BY a.id DESC LIMIT 1)
              END AS approved_rev
         FROM (SELECT id, false AS approved_only FROM unnest($2::text[]) AS l(id)
               UNION ALL
               SELECT id, true FROM unnest($3::text[]) AS a(id)) x
         JOIN notes n ON n.id = x.id AND n.vault_id = $1 AND n.deleted_at IS NULL
     ),
     r AS (
       SELECT d.id, d.approved_rev,
              CASE WHEN d.approved_only OR d.approved_rev IS NOT NULL THEN 'approved' ELSE 'live' END AS reading,
              (NOT d.approved_only AND d.approved_rev IS NULL AND NOT EXISTS (
                 SELECT 1 FROM note_chunk_state s WHERE s.doc_id = d.id AND s.reading = 'live')) AS by_index,
              (d.approved_rev IS NOT NULL AND NOT EXISTS (
                 SELECT 1 FROM note_chunks c WHERE c.doc_id = d.id AND c.reading = 'approved'
                    AND c.revision = d.approved_rev)) AS by_approval
         FROM d
        WHERE NOT d.approved_only OR (d.approved_rev IS NOT NULL AND d.title_ok)
     ),
     need AS (SELECT b, q FROM (SELECT b, phraseto_tsquery('simple', p) AS q
                                 FROM unnest($5::text[], $7::int[]) AS x(p, b)) y WHERE numnode(q) > 0),
     branches AS (SELECT DISTINCT b FROM unnest($7::int[]) AS z(b)),
     excl AS (SELECT q FROM (SELECT phraseto_tsquery('simple', p) AS q FROM unnest($6::text[]) AS p) x WHERE numnode(q) > 0)
     SELECT r.id FROM r
      WHERE (NOT EXISTS (SELECT 1 FROM branches)
             OR EXISTS (SELECT 1 FROM branches br
                         WHERE NOT EXISTS (SELECT 1 FROM need WHERE need.b = br.b AND NOT (${match("need.q")}))))
        AND NOT EXISTS (SELECT 1 FROM excl WHERE ${match("excl.q")})`,
    [opts.vaultId, opts.live, opts.approved, opts.approvedFirst, phrases, opts.excluded, branchOf],
  );
  return new Set(rows.map((r) => r.id));
}

export interface ChunkSearchOptions {
  vaultId: string;
  query: string;
  /** Most chunks returned. */
  k: number;
  live: Iterable<string>;
  approved?: Iterable<string>;
  approvedFirst?: boolean;
  /**
   * Most chunks per page, applied BEFORE `k`: a long page with many matching
   * passages takes at most this many of the `k`, so the rest go to other pages.
   */
  perPage?: number;
  db?: Queryable;
}

export async function searchChunks(opts: ChunkSearchOptions): Promise<ChunkSearchHit[]> {
  return (await searchChunksRanked(opts)).hits;
}

/**
 * {@link searchChunks}, plus every page that matched at all (`matchedDocs`,
 * however many there are past `k`), so a caller can count matches exactly.
 */
export async function searchChunksRanked(
  opts: ChunkSearchOptions,
): Promise<{ hits: ChunkSearchHit[]; matchedDocs: string[] }> {
  const db = opts.db ?? defaultPool;
  const k = Math.min(Math.max(0, Math.floor(opts.k)), CHUNK_SEARCH_MAX_K);
  const approvedOnly = [...new Set(opts.approved ?? [])];
  const approvedSet = new Set(approvedOnly);
  const live = [...new Set(opts.live)].filter((id) => !approvedSet.has(id));
  if (k === 0 || live.length + approvedOnly.length === 0) return { hits: [], matchedDocs: [] };
  const terms = await queryLexemes(opts.query, db);
  if (terms.length === 0) return { hits: [], matchedDocs: [] };
  const perPage = opts.perPage && opts.perPage > 0 ? Math.floor(opts.perPage) : 2_147_483_647;
  const tsquery = terms.map((t) => `'${t}'`).join(" | ");

  const { rows } = await db.query<{
    doc_id: string;
    reading: ChunkReading;
    chunk_id: string;
    ordinal: number;
    heading_path: string;
    block_id: string | null;
    text: string;
    revision: string;
    score: number;
    matched: string[] | null;
  }>(
    `WITH docs AS (
       SELECT d.id AS doc_id, d.approved_only,
              -- A published-only reader's approved reading counts only once its
              -- chunks carry the approved name (\`approvedTitleOf\`): chunks cut
              -- before that rule (an approval with no recorded name, under the
              -- LIVE title) wait for the backfill, so a draft rename is never
              -- matched or shown through their heading paths.
              CASE WHEN d.approved_only THEN EXISTS (
                SELECT 1 FROM note_chunk_state s
                 WHERE s.doc_id = d.id AND s.reading = 'approved'
                   AND s.title = (SELECT ${approvedTitleSql("a")} FROM note_approvals a
                                   WHERE a.doc_id = d.id ORDER BY a.id DESC LIMIT 1)
              ) END AS title_ok,
              -- Only where a reading can use it: a live page outside approvedFirst never does.
              CASE WHEN d.approved_only OR $5 THEN
                (SELECT a.revision FROM note_approvals a WHERE a.doc_id = d.id ORDER BY a.id DESC LIMIT 1)
              END
                AS approved_rev
         FROM (SELECT id, false AS approved_only FROM unnest($2::text[]) AS l(id)
               UNION ALL
               SELECT id, true FROM unnest($3::text[]) AS a(id)) d
         JOIN notes n ON n.id = d.id AND n.vault_id = $1 AND n.deleted_at IS NULL
     ),
     -- The approved reading is the CURRENT approval (newest note_approvals
     -- row) and nothing else: chunks of a superseded or removed approval are
     -- never candidates, even before the indexer or backfill redoes them. A
     -- published-only page with no approval has no candidate at all; an
     -- approved-first page with one is searched in its approved words only.
     cand AS (
       SELECT doc_id,
              CASE WHEN approved_only OR ($5 AND approved_rev IS NOT NULL) THEN 'approved' ELSE 'live' END
                AS reading,
              approved_rev
         FROM docs
        WHERE NOT approved_only OR (approved_rev IS NOT NULL AND title_ok)
     ),
     stats AS (
       SELECT count(*)::float8 AS n, coalesce(avg(c.term_count), 1)::float8 AS avgdl
         FROM note_chunks c JOIN cand USING (doc_id, reading)
        WHERE c.vault_id = $1 AND (c.reading = 'live' OR c.revision = cand.approved_rev)
     ),
     -- The same predicate again rather than a shared CTE, so the match can use
     -- the GIN index instead of scanning a materialized candidate set.
     matched AS (
       SELECT c.doc_id, c.reading, c.chunk_id, c.search_tsv, c.term_count
         FROM note_chunks c JOIN cand USING (doc_id, reading)
        WHERE c.vault_id = $1 AND (c.reading = 'live' OR c.revision = cand.approved_rev)
          AND c.search_tsv @@ $4::tsquery
     ),
     tf AS (
       SELECT m.doc_id, m.reading, m.chunk_id, u.lexeme,
              coalesce(array_length(u.positions, 1), 1)::float8 AS tf,
              m.term_count::float8 AS dl
         FROM matched m, unnest(m.search_tsv) u
        WHERE u.lexeme = ANY($6::text[])
     ),
     df AS (SELECT lexeme, count(*)::float8 AS df FROM tf GROUP BY lexeme),
     scored AS (
       SELECT tf.doc_id, tf.reading, tf.chunk_id,
              sum(ln(1 + (stats.n - df.df + 0.5) / (df.df + 0.5))
                  * tf.tf * ($7::float8 + 1)
                  / (tf.tf + $7::float8 * (1 - $8::float8 + $8::float8 * tf.dl / greatest(stats.avgdl, 1)))) AS score
         FROM tf JOIN df USING (lexeme) CROSS JOIN stats
        GROUP BY tf.doc_id, tf.reading, tf.chunk_id
     ),
     -- The per-page cap, before the LIMIT: each page's best chunks only.
     ranked AS (
       SELECT s.doc_id, s.reading, s.chunk_id, s.score,
              row_number() OVER (PARTITION BY s.doc_id ORDER BY s.score DESC, s.chunk_id) AS rn
         FROM scored s
     )
     SELECT r.doc_id, r.reading, r.chunk_id, c.ordinal, c.heading_path, c.block_id, c.text, c.revision,
            r.score::float8 AS score,
            -- Every matched page, once, on the first row only.
            CASE WHEN row_number() OVER (ORDER BY r.score DESC, r.doc_id, c.ordinal) = 1
                 THEN (SELECT array_agg(DISTINCT doc_id) FROM scored) END AS matched
       FROM ranked r
       JOIN note_chunks c ON c.doc_id = r.doc_id AND c.reading = r.reading AND c.chunk_id = r.chunk_id
      WHERE r.rn <= $10
      ORDER BY r.score DESC, r.doc_id, c.ordinal
      LIMIT $9`,
    [opts.vaultId, live, approvedOnly, tsquery, opts.approvedFirst === true, terms, K1, B, k, perPage],
  );
  return { matchedDocs: rows[0]?.matched ?? [], hits: rows.map((r) => ({
    docId: r.doc_id,
    reading: r.reading,
    chunkId: r.chunk_id,
    ordinal: r.ordinal,
    headingPath: r.heading_path,
    blockId: r.block_id,
    text: r.text,
    revision: r.revision,
    score: Number(r.score),
  })) };
}

/** Doc ids in the order of their best chunk. */
export function docsByBestChunk(hits: ChunkSearchHit[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const h of hits) {
    if (seen.has(h.docId)) continue;
    seen.add(h.docId);
    out.push(h.docId);
  }
  return out;
}

/**
 * The readings a person may search: what they read live, and the pages they
 * may read only as published (`listPublishedReadableDocsInVault` minus the
 * live set). The two sets come from the resolver's own readable-set duals,
 * so chunk search follows every rule they do.
 */
export async function chunkReadingsFor(
  userId: string,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<{ live: Set<string>; approved: Set<string> }> {
  const live = await listReadableDocsInVault(userId, vaultId, db);
  const published = await listPublishedReadableDocsInVault(userId, vaultId, db);
  const approved = new Set([...published].filter((id) => !live.has(id)));
  return { live, approved };
}
