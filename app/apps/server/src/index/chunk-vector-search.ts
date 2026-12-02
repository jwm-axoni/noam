import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import type { ChunkSearchHit } from "./chunk-search.js";
import { approvedTitleSql } from "./chunks.js";
import type { AsyncEmbedder } from "./embedders/types.js";
import { defaultEmbedderFactory, readSettingsRow, specOf, type EmbedderFactory } from "./embedding-settings.js";
import { semanticBlocker, type SemanticReason } from "./embedding-status.js";
import { iterativeScanSupported, literal, vectorExpr, vectorIndexReady, vectorLiteral } from "./vector-index.js";

/**
 * Meaning search over the passage index (issue #201): the chunks nearest a
 * query by cosine distance, readable set FIRST, exactly like
 * `chunk-search.ts` (same `live` / `approved` / `approvedFirst` rules, same
 * "approved means the CURRENT approval"). Only chunks embedded by the
 * workspace's active embedder (`embedder_id` = its fingerprint) are ever
 * compared, so two models never mix, and nothing runs until the workspace is
 * `semanticReady` (on, pgvector installed, re-embed finished): before that the
 * answer is `{ hits: [], off: <reason> }` and keyword search carries on alone.
 *
 * Two ways to find the nearest chunks (issue #202), both filtered to the
 * caller's candidates in SQL and again here, so a chunk outside them is never
 * returned however near it is:
 *
 *   exact  every candidate chunk is compared. Used while the candidate set is
 *          small (≤ {@link EXACT_SCAN_MAX_DOCS} pages), and whenever an index
 *          scan cannot be trusted to fill the answer.
 *   ann    the embedder's HNSW index (`vector-index.ts`) with pgvector's
 *          iterative scan (0.8+, `hnsw.iterative_scan = relaxed_order`): the
 *          scan keeps going until enough chunks of THIS vault pass, over-
 *          fetching in proportion to how much of the vault the caller reads,
 *          then the result is intersected with the candidates. If that comes
 *          up short of `k` at all, the exact scan answers.
 *
 * The query is embedded with the same embedder; an external one receives the
 * query text (never a page's). Vectors are never returned, only the chunk and
 * its similarity.
 */

type Queryable = Pick<pg.Pool, "query">;
type MaybePool = Queryable & Partial<Pick<pg.Pool, "connect">>;

export const VECTOR_SEARCH_MAX_K = 3000;
/** Above this many candidate pages, an index scan (when there is one) replaces the exact scan. */
export const EXACT_SCAN_MAX_DOCS = 1000;
/** The most chunks one ANN scan returns before the candidate filter. */
export const ANN_MAX_FETCH = 4000;

export type VectorStrategy = "exact" | "ann";

/**
 * A yes from {@link searchChunkVectors}'s `mayEmbedQuery`: the query may go to
 * the external embedder, and `beforeSend` runs right before it does (the
 * embedder's own `beforeSend`), so what records the egress records only one
 * that happened.
 */
export interface QueryEmbedGrant {
  beforeSend?: () => Promise<void>;
}

/** Why the vector side did not run: the workspace's state, or this query's egress. */
export type VectorOff = SemanticReason | "query_egress_blocked";

interface Row {
  doc_id: string;
  reading: "live" | "approved";
  chunk_id: string;
  ordinal: number;
  heading_path: string;
  block_id: string | null;
  text: string;
  revision: string;
  score: number;
}

const CAND = `
     docs AS (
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
              CASE WHEN d.approved_only OR $4 THEN
                (SELECT a.revision FROM note_approvals a WHERE a.doc_id = d.id ORDER BY a.id DESC LIMIT 1)
              END
                AS approved_rev
         FROM (SELECT id, false AS approved_only FROM unnest($2::text[]) AS l(id)
               UNION ALL
               SELECT id, true FROM unnest($3::text[]) AS a(id)) d
         JOIN notes n ON n.id = d.id AND n.vault_id = $1 AND n.deleted_at IS NULL
         %RESTRICT%
     ),
     cand AS (
       SELECT doc_id,
              CASE WHEN approved_only OR ($4 AND approved_rev IS NOT NULL) THEN 'approved' ELSE 'live' END AS reading,
              approved_rev
         FROM docs
        WHERE NOT approved_only OR (approved_rev IS NOT NULL AND title_ok)
     )`;

function toHit(r: Row): ChunkSearchHit {
  return {
    docId: r.doc_id,
    reading: r.reading,
    chunkId: r.chunk_id,
    ordinal: r.ordinal,
    headingPath: r.heading_path,
    blockId: r.block_id,
    text: r.text,
    revision: r.revision,
    score: Number(r.score),
  };
}

export async function searchChunkVectors(opts: {
  orgId: string;
  vaultId: string;
  query: string;
  k: number;
  live: Iterable<string>;
  approved?: Iterable<string>;
  approvedFirst?: boolean;
  /** Builds the query embedder from the workspace settings (tests inject the worker's stand-in). */
  factory?: EmbedderFactory;
  /** `auto` (default): exact for small candidate sets, the index for large ones. */
  strategy?: "auto" | VectorStrategy;
  /** Tests: the `auto` threshold. */
  exactScanMaxDocs?: number;
  /** Tests: the most chunks one index scan may return (`ANN_MAX_FETCH`). */
  annMaxFetch?: number;
  /** Most chunks per page, applied before `k` (see `searchChunks`). */
  perPage?: number;
  /**
   * Most DISTINCT pages, by each page's nearest chunk, applied before `k`:
   * those pages keep up to `perPage` chunks each however near other pages'
   * chunks are, and no further page gets in.
   */
  maxPages?: number;
  /**
   * Asked before the query text is sent to an EXTERNAL embedder (never for
   * the built-in one, which runs in this process). False = the text may carry
   * content that may not go to that model: nothing is embedded and the answer
   * is `off: "query_egress_blocked"`, so keyword search carries on alone.
   * A grant's `beforeSend` is handed to the embedder.
   */
  mayEmbedQuery?: (embedder: AsyncEmbedder) => Promise<QueryEmbedGrant | null>;
  db?: MaybePool;
}): Promise<{ hits: ChunkSearchHit[]; off: VectorOff | null; strategy?: VectorStrategy }> {
  const db = opts.db ?? defaultPool;
  const row = await readSettingsRow(opts.orgId, db);
  const off = await semanticBlocker(row, db);
  if (off || !row) return { hits: [], off: off ?? "disabled" };
  const k = Math.min(Math.max(0, Math.floor(opts.k)), VECTOR_SEARCH_MAX_K);
  const approvedOnly = [...new Set(opts.approved ?? [])];
  const approvedSet = new Set(approvedOnly);
  const live = [...new Set(opts.live)].filter((id) => !approvedSet.has(id));
  if (k === 0 || live.length + approvedOnly.length === 0 || opts.query.trim() === "") return { hits: [], off: null };

  const spec = specOf(row);
  if (!spec) return { hits: [], off: "disabled" };
  const embedder = (opts.factory ?? defaultEmbedderFactory)({ ...spec, dim: row.dim! });
  if (embedder.id !== row.fingerprint) return { hits: [], off: "no_embedder" };
  let grant: QueryEmbedGrant | null = {};
  if (embedder.isExternal && opts.mayEmbedQuery) {
    grant = await opts.mayEmbedQuery(embedder);
    if (!grant) return { hits: [], off: "query_egress_blocked" };
  }
  const perPage = opts.perPage && opts.perPage > 0 ? Math.floor(opts.perPage) : 2_147_483_647;
  const maxPages = opts.maxPages && opts.maxPages > 0 ? Math.floor(opts.maxPages) : 2_147_483_647;
  const [q] = await embedder.embed([opts.query.slice(0, 2_000)], { beforeSend: grant.beforeSend });
  const dim = row.dim!;
  const fingerprint = row.fingerprint!;
  const qv = vectorLiteral(q);
  const candidates = live.length + approvedOnly.length;
  const allowed = new Set([...live, ...approvedOnly]);
  const keep = (hits: ChunkSearchHit[]) => hits.filter((h) => allowed.has(h.docId));

  const wantAnn =
    opts.strategy === "ann" ||
    ((opts.strategy ?? "auto") === "auto" && candidates > (opts.exactScanMaxDocs ?? EXACT_SCAN_MAX_DOCS));
  const exact = (o: { live: string[]; approvedOnly: string[] }) =>
    exactSearch(db, { ...o, vaultId: opts.vaultId, approvedFirst: opts.approvedFirst === true, qv, dim, fingerprint, k, perPage, maxPages });
  if (wantAnn && db.connect && (await iterativeScanSupported(db)) && (await vectorIndexReady(fingerprint, db))) {
    const ann = await annSearch(db as Queryable & Pick<pg.Pool, "connect">, {
      vaultId: opts.vaultId,
      live,
      approvedOnly,
      approvedFirst: opts.approvedFirst === true,
      qv,
      dim,
      fingerprint,
      k,
      perPage,
      maxPages,
      candidates,
      maxFetch: opts.annMaxFetch ?? ANN_MAX_FETCH,
    });
    if (ann) {
      if (perPage <= 1) return { off: null, strategy: "ann", hits: keep(ann) };
      // The scan chose the pages; their best perPage passages come from an
      // exact pass over those pages only (≤ maxPages of them): nearer chunks of
      // other pages can fill the bounded scan before a chosen page's second and
      // third passages are reached.
      const chosen = new Set(ann.map((r) => r.docId));
      const refill = await exact({
        live: live.filter((id) => chosen.has(id)),
        approvedOnly: approvedOnly.filter((id) => chosen.has(id)),
      });
      return { off: null, strategy: "ann", hits: keep(refill) };
    }
  }
  return { off: null, strategy: "exact", hits: keep(await exact({ live, approvedOnly })) };
}

/**
 * EXACT over the candidates, never the HNSW index: an index scan without an
 * iterative filter finds its ef_search nearest chunks of the WHOLE fingerprint
 * first and filters after, so readable chunks past them would silently go
 * missing. MATERIALIZED keeps the ORDER BY … LIMIT out of it.
 */
async function exactSearch(
  db: Queryable,
  o: {
    vaultId: string;
    live: string[];
    approvedOnly: string[];
    approvedFirst: boolean;
    qv: string;
    dim: number;
    fingerprint: string;
    k: number;
    perPage: number;
    maxPages: number;
  },
): Promise<ChunkSearchHit[]> {
  const expr = vectorExpr(o.dim, "c");
  const { rows } = await db.query<Row>(
    `WITH ${CAND.replace("%RESTRICT%", "")},
     scored AS MATERIALIZED (
       SELECT c.doc_id, c.reading, c.chunk_id, c.ordinal, c.heading_path, c.block_id, c.text, c.revision,
              (${expr} <=> $5::halfvec(${o.dim}))::float8 AS dist
         FROM note_chunks c JOIN cand USING (doc_id, reading)
        WHERE c.vault_id = $1 AND c.embedder_id = $6 AND c.embedding_state = 'embedded' AND c.embedding IS NOT NULL
          AND (c.reading = 'live' OR c.revision = cand.approved_rev)
     ),
     -- Each page's best chunks (rn), and the page's place by its nearest one (pr).
     ranked AS (
       SELECT *, row_number() OVER (PARTITION BY doc_id ORDER BY dist, ordinal) AS rn,
              min(dist) OVER (PARTITION BY doc_id) AS best
         FROM scored
     ),
     paged AS (SELECT *, dense_rank() OVER (ORDER BY best, doc_id) AS pr FROM ranked WHERE rn <= $8)
     SELECT doc_id, reading, chunk_id, ordinal, heading_path, block_id, text, revision, (1 - dist)::float8 AS score
       FROM paged
      WHERE pr <= $9
      ORDER BY dist, doc_id, ordinal
      LIMIT $7`,
    [o.vaultId, o.live, o.approvedOnly, o.approvedFirst, o.qv, o.fingerprint, o.k, o.perPage, o.maxPages],
  );
  return rows.map(toHit);
}

/**
 * The index scan. Returns null whenever it comes up short of `k`: the scan has
 * a budget (its fetch, `hnsw.max_scan_tuples`), and nearer chunks the caller
 * may not read, or the live reading of a page searched approved-first, can
 * fill it before every eligible chunk is reached. The caller then answers with
 * the exact scan, so a short ANN answer is never taken for the whole one.
 */
async function annSearch(
  db: Queryable & Pick<pg.Pool, "connect">,
  o: {
    vaultId: string;
    live: string[];
    approvedOnly: string[];
    approvedFirst: boolean;
    qv: string;
    dim: number;
    fingerprint: string;
    k: number;
    perPage: number;
    maxPages: number;
    candidates: number;
    maxFetch: number;
  },
): Promise<ChunkSearchHit[] | null> {
  const { rows: count } = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM notes WHERE vault_id = $1 AND deleted_at IS NULL",
    [o.vaultId],
  );
  const vaultNotes = Math.max(count[0]?.n ?? 0, o.candidates);
  // Over-fetch by how little of the vault the caller reads (×2 for the
  // approved-first readings the index also holds), within one scan's budget.
  const fetch = Math.min(o.maxFetch, Math.max(o.k * 4, Math.ceil((o.k * 2 * vaultNotes) / o.candidates)));
  const expr = vectorExpr(o.dim, "c");
  const client = await db.connect();
  let rows: Row[];
  try {
    await client.query("BEGIN");
    // Filter during the scan; relaxed order, re-sorted below by exact distance.
    await client.query("SET LOCAL hnsw.iterative_scan = relaxed_order");
    await client.query(`SET LOCAL hnsw.ef_search = ${Math.min(1000, Math.max(100, fetch))}`);
    ({ rows } = await client.query<Row>(
      `WITH nn AS MATERIALIZED (
         -- The fingerprint is a literal so the planner can match the embedder's
         -- partial index (WHERE embedder_id = '<fingerprint>').
         SELECT c.doc_id, c.reading, c.chunk_id, c.revision,
                (${expr} <=> $5::halfvec(${o.dim}))::float8 AS dist
           FROM note_chunks c
          WHERE c.embedder_id = ${literal(o.fingerprint)} AND c.vault_id = $1 AND c.embedding_state = 'embedded'
          ORDER BY ${expr} <=> $5::halfvec(${o.dim})
          LIMIT $6
       ),
       ${CAND.replace("%RESTRICT%", "WHERE d.id IN (SELECT doc_id FROM nn)")},
       hit AS (
         SELECT nn.doc_id, nn.reading, nn.chunk_id, c.ordinal, c.heading_path, c.block_id, c.text, nn.revision, nn.dist,
                row_number() OVER (PARTITION BY nn.doc_id ORDER BY nn.dist, c.ordinal) AS rn,
                min(nn.dist) OVER (PARTITION BY nn.doc_id) AS best
           FROM nn
           JOIN cand ON cand.doc_id = nn.doc_id AND cand.reading = nn.reading
           JOIN note_chunks c ON c.doc_id = nn.doc_id AND c.reading = nn.reading AND c.chunk_id = nn.chunk_id
          WHERE nn.reading = 'live' OR nn.revision = cand.approved_rev
       ),
       paged AS (SELECT *, dense_rank() OVER (ORDER BY best, doc_id) AS pr FROM hit WHERE rn <= $8)
       SELECT doc_id, reading, chunk_id, ordinal, heading_path, block_id, text, revision,
              (1 - dist)::float8 AS score
         FROM paged
        WHERE pr <= $9
        ORDER BY dist, doc_id, ordinal
        LIMIT $7`,
      [o.vaultId, o.live, o.approvedOnly, o.approvedFirst, o.qv, fetch, o.k, o.perPage, o.maxPages],
    ));
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  // Short of the answer: fewer chunks than asked, unless the distinct-page
  // cap is what stopped it (then it is full once it holds that many pages).
  const pages = new Set(rows.map((r) => r.doc_id)).size;
  if (rows.length < o.k && pages < o.maxPages) return null;
  return rows.map(toHit);
}
