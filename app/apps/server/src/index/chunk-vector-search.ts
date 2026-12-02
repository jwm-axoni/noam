import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import type { ChunkSearchHit } from "./chunk-search.js";
import { defaultEmbedderFactory, readSettingsRow, specOf, type EmbedderFactory } from "./embedding-settings.js";
import { semanticBlocker, type SemanticReason } from "./embedding-status.js";
import { vectorExpr, vectorLiteral } from "./vector-index.js";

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
 * The query is embedded with the same embedder; an external one receives the
 * query text (never a page's). Vectors are never returned, only the chunk and
 * its similarity. Ranking with keyword scores together is #202.
 */

type Queryable = Pick<pg.Pool, "query">;

export const VECTOR_SEARCH_MAX_K = 200;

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
  db?: Queryable;
}): Promise<{ hits: ChunkSearchHit[]; off: SemanticReason | null }> {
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
  const [q] = await embedder.embed([opts.query.slice(0, 2_000)]);
  const dim = row.dim!;
  const expr = vectorExpr(dim, "c");

  const { rows } = await db.query<{
    doc_id: string;
    reading: "live" | "approved";
    chunk_id: string;
    ordinal: number;
    heading_path: string;
    block_id: string | null;
    text: string;
    revision: string;
    score: number;
  }>(
    `WITH docs AS (
       SELECT d.id AS doc_id, d.approved_only,
              (SELECT a.revision FROM note_approvals a WHERE a.doc_id = d.id ORDER BY a.id DESC LIMIT 1)
                AS approved_rev
         FROM (SELECT id, false AS approved_only FROM unnest($2::text[]) AS l(id)
               UNION ALL
               SELECT id, true FROM unnest($3::text[]) AS a(id)) d
         JOIN notes n ON n.id = d.id AND n.vault_id = $1 AND n.deleted_at IS NULL
     ),
     cand AS (
       SELECT doc_id,
              CASE WHEN approved_only OR ($4 AND approved_rev IS NOT NULL) THEN 'approved' ELSE 'live' END AS reading,
              approved_rev
         FROM docs
        WHERE NOT approved_only OR approved_rev IS NOT NULL
     ),
     -- EXACT over the candidates, never the HNSW index: an index scan finds
     -- its ef_search nearest chunks of the WHOLE fingerprint first and filters
     -- after, so readable chunks past them would silently go missing.
     -- MATERIALIZED keeps the ORDER BY … LIMIT from being pushed into it.
     scored AS MATERIALIZED (
       SELECT c.doc_id, c.reading, c.chunk_id, c.ordinal, c.heading_path, c.block_id, c.text, c.revision,
              (${expr} <=> $5::halfvec(${dim}))::float8 AS dist
         FROM note_chunks c JOIN cand USING (doc_id, reading)
        WHERE c.vault_id = $1 AND c.embedder_id = $6 AND c.embedding_state = 'embedded' AND c.embedding IS NOT NULL
          AND (c.reading = 'live' OR c.revision = cand.approved_rev)
     )
     SELECT doc_id, reading, chunk_id, ordinal, heading_path, block_id, text, revision, (1 - dist)::float8 AS score
       FROM scored
      ORDER BY dist, doc_id, ordinal
      LIMIT $7`,
    [opts.vaultId, live, approvedOnly, opts.approvedFirst === true, vectorLiteral(q), row.fingerprint, k],
  );
  return {
    off: null,
    hits: rows.map((r) => ({
      docId: r.doc_id,
      reading: r.reading,
      chunkId: r.chunk_id,
      ordinal: r.ordinal,
      headingPath: r.heading_path,
      blockId: r.block_id,
      text: r.text,
      revision: r.revision,
      score: Number(r.score),
    })),
  };
}
