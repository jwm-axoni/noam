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
  iterative = null;
  ready.clear();
}

let iterative: { at: number; ok: boolean } | null = null;

/**
 * Does this pgvector filter DURING an HNSW scan (`hnsw.iterative_scan`,
 * 0.8+)? Without it an index scan stops at `ef_search` rows and a filter
 * applied after it can silently return fewer: those servers use exact scans.
 */
export async function iterativeScanSupported(db: Queryable = defaultPool): Promise<boolean> {
  if (!(await pgvectorAvailable(db))) return false;
  if (iterative && Date.now() - iterative.at < TTL_MS) return iterative.ok;
  let ok = false;
  try {
    const { rows } = await db.query<{ v: string | null }>("SELECT extversion AS v FROM pg_extension WHERE extname = 'vector'");
    const [major, minor] = (rows[0]?.v ?? "0.0").split(".").map((x) => Number.parseInt(x, 10) || 0);
    ok = major > 0 || minor >= 8;
  } catch {
    ok = false;
  }
  iterative = { at: Date.now(), ok };
  return ok;
}

const ready = new Map<string, { at: number; ok: boolean }>();

/**
 * Is this embedder's HNSW index built and valid? Read-only (never builds: the
 * worker does, `ensureVectorIndex`) and cached briefly, so a query picks an
 * index scan only when there is an index to scan.
 */
export async function vectorIndexReady(fingerprint: string, db: Queryable = defaultPool): Promise<boolean> {
  const hit = ready.get(fingerprint);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.ok;
  let ok = false;
  try {
    ok = (await indexValid(db, vectorIndexName(fingerprint))) === true;
  } catch {
    ok = false;
  }
  ready.set(fingerprint, { at: Date.now(), ok });
  return ok;
}

/** HNSW on halfvec takes at most 4000 dimensions. */
export const MAX_INDEXED_DIM = 4000;

/** A fingerprint is `<adapter>:<model>:<dim>`, all from validated settings; quoted as a SQL literal anyway. */
export function literal(s: string): string {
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

type Pool = Queryable & Pick<pg.Pool, "connect">;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function indexValid(db: Queryable, name: string): Promise<boolean | null> {
  const { rows } = await db.query<{ valid: boolean }>(
    `SELECT i.indisvalid AS valid FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid WHERE c.relname = $1`,
    [name],
  );
  return rows[0] ? rows[0].valid : null;
}

/** How long a caller waits for another session's build of the same index. */
const BUILD_WAIT_MS = 120_000;

/**
 * Make sure the HNSW index for this embedder exists (once per process per
 * fingerprint). Built CONCURRENTLY, so writers are never blocked; a build that
 * failed half-way leaves an invalid index, which is dropped and built again.
 *
 * Two builders of one fingerprint (two workspaces on one model, two
 * instances) are serialized by a session advisory lock keyed by the index
 * name. It is TAKEN WITHOUT WAITING (`pg_try_advisory_lock`) and the loser
 * polls for the index: a session blocked inside `pg_advisory_lock` holds a
 * snapshot, and `CREATE INDEX CONCURRENTLY` waits for every such snapshot, so
 * a blocking wait would deadlock against the very build it waits for.
 * Never throws: without the index a vector query is a scan, still correct.
 */
export async function ensureVectorIndex(fingerprint: string, dim: number, db: Pool = defaultPool): Promise<boolean> {
  if (ensured.has(fingerprint)) return true;
  if (!Number.isInteger(dim) || dim < 1 || dim > MAX_INDEXED_DIM) return false;
  if (!(await pgvectorAvailable(db))) return false;
  const name = vectorIndexName(fingerprint);
  const deadline = Date.now() + BUILD_WAIT_MS;
  let client: pg.PoolClient | null = null;
  try {
    client = await db.connect();
    for (;;) {
      if ((await indexValid(client, name)) === true) break;
      const { rows } = await client.query<{ ok: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok",
        [`vector_index:${name}`],
      );
      if (rows[0]?.ok) {
        try {
          const valid = await indexValid(client, name);
          if (valid === false) await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
          if (valid !== true) {
            // The table alias is not allowed in an index expression: same cast, bare column.
            await client.query(
              `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON note_chunks
                 USING hnsw (((embedding::text)::halfvec(${dim})) halfvec_cosine_ops)
                 WHERE embedder_id = ${literal(fingerprint)}`,
            );
          }
        } finally {
          await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`vector_index:${name}`]);
        }
        break;
      }
      // Another session is building it: wait for it, never on the lock itself.
      if (Date.now() > deadline) return false;
      await sleep(200);
    }
    ensured.add(fingerprint);
    return true;
  } catch (err) {
    console.error(`[embeddings] could not build the vector index for ${fingerprint}:`, (err as Error)?.message ?? err);
    return false;
  } finally {
    client?.release();
  }
}

/** A query vector as a halfvec literal. */
export function vectorLiteral(v: number[]): string {
  return `[${v.map((x) => (Number.isFinite(x) ? x : 0)).join(",")}]`;
}
