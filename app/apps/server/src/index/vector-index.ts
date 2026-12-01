import { createHash } from "node:crypto";
import type pg from "pg";
import { config } from "../config.js";
import { pool as defaultPool } from "../db/pool.js";

/**
 * pgvector, when this Postgres has it (migration 064 installs it when it can).
 *
 * Vectors are stored ONCE, as JSONB in `note_chunks.embedding` (so a server
 * without pgvector keeps them, and nothing here needs a second copy). With
 * pgvector, each embedder gets a partial HNSW index over the cast
 * `(embedding::text)::halfvec(<dim>)` of its own rows only
 * (`WHERE embedder_id = '<fingerprint>'`), so a query of one model can only
 * ever reach that model's vectors, and two models of different sizes live in
 * one column. Without pgvector, vector search is off and keyword search runs
 * alone (`pgvectorAvailable` false in every status).
 */

type Queryable = Pick<pg.Pool, "query">;

const TTL_MS = 30_000;
let cached: { at: number; ok: boolean } | null = null;

/** Is the `vector` extension (with `halfvec`, 0.7+) installed in this database? */
export async function pgvectorAvailable(db: Queryable = defaultPool): Promise<boolean> {
  if (!config.embeddingsPgvector) return false;
  if (cached && Date.now() - cached.at < TTL_MS) return cached.ok;
  let ok = false;
  try {
    const { rows } = await db.query<{ ok: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') AND to_regtype('halfvec') IS NOT NULL AS ok`,
    );
    ok = rows[0]?.ok === true;
  } catch {
    ok = false;
  }
  cached = { at: Date.now(), ok };
  return ok;
}

/** Tests: forget the cached answer (after installing or dropping the extension). */
export function resetPgvectorCache(): void {
  cached = null;
  ensured.clear();
}

/** HNSW on halfvec takes at most 4000 dimensions. */
export const MAX_INDEXED_DIM = 4000;

/** A fingerprint is `<adapter>:<model>:<dim>`, all from validated settings; quoted as a SQL literal anyway. */
function literal(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

export function vectorIndexName(fingerprint: string): string {
  return `note_chunks_hnsw_${createHash("sha256").update(fingerprint).digest("hex").slice(0, 16)}`;
}

/** The expression a query must use, verbatim, for the planner to pick the index. */
export function vectorExpr(dim: number, alias = "c"): string {
  return `((${alias}.embedding::text)::halfvec(${Math.floor(dim)}))`;
}

const ensured = new Set<string>();

/**
 * Make sure the HNSW index for this embedder exists (once per process per
 * fingerprint). Built CONCURRENTLY, so writers are never blocked; a build that
 * failed half-way leaves an invalid index, which is dropped and built again.
 * Never throws: without the index a vector query is a scan, still correct.
 */
export async function ensureVectorIndex(fingerprint: string, dim: number, db: Queryable = defaultPool): Promise<boolean> {
  if (ensured.has(fingerprint)) return true;
  if (!Number.isInteger(dim) || dim < 1 || dim > MAX_INDEXED_DIM) return false;
  if (!(await pgvectorAvailable(db))) return false;
  const name = vectorIndexName(fingerprint);
  try {
    const { rows } = await db.query<{ valid: boolean }>(
      `SELECT i.indisvalid AS valid FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid WHERE c.relname = $1`,
      [name],
    );
    if (rows[0] && !rows[0].valid) await db.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
    if (!rows[0]?.valid) {
      // The table alias is not allowed in an index expression: same cast, bare column.
      await db.query(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON note_chunks
           USING hnsw (((embedding::text)::halfvec(${dim})) halfvec_cosine_ops)
           WHERE embedder_id = ${literal(fingerprint)}`,
      );
    }
    ensured.add(fingerprint);
    return true;
  } catch (err) {
    console.error(`[embeddings] could not build the vector index for ${fingerprint}:`, (err as Error)?.message ?? err);
    return false;
  }
}

/** A query vector as a halfvec literal. */
export function vectorLiteral(v: number[]): string {
  return `[${v.map((x) => (Number.isFinite(x) ? x : 0)).join(",")}]`;
}
