import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import type pg from "pg";
import { config } from "../config.js";
import { pool as defaultPool } from "../db/pool.js";
import { egressCheck, managedRootsOfDocs, type EgressPrincipal } from "../egress/policy.js";
import {
  clearForeignVectors,
  defaultDimensionProbe,
  defaultEmbedderFactory,
  purgeVectors,
  readSettingsRow,
  specOf,
  EmbeddingSettingsError,
  type DimensionProbe,
  type EmbedderFactory,
  type EmbeddingSettingsRow,
} from "./embedding-settings.js";
import { EmbedderError, fingerprintOf, type AsyncEmbedder } from "./embedders/types.js";
import { ensureVectorIndex } from "./vector-index.js";

/**
 * The embedding worker (issue #201): fills `note_chunks.embedding` for every
 * workspace whose admin turned meaning search on, with the embedder they
 * chose. In-process and optional (`EMBEDDINGS_WORKER`); any number may run,
 * on one instance or many.
 *
 * LEASE. Work is claimed per WORKSPACE: one short transaction takes the
 * oldest-served `embedding_jobs` row that has work and no live lease
 * (`FOR UPDATE SKIP LOCKED`) and gives it this worker's lease. A heartbeat
 * renews it while the worker runs batches, so only a stopped worker loses
 * it; every vector write re-checks, in the same statement, that this worker
 * still holds an UNEXPIRED lease AND that the settings are still the generation and
 * fingerprint it embedded with, and that the chunk still has the text that
 * was embedded (`content_hash`). A worker that lost its lease, or whose
 * settings changed under it, writes nothing.
 *
 * Before EACH embed call the worker reads the settings and its lease again
 * (`stillCurrent`), so turning meaning search off or switching embedder during
 * the pause between batches sends no more page text to the old one.
 *
 * BATCHES. `EMBEDDINGS_BATCH_SIZE` chunks per embed call, `EMBEDDINGS_BATCH_PAUSE_MS`
 * between two calls, at most `maxBatches` per claim before the workspace goes
 * back in the queue (so one big workspace cannot starve the others). It never
 * blocks typing: the indexer only marks chunks `pending`; this loop runs on
 * its own timer.
 *
 * FAILURES. A rate limit or outage backs the WORKSPACE off exponentially
 * (`embedding_jobs.next_run_at`) and the chunks of that batch retry with their
 * own backoff, up to `EMBEDDINGS_MAX_ATTEMPTS`; a failure that is the
 * settings' fault (a wrong key, a model not cached, a refused endpoint) is
 * recorded once on the settings (`last_error`, a code) and leaves the chunks
 * pending, since every chunk would fail the same way. Any settings change
 * starts them all over.
 *
 * LOCK CONTENTION. A chunk the indexer is rewriting is not a failure. The
 * batch read skips chunks another transaction holds (`SKIP LOCKED`), so their
 * text is never sent while they are held and the rest of the workspace keeps
 * moving. A batch that still writes nothing because the indexer took its
 * chunks during the embed call, or a read that found only held chunks, gives
 * the workspace back with a short pause (`contendedPauseMs`), never the
 * immediate re-claim that would send the same text again in a loop. The pause
 * is no backoff step and records no error: a pass that embedded nothing leaves
 * `backoff_count` and `last_error` as they were, and one that embedded some
 * chunks first resets them like any successful pass.
 *
 * EGRESS. An external embedder is a `model:<name>` destination: a chunk of a
 * managed page is sent only when `egress/policy.ts` approves that model for
 * every managed space above it. Refused chunks are marked `egress_blocked`
 * (keyword-only), with one `egress_audit` row per refused group and no page
 * text, and are not retried until the egress rules or the model change
 * (`embedding_policy_key`) or `blockedRecheckMs` passes. The built-in model
 * runs in this process and is not an egress.
 *
 * SWITCH-OFF. While a workspace is off nothing is embedded. Its vectors are
 * deleted once `vectors_purge_after` passes (each pass of `maintenance`).
 *
 * LOCK ORDER. Every transaction here and in `embedding-settings.ts` takes its
 * row locks in ONE order, `embedding_settings` → `note_chunks` → `embedding_jobs`,
 * skipping any it does not need, so no two of them can wait on each other in
 * a cycle: a settings change (settings, chunks, job), `maintenance` and the
 * size probe (settings, chunks), the foreign-vector cleanup (settings, chunks),
 * a chunk write (settings, chunks SKIP LOCKED, job), the batch read (chunks
 * SKIP LOCKED, released at once), `release` (settings, job),
 * `claim` and `renew` (job). The indexer locks no settings or job row. A lease is
 * judged only AFTER its job row is locked, by one `clock_timestamp()` reading:
 * Postgres does not re-run a WHERE after a wait on a row that was only locked,
 * so a predicate read before the wait would pass on a lease that ran out during it.
 */

type Queryable = Pick<pg.Pool, "query">;
type Pool = Queryable & Pick<pg.Pool, "connect">;

export type EmbeddingRunOutcome =
  | "idle"
  | "embedded"
  | "nothing_due"
  | "backoff"
  | "settings_error"
  | "lost_lease"
  | "contended";

export interface EmbeddingWorkerOptions {
  workerId?: string;
  db?: Pool;
  leaseSeconds?: number;
  pollMs?: number;
  batchSize?: number;
  batchPauseMs?: number;
  /** Batches per claim before the workspace goes back in the queue. */
  maxBatches?: number;
  maxAttempts?: number;
  /** How long an egress-blocked chunk waits before it is looked at again. */
  blockedRecheckMs?: number;
  /** How long a workspace whose due chunks are all held by another transaction waits (default 2 s). */
  contendedPauseMs?: number;
  /** Renew the lease while working (default true). */
  heartbeat?: boolean;
  /** Builds the embedder of a workspace (tests inject a stand-in). */
  factory?: EmbedderFactory;
  /** Learns an endpoint's vector size when the admin left it unset. */
  probe?: DimensionProbe;
}

export interface EmbeddingWorker {
  readonly id: string;
  /** Purge what is due, then claim one workspace and work it. */
  runOnce(): Promise<EmbeddingRunOutcome>;
  /** Run until no workspace has anything due (tests and the eval). */
  drain(maxRuns?: number): Promise<number>;
  start(): void;
  stop(): Promise<void>;
  /** Wake an idle loop now (a settings change). */
  kick(): void;
  /** Extend this worker's lease on `org` (what the heartbeat calls); false once it is lost or ran out. */
  renew(org: string): Promise<boolean>;
}

/** Chunks of workspace `$1`'s vaults, alias `c`. */
const ORG_CHUNKS = `c.vault_id IN (SELECT v.id FROM vaults v WHERE v.organization_id = $1)`;

/** A chunk the worker should embed now. */
const DUE = `(c.embedding_state = 'pending'
              OR (c.embedding_state IN ('failed', 'egress_blocked') AND c.embedding_next_retry_at <= now()))`;

/**
 * The egress rules an external embedding depends on, as one value: the
 * workspace's model allowlist, each managed space's own model list, and the
 * fingerprint. A blocked chunk whose stored key differs is looked at again.
 * `org` is the SQL for the workspace id.
 *
 * Built as JSON, so no two rule sets share a key: a space's `null` list
 * (follow the allowlist) is JSON `null`, never the same as `["*"]` or `[]`,
 * and a name holding a comma is one string, not two.
 */
function policyKeySql(org: string): string {
  return `md5(jsonb_build_array(
    (SELECT fingerprint FROM embedding_settings WHERE org_id = ${org}),
    (SELECT coalesce(jsonb_agg(name ORDER BY name), '[]'::jsonb) FROM egress_allowlist
      WHERE org_id = ${org} AND kind = 'model'),
    (SELECT coalesce(jsonb_agg(jsonb_build_array(m.folder_id, to_jsonb(m.allowed_models)) ORDER BY m.folder_id), '[]'::jsonb)
       FROM managed_folders m JOIN folders f ON f.id = m.folder_id JOIN vaults v ON v.id = f.vault_id
      WHERE v.organization_id = ${org})
  )::text)`;
}

/** The workspace's current egress policy key (`policyKeySql`), on `db`. */
export async function readEmbeddingPolicyKey(org: string, db: Pick<pg.Pool, "query"> = defaultPool): Promise<string> {
  const { rows } = await db.query<{ key: string }>(`SELECT ${policyKeySql("$1")} AS key`, [org]);
  return rows[0].key;
}

interface BatchRow {
  doc_id: string;
  reading: string;
  chunk_id: string;
  content_hash: string;
  heading_path: string;
  text: string;
  embedding_attempts: number;
}

/** What the embedder sees: the heading path, a blank line, the chunk (`embeddingTextOf`). */
export function embeddingTextOfRow(r: { heading_path: string; text: string }): string {
  return r.heading_path ? `${r.heading_path}\n\n${r.text}` : r.text;
}

/** Store fewer digits than a double: halfvec keeps about three anyway. */
function vectorJson(v: number[]): string {
  return `[${v.map((x) => Math.round(x * 1e6) / 1e6).join(",")}]`;
}

/** Exponential backoff with a cap: 30 s, 1 min, 2 min, … 1 h. */
function chunkBackoffMs(attempts: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 3_600_000);
}

/** The workspace's own backoff after a rate limit or outage: 5 s, 10 s, … 10 min. */
function orgBackoffMs(count: number): number {
  return Math.min(5_000 * 2 ** Math.max(0, count), 600_000);
}

/** A settings-level failure waits longer before it is tried again: 1 min, 2, 4 … 1 h. */
function settingsBackoffMs(count: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, count), 3_600_000);
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === "function") t.unref();
  });

/** Codes recorded on the settings: they are the configuration's fault, not one chunk's. */
const SETTINGS_ERRORS = new Set(["unauthorized", "invalid_endpoint", "model_not_cached", "model_failed", "dimension_mismatch"]);

let current: EmbeddingWorker | null = null;

/** Wake this process's worker, if one runs (after a settings PUT). */
export function kickEmbeddingWorker(): void {
  current?.kick();
}

export function createEmbeddingWorker(opts: EmbeddingWorkerOptions = {}): EmbeddingWorker {
  const id = opts.workerId ?? `${hostname()}:${process.pid}:${randomBytes(4).toString("hex")}`;
  const db = opts.db ?? defaultPool;
  const leaseSeconds = opts.leaseSeconds ?? config.embeddingsLeaseSeconds;
  const pollMs = opts.pollMs ?? config.embeddingsPollMs;
  const batchSize = Math.max(1, opts.batchSize ?? config.embeddingsBatchSize);
  const batchPauseMs = opts.batchPauseMs ?? config.embeddingsBatchPauseMs;
  const maxBatches = Math.max(1, opts.maxBatches ?? 20);
  const maxAttempts = Math.max(1, opts.maxAttempts ?? config.embeddingsMaxAttempts);
  const blockedRecheckMs = opts.blockedRecheckMs ?? 6 * 3_600_000;
  const contendedPauseMs = Math.max(0, opts.contendedPauseMs ?? 2_000);
  const factory = opts.factory ?? defaultEmbedderFactory;
  const probe = opts.probe ?? defaultDimensionProbe;
  let running = false;
  let loop: Promise<void> | null = null;
  let wake: (() => void) | null = null;
  /** One embedder per (workspace, generation): a local model loads once. */
  const embedders = new Map<string, { key: string; embedder: AsyncEmbedder }>();
  /**
   * `<org>:<fingerprint>` pairs this process has checked for vectors of another
   * embedder. The check scans a workspace's vectors, so it runs once per process
   * (startup) and fingerprint; a settings change clears them itself.
   */
  const checkedForeign = new Set<string>();

  async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Delete the vectors of every workspace whose grace period has passed. */
  async function maintenance(): Promise<void> {
    for (;;) {
      const purged = await tx(async (c) => {
        const { rows } = await c.query<{ org_id: string }>(
          `SELECT org_id FROM embedding_settings
            WHERE NOT enabled AND vectors_purge_after IS NOT NULL AND vectors_purge_after <= now()
            LIMIT 1 FOR UPDATE SKIP LOCKED`,
        );
        const org = rows[0]?.org_id;
        if (!org) return null;
        const n = await purgeVectors(org, c);
        await c.query(
          `UPDATE embedding_settings SET vectors_purge_after = NULL, reembed_required = false, updated_at = now()
            WHERE org_id = $1`,
          [org],
        );
        if (n > 0) console.log(`[embeddings] deleted the vectors of a workspace whose meaning search was turned off (${n} chunks)`);
        return org;
      });
      if (!purged) return;
    }
  }

  async function claim(): Promise<string | null> {
    return tx(async (c) => {
      await c.query(
        `INSERT INTO embedding_jobs (org_id)
           SELECT org_id FROM embedding_settings WHERE enabled
         ON CONFLICT (org_id) DO NOTHING`,
      );
      // The lease is judged by the clock now, not by `now()`: the insert above
      // may have waited, and a lease that ran out meanwhile is free to take.
      const { rows } = await c.query<{ org_id: string }>(
        `SELECT j.org_id
           FROM embedding_jobs j JOIN embedding_settings s ON s.org_id = j.org_id
                CROSS JOIN (SELECT clock_timestamp() AS ts) clock
          WHERE s.enabled AND s.adapter <> 'none'
            AND (j.lease_expires_at IS NULL OR j.lease_expires_at < clock.ts)
            AND j.next_run_at <= now()
            AND (s.fingerprint IS NULL OR s.reembed_required
                 OR NOT (j.org_id || ':' || s.fingerprint = ANY($1::text[]))
                 OR EXISTS (SELECT 1 FROM note_chunks c
                             WHERE c.vault_id IN (SELECT v.id FROM vaults v WHERE v.organization_id = j.org_id)
                               AND (${DUE}
                                    OR (c.embedding_state = 'egress_blocked'
                                        AND c.embedding_policy_key IS DISTINCT FROM ${policyKeySql("j.org_id")}))))
          ORDER BY j.last_run_at NULLS FIRST, j.org_id
          LIMIT 1
          FOR UPDATE OF j SKIP LOCKED`,
        [[...checkedForeign]],
      );
      const org = rows[0]?.org_id;
      if (!org) return null;
      await c.query(
        `UPDATE embedding_jobs SET lease_owner = $2, lease_expires_at = clock_timestamp() + make_interval(secs => $3), updated_at = now()
          WHERE org_id = $1`,
        [org, id, leaseSeconds],
      );
      return org;
    });
  }

  /**
   * Give the workspace back. The schedule (`next_run_at`, backoff, error) is
   * written only while this worker's lease is unexpired AND the settings are
   * still of `generation`: a 401 from an endpoint an admin has just replaced,
   * or a lease that ran out, only clears the lease, so the reset a settings
   * change made to the schedule stands. The settings row is locked FOR SHARE
   * first, the order a settings change takes its locks in (settings, then the
   * job and the chunks), so the two serialize. The job row is locked next, so
   * the UPDATE waits on nothing, and the lease is judged by ONE clock reading
   * taken after both locks (`clock_timestamp()`, never `now()`, which stays at
   * the transaction's start while it waits), shared by every column so they
   * can never disagree about whether the lease was live. The next run is
   * timed from that same reading: a release that waited on a lock must not
   * spend its delay while waiting.
   *
   * `pauseMs` delays the next run like a backoff but counts as none: no
   * `backoff_count` step and no error (lock contention).
   *
   * Answers whether this worker still held an unexpired lease (`leaseHeld`)
   * and whether the schedule was written (`written`: the lease was held AND
   * the settings were still of `generation`).
   */
  async function release(
    org: string,
    generation: number | null,
    patch: { backoffMs?: number; pauseMs?: number; error?: string | null; ok?: boolean } = {},
  ): Promise<{ leaseHeld: boolean; written: boolean }> {
    return tx(async (c) => {
      let current = true;
      if (generation !== null) {
        const { rows } = await c.query(`SELECT 1 FROM embedding_settings WHERE org_id = $1 AND generation = $2 FOR SHARE`, [
          org,
          generation,
        ]);
        current = rows.length > 0;
      }
      await c.query(`SELECT 1 FROM embedding_jobs WHERE org_id = $1 AND lease_owner = $2 FOR UPDATE`, [org, id]);
      const { rows } = await c.query<{ held: boolean; live: boolean }>(
        `UPDATE embedding_jobs j
            SET lease_owner = NULL, lease_expires_at = NULL, updated_at = now(),
                last_run_at = CASE WHEN l.live THEN l.ts ELSE j.last_run_at END,
                next_run_at = CASE WHEN l.live THEN l.ts + make_interval(secs => ($3::float8 + $7::float8) / 1000) ELSE j.next_run_at END,
                backoff_count = CASE WHEN NOT l.live THEN j.backoff_count
                                     WHEN $4 THEN 0 WHEN $3 > 0 THEN j.backoff_count + 1 ELSE j.backoff_count END,
                last_error = CASE WHEN NOT l.live THEN j.last_error
                                  WHEN $4 THEN NULL ELSE coalesce($5, j.last_error) END
           FROM (SELECT coalesce(lease_expires_at > clock.ts, false) AS held,
                        coalesce($6::boolean AND lease_expires_at > clock.ts, false) AS live, clock.ts
                   FROM embedding_jobs CROSS JOIN (SELECT clock_timestamp() AS ts) clock
                  WHERE org_id = $1) l
          WHERE j.org_id = $1 AND j.lease_owner = $2
          RETURNING l.held, l.live`,
        [org, id, patch.backoffMs ?? 0, patch.ok === true, patch.error ?? null, current, patch.pauseMs ?? 0],
      );
      return { leaseHeld: rows[0]?.held === true, written: rows[0]?.live === true };
    });
  }

  /**
   * Run a chunk write behind the settings row locked FOR SHARE, still on, of
   * the batch's generation and fingerprint. A settings change holds that row
   * FOR UPDATE while it resets the chunks, so a write waits for it and then
   * finds the new generation (and writes nothing), or runs first and the reset
   * comes after: an old embedder's result never lands on a chunk a change
   * started over. Then the target chunks are locked (SKIP LOCKED, in key
   * order: a chunk the indexer is rewriting is left for the next batch, so the
   * write never waits on it), then the job row FOR SHARE, and only then is the
   * lease judged, by one clock reading: nothing the write does after that can
   * wait, and no other worker can take the workspace over until it commits.
   * `write` gets the chunks it may touch; each statement also carries the
   * lease fence.
   */
  async function fencedWrite<T extends BatchRow>(
    org: string,
    row: EmbeddingSettingsRow,
    targets: T[],
    write: (c: pg.PoolClient, locked: T[]) => Promise<number>,
  ): Promise<number> {
    if (targets.length === 0) return 0;
    return tx(async (c) => {
      const { rows } = await c.query(
        `SELECT 1 FROM embedding_settings
          WHERE org_id = $1 AND enabled AND generation = $2 AND fingerprint = $3 FOR SHARE`,
        [org, row.generation, row.fingerprint],
      );
      if (rows.length === 0) return 0;
      const { rows: got } = await c.query<{ doc_id: string; reading: string; chunk_id: string }>(
        `SELECT c.doc_id, c.reading, c.chunk_id
           FROM note_chunks c
           JOIN unnest($1::text[], $2::text[], $3::text[]) AS u(doc, reading, chunk)
             ON c.doc_id = u.doc AND c.reading = u.reading AND c.chunk_id = u.chunk
          ORDER BY c.doc_id, c.reading, c.chunk_id
          FOR UPDATE OF c SKIP LOCKED`,
        [targets.map((r) => r.doc_id), targets.map((r) => r.reading), targets.map((r) => r.chunk_id)],
      );
      const keyOf = (r: { doc_id: string; reading: string; chunk_id: string }) => JSON.stringify([r.doc_id, r.reading, r.chunk_id]);
      const lockedKeys = new Set(got.map(keyOf));
      const locked = targets.filter((r) => lockedKeys.has(keyOf(r)));
      if (locked.length === 0) return 0;
      await c.query(`SELECT 1 FROM embedding_jobs WHERE org_id = $1 FOR SHARE`, [org]);
      const { rows: lease } = await c.query<{ live: boolean }>(
        `SELECT lease_owner = $2 AND lease_expires_at > clock_timestamp() AS live FROM embedding_jobs WHERE org_id = $1`,
        [org, id],
      );
      return lease[0]?.live === true ? write(c, locked) : 0;
    });
  }

  /**
   * Extend this worker's lease while it is still live. The job row is locked
   * first and the lease judged after, by one clock reading that also starts the
   * new lease: judged before a wait (a chunk write holding the row FOR SHARE),
   * a lease that ran out meanwhile would come back to life.
   */
  async function renew(org: string): Promise<boolean> {
    return tx(async (c) => {
      await c.query(`SELECT 1 FROM embedding_jobs WHERE org_id = $1 FOR UPDATE`, [org]);
      const { rowCount } = await c.query(
        `UPDATE embedding_jobs j SET lease_expires_at = clock.ts + make_interval(secs => $3), updated_at = now()
           FROM (SELECT clock_timestamp() AS ts) clock
          WHERE j.org_id = $1 AND j.lease_owner = $2 AND j.lease_expires_at > clock.ts`,
        [org, id, leaseSeconds],
      );
      return (rowCount ?? 0) > 0;
    });
  }

  async function recordSettingsError(org: string, generation: number, code: string): Promise<void> {
    await db.query(
      `UPDATE embedding_settings SET last_error = $3, last_error_at = now() WHERE org_id = $1 AND generation = $2`,
      [org, generation, code],
    );
  }

  /**
   * The fence every chunk write carries, in the same statement: this worker
   * still holds an UNEXPIRED lease, and the settings are still on, of the
   * generation and fingerprint the batch was embedded with. `$1` is the org;
   * the three other parameters are named by number. The lease is judged by
   * `clock_timestamp()`: a write that waited on the settings lock must not
   * pass on the time its transaction began.
   */
  const fence = (gen: string, fp: string, owner: string) => `
    EXISTS (SELECT 1 FROM embedding_settings s
             WHERE s.org_id = $1 AND s.enabled AND s.generation = ${gen} AND s.fingerprint = ${fp})
    AND EXISTS (SELECT 1 FROM embedding_jobs j
                 WHERE j.org_id = $1 AND j.lease_owner = ${owner} AND j.lease_expires_at > clock_timestamp())`;

  /**
   * Re-read right before page text is sent: still on, same generation and
   * fingerprint, lease live (else `stale`), and, for an external embedder, the
   * egress rules still the ones the batch was judged under (`policyKey`, else
   * `policy_changed`: the batch is judged again before anything is sent).
   */
  async function stillCurrent(
    org: string,
    row: EmbeddingSettingsRow,
    policyKey: string | null,
  ): Promise<"current" | "stale" | "policy_changed"> {
    const { rows } = await db.query<{ ok: boolean; same: boolean }>(
      `SELECT (${fence("$2", "$3", "$4")}) AS ok, ($5::text IS NULL OR ${policyKeySql("$1")} = $5) AS same`,
      [org, row.generation, row.fingerprint, id, policyKey],
    );
    if (rows[0]?.ok !== true) return "stale";
    return rows[0].same ? "current" : "policy_changed";
  }

  async function backoffCount(org: string): Promise<number> {
    const { rows } = await db.query<{ n: number }>("SELECT backoff_count AS n FROM embedding_jobs WHERE org_id = $1", [org]);
    return rows[0]?.n ?? 0;
  }

  /**
   * The settings this claim works with, with a size: an endpoint whose size was
   * left unset is asked once (a fixed, content-free text) and the size and
   * fingerprint are stored, which clears any vector of another embedder.
   * An error carries the generation of the settings it came from, so it is
   * recorded against those and never against settings changed since.
   */
  async function settingsWithSize(org: string): Promise<EmbeddingSettingsRow | { error: string; generation: number | null }> {
    const row = await readSettingsRow(org, db);
    if (!row || !row.enabled || row.adapter === "none") return { error: "disabled", generation: null };
    let spec;
    try {
      spec = specOf(row);
    } catch (err) {
      return { error: err instanceof EmbeddingSettingsError ? err.code : "settings_invalid", generation: row.generation };
    }
    if (!spec) return { error: "disabled", generation: null };
    if (row.dim !== null && row.fingerprint !== null) return row;
    let dim: number;
    try {
      dim = await probe(spec);
    } catch (err) {
      return { error: err instanceof EmbedderError ? err.code : "unavailable", generation: row.generation };
    }
    if (!Number.isInteger(dim) || dim < 1 || dim > 4000) return { error: "dimension_mismatch", generation: row.generation };
    const fingerprint = fingerprintOf(spec.adapter, spec.model, dim, spec.baseUrl);
    await tx(async (c) => {
      const { rowCount } = await c.query(
        `UPDATE embedding_settings SET dim = $3, fingerprint = $4, reembed_required = true, updated_at = now()
          WHERE org_id = $1 AND generation = $2 AND dim IS NULL`,
        [org, row.generation, dim, fingerprint],
      );
      if (rowCount) await clearForeignVectors(org, fingerprint, c);
    });
    const again = await readSettingsRow(org, db);
    return again && again.fingerprint ? again : { error: "settings_changed", generation: null };
  }

  function embedderFor(row: EmbeddingSettingsRow): AsyncEmbedder {
    const key = `${row.generation}\0${row.fingerprint}`;
    const hit = embedders.get(row.org_id);
    if (hit && hit.key === key) return hit.embedder;
    const spec = specOf(row)!;
    const embedder = factory({ ...spec, dim: row.dim! });
    embedders.set(row.org_id, { key, embedder });
    return embedder;
  }

  /**
   * Record a failed attempt, fenced like a vector write (and on the chunk's
   * text and attempt count), so an old embedder's failure can never mark a
   * chunk a settings change has just started over.
   */
  async function markFailed(org: string, row: EmbeddingSettingsRow, rows: BatchRow[], code: string): Promise<void> {
    if (rows.length === 0) return;
    await fencedWrite(org, row, rows, async (c, rows) => {
      const retryAt = rows.map((r) => (r.embedding_attempts + 1 >= maxAttempts ? null : chunkBackoffMs(r.embedding_attempts + 1)));
      const { rowCount } = await c.query(
      `UPDATE note_chunks c
          SET embedding_state = 'failed', embedding_attempts = c.embedding_attempts + 1, embedding_error = $6,
              embedding_next_retry_at = CASE WHEN u.wait IS NULL THEN NULL
                                             ELSE now() + make_interval(secs => u.wait::float8 / 1000) END
         FROM unnest($2::text[], $3::text[], $4::text[], $5::float8[], $7::text[], $8::int[])
              AS u(doc, reading, chunk, wait, hash, attempts)
        WHERE ${ORG_CHUNKS} AND c.doc_id = u.doc AND c.reading = u.reading AND c.chunk_id = u.chunk
          AND c.content_hash = u.hash AND c.embedding_attempts = u.attempts
          AND c.embedding_state <> 'embedded'
          AND ${fence("$9", "$10", "$11")}`,
      [
        org,
        rows.map((r) => r.doc_id),
        rows.map((r) => r.reading),
        rows.map((r) => r.chunk_id),
        retryAt,
        code,
        rows.map((r) => r.content_hash),
        rows.map((r) => r.embedding_attempts),
        row.generation,
        row.fingerprint,
        id,
      ],
      );
      return rowCount ?? 0;
    });
  }

  /**
   * Split a batch by egress: the chunks that may go to this embedder, after
   * marking the refused ones `egress_blocked`. One `egressCheck` per distinct
   * set of managed spaces, so each refusal is one audit row.
   *
   * The key of the egress rules and every decision are read in ONE
   * REPEATABLE READ snapshot, so the key is exactly the rules that decided
   * (no edit landing between the key's read and the decision, or an edit and
   * its undo, can pass for them). A refusal is marked only while the rules are
   * still that key (and stamped with it), and the caller sends nothing once
   * they moved: an allowlist edit after the decision is never taken for it.
   */
  async function egressFilter(
    org: string,
    row: EmbeddingSettingsRow,
    embedder: AsyncEmbedder,
    rows: BatchRow[],
  ): Promise<{ allowed: BatchRow[]; policyKey: string | null }> {
    if (!embedder.isExternal || rows.length === 0) return { allowed: rows, policyKey: null };
    const docIds = [...new Set(rows.map((r) => r.doc_id))];
    const { policyKey, refused } = await tx(async (c) => {
      await c.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      const policyKey = await readEmbeddingPolicyKey(org, c);
      const refused = new Set<string>();
      const managed = await managedRootsOfDocs(docIds, c);
      const groups = new Map<string, string[]>();
      for (const d of docIds) {
        const roots = managed.get(d);
        if (!roots) continue;
        const key = [...roots].sort().join(",");
        groups.set(key, [...(groups.get(key) ?? []), d]);
      }
      const principal: EgressPrincipal = { kind: "system", organizationId: org, actor: "embedding_worker" };
      for (const docs of groups.values()) {
        const decision = await egressCheck(principal, docs, { type: "model", name: embedder.model }, { action: "embed", db: c });
        if (!decision.allowed) for (const d of docs) refused.add(d);
      }
      return { policyKey, refused };
    });
    if (refused.size === 0) return { allowed: rows, policyKey };
    const blocked = rows.filter((r) => refused.has(r.doc_id));
    // Fenced on the chunk's text too: an edit since this batch was read (one
    // that moved the page out of the managed space, say) is decided again.
    await fencedWrite(org, row, blocked, async (c, blocked) => {
      const { rowCount } = await c.query(
        `UPDATE note_chunks c
            SET embedding_state = 'egress_blocked', embedding = NULL, embedder_id = NULL, embedding_error = 'model_not_approved',
                embedding_policy_key = $10,
                embedding_next_retry_at = now() + make_interval(secs => $5::float8 / 1000)
           FROM unnest($2::text[], $3::text[], $4::text[], $9::text[]) AS u(doc, reading, chunk, hash)
          WHERE ${ORG_CHUNKS} AND c.doc_id = u.doc AND c.reading = u.reading AND c.chunk_id = u.chunk
            AND c.content_hash = u.hash
            AND ${policyKeySql("$1")} = $10
            AND ${fence("$6", "$7", "$8")}`,
        [
          org,
          blocked.map((r) => r.doc_id),
          blocked.map((r) => r.reading),
          blocked.map((r) => r.chunk_id),
          blockedRecheckMs,
          row.generation,
          row.fingerprint,
          id,
          blocked.map((r) => r.content_hash),
          policyKey,
        ],
      );
      return rowCount ?? 0;
    });
    return { allowed: rows.filter((r) => !refused.has(r.doc_id)), policyKey };
  }

  async function writeVectors(org: string, row: EmbeddingSettingsRow, batch: BatchRow[], vectors: number[][]): Promise<number> {
    const withVectors = batch.map((r, i) => ({ ...r, vector: vectors[i] }));
    return fencedWrite(org, row, withVectors, async (c, rows) => {
      const { rowCount } = await c.query(
      `UPDATE note_chunks c
          SET embedding = u.vec::jsonb, embedder_id = $7, embedding_state = 'embedded', embedding_attempts = 0,
              embedding_next_retry_at = NULL, embedding_error = NULL, embedding_policy_key = NULL
         FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) AS u(doc, reading, chunk, hash, vec)
        WHERE ${ORG_CHUNKS} AND c.doc_id = u.doc AND c.reading = u.reading AND c.chunk_id = u.chunk
          AND c.content_hash = u.hash
          AND ${fence("$8", "$7", "$9")}`,
      [
        org,
        rows.map((r) => r.doc_id),
        rows.map((r) => r.reading),
        rows.map((r) => r.chunk_id),
        rows.map((r) => r.content_hash),
        rows.map((r) => vectorJson(r.vector)),
        row.fingerprint,
        row.generation,
        id,
      ],
      );
      return rowCount ?? 0;
    });
  }

  async function work(org: string, ctx: { generation: number | null }): Promise<EmbeddingRunOutcome> {
    const got = await settingsWithSize(org);
    if ("error" in got) {
      if (got.error === "disabled" || got.error === "settings_changed") {
        await release(org, null);
        return "nothing_due";
      }
      // Against the generation that failed: an admin may have changed the settings meanwhile.
      if (got.generation !== null) await recordSettingsError(org, got.generation, got.error);
      await release(org, got.generation, { backoffMs: settingsBackoffMs(await backoffCount(org)), error: got.error });
      return "settings_error";
    }
    const row = got;
    ctx.generation = row.generation;
    let embedder: AsyncEmbedder;
    try {
      embedder = embedderFor(row);
    } catch (err) {
      const code = err instanceof EmbedderError || err instanceof EmbeddingSettingsError ? err.code : "settings_invalid";
      await recordSettingsError(org, row.generation, code);
      await release(org, row.generation, { backoffMs: settingsBackoffMs(await backoffCount(org)), error: code });
      return "settings_error";
    }
    if (embedder.id !== row.fingerprint || embedder.dim !== row.dim) {
      await recordSettingsError(org, row.generation, "dimension_mismatch");
      await release(org, row.generation, { backoffMs: settingsBackoffMs(await backoffCount(org)), error: "dimension_mismatch" });
      return "settings_error";
    }
    // A vector of another embedder (a model changed while this server was
    // down, an old row): clear it, and search waits for the re-embed. Once per
    // process and fingerprint: a settings change clears them in its own write.
    const checkKey = `${org}:${row.fingerprint}`;
    const { rows: foreign } = checkedForeign.has(checkKey)
      ? { rows: [{ any: false }] }
      : await db.query<{ any: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM note_chunks c WHERE ${ORG_CHUNKS} AND c.embedding IS NOT NULL
                            AND c.embedder_id IS DISTINCT FROM $2) AS any`,
          [org, row.fingerprint],
        );
    checkedForeign.add(checkKey);
    if (foreign[0]?.any) {
      // Settings row first (the lock order): a change since this read cleared them itself.
      await tx(async (c) => {
        const { rows: same } = await c.query(
          `SELECT 1 FROM embedding_settings WHERE org_id = $1 AND generation = $2 FOR UPDATE`,
          [org, row.generation],
        );
        if (same.length === 0) return;
        await clearForeignVectors(org, row.fingerprint, c);
        await c.query(`UPDATE embedding_settings SET reembed_required = true WHERE org_id = $1`, [org]);
      });
    }
    // Egress rules changed since a chunk was blocked: look at it again.
    await db.query(
      `UPDATE note_chunks c SET embedding_state = 'pending', embedding_next_retry_at = NULL, embedding_error = NULL,
              embedding_policy_key = NULL
        WHERE ${ORG_CHUNKS} AND c.embedding_state = 'egress_blocked'
          AND c.embedding_policy_key IS DISTINCT FROM ${policyKeySql("$1")}`,
      [org],
    );
    await ensureVectorIndex(row.fingerprint!, row.dim!, db);

    let heartbeat: NodeJS.Timeout | null = null;
    let lost = false;
    if (opts.heartbeat !== false) {
      heartbeat = setInterval(() => {
        renew(org)
          .then((ok) => {
            if (!ok) lost = true;
          })
          .catch(() => {});
      }, Math.max(1_000, (leaseSeconds * 1000) / 3));
      if (typeof heartbeat.unref === "function") heartbeat.unref();
    }
    let embedded = 0;
    let stale = false;
    /** Due chunks are held by another transaction: give the workspace back with a pause. */
    let contended = false;
    // One settings check per outbound request: never ask for more chunks than
    // the embedder sends in one request, so `embed` makes one call at most.
    const limit = Math.max(1, Math.min(batchSize, embedder.maxBatchSize ?? batchSize));
    try {
      for (let batch = 0; batch < maxBatches; batch++) {
        // Stop early on a lost lease, or when the loop is being stopped.
        if (lost || (loop !== null && !running)) break;
        // A chunk another transaction holds (the indexer rewriting it) is
        // skipped, as the write would skip it: its text is not sent for a
        // vector that could not land. The locks end with this statement.
        const { rows } = await db.query<BatchRow>(
          `SELECT c.doc_id, c.reading, c.chunk_id, c.content_hash, c.heading_path, c.text, c.embedding_attempts
             FROM note_chunks c JOIN notes n ON n.id = c.doc_id AND n.deleted_at IS NULL
            WHERE ${ORG_CHUNKS} AND ${DUE}
            ORDER BY (c.embedding_state = 'pending') DESC, c.updated_at, c.doc_id, c.reading, c.chunk_id
            LIMIT $2
            FOR UPDATE OF c SKIP LOCKED`,
          [org, limit],
        );
        if (rows.length === 0) {
          // Nothing left, or only chunks someone holds: those wait for the pause.
          const { rows: held } = await db.query<{ any: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM note_chunks c JOIN notes n ON n.id = c.doc_id AND n.deleted_at IS NULL
                             WHERE ${ORG_CHUNKS} AND ${DUE}) AS any`,
            [org],
          );
          if (held[0]?.any) {
            contended = true;
            break;
          }
          // Everything there is has been embedded (or is keyword-only): search may use the vectors.
          await db.query(
            `UPDATE embedding_settings s SET reembed_required = false
              WHERE s.org_id = $1 AND s.generation = $2 AND s.reembed_required
                AND NOT EXISTS (SELECT 1 FROM note_chunks c WHERE ${ORG_CHUNKS} AND c.embedding_state = 'pending')`,
            [org, row.generation],
          );
          break;
        }
        const { allowed, policyKey } = await egressFilter(org, row, embedder, rows);
        if (allowed.length === 0) continue;
        // Page text is about to leave for the embedder: the settings, lease and
        // egress rules are read again first, so switching off or to another
        // embedder during the pause between batches sends nothing more to the
        // old one, and a model withdrawn since the decision gets nothing.
        const check = await stillCurrent(org, row, policyKey);
        if (check === "stale") {
          stale = true;
          break;
        }
        // The egress rules moved since this batch was judged: judge it again.
        if (check === "policy_changed") continue;
        let vectors: number[][];
        try {
          vectors = await embedder.embed(allowed.map(embeddingTextOfRow));
        } catch (err) {
          const e = err instanceof EmbedderError ? err : new EmbedderError("bad_response");
          console.error(`[embeddings] embed failed for a workspace: ${e.code}${e.status ? ` (${e.status})` : ""}`);
          if (SETTINGS_ERRORS.has(e.code)) {
            await recordSettingsError(org, row.generation, e.code);
            await release(org, row.generation, { backoffMs: settingsBackoffMs(await backoffCount(org)), error: e.code });
            return "settings_error";
          }
          await markFailed(org, row, allowed, e.code);
          if (e.retryable) {
            await recordSettingsError(org, row.generation, e.code);
            await release(org, row.generation, { backoffMs: orgBackoffMs(await backoffCount(org)), error: e.code });
            return "backoff";
          }
          continue;
        }
        const n = await writeVectors(org, row, allowed, vectors);
        if (n === 0 && allowed.length > 0) {
          // The lease, the settings or the chunks moved: stop, the next claim starts fresh.
          const still = await renew(org);
          if (!still) return "lost_lease";
          // Lease still live: the indexer took the chunks during the call. Pause
          // rather than re-claim at once and send the same text again.
          contended = true;
          break;
        }
        embedded += n;
        await db.query(
          `UPDATE embedding_jobs SET embedded_total = embedded_total + $2, updated_at = now() WHERE org_id = $1`,
          [org, n],
        );
        await db.query(
          `UPDATE embedding_settings SET last_error = NULL, last_error_at = NULL
            WHERE org_id = $1 AND generation = $2 AND last_error IS NOT NULL`,
          [org, row.generation],
        );
        if (batchPauseMs > 0 && batch + 1 < maxBatches) await sleep(batchPauseMs);
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
    }
    if (lost) return "lost_lease";
    // A settings change (or a lost lease) found before sending: the next claim starts fresh.
    if (stale) {
      await release(org, row.generation, {});
      return "nothing_due";
    }
    if (contended) {
      // Contention is no failure. With nothing embedded in this claim the
      // backoff count and the error are left exactly as they were; chunks
      // embedded earlier in this claim are a success like any other pass, so
      // they reset both (`ok`). Either way the pause is no backoff step.
      const { leaseHeld, written } = await release(org, row.generation, { pauseMs: contendedPauseMs, ok: embedded > 0 });
      if (!leaseHeld) return "lost_lease";
      // The settings changed meanwhile: their reset stands, the next claim starts fresh.
      if (!written) return "nothing_due";
      return "contended";
    }
    await release(org, row.generation, { ok: true });
    return embedded > 0 ? "embedded" : "nothing_due";
  }

  async function runOnce(): Promise<EmbeddingRunOutcome> {
    await maintenance();
    const org = await claim();
    if (!org) return "idle";
    const ctx: { generation: number | null } = { generation: null };
    try {
      return await work(org, ctx);
    } catch (err) {
      console.error("[embeddings] worker pass failed:", (err as Error)?.message ?? err);
      await release(org, ctx.generation, { backoffMs: orgBackoffMs(await backoffCount(org).catch(() => 0)), error: "worker_error" }).catch(() => {});
      return "backoff";
    }
  }

  const worker: EmbeddingWorker = {
    id,
    runOnce,
    async drain(maxRuns = 1_000) {
      let runs = 0;
      for (; runs < maxRuns; runs++) {
        const out = await runOnce();
        if (out === "idle") break;
      }
      return runs;
    },
    start() {
      if (running) return;
      running = true;
      current = worker;
      loop = (async () => {
        while (running) {
          let out: EmbeddingRunOutcome = "idle";
          try {
            out = await runOnce();
          } catch (err) {
            console.error("[embeddings] worker loop:", (err as Error)?.message ?? err);
          }
          if (!running) break;
          if (out === "idle" || out === "settings_error" || out === "backoff") {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, pollMs);
              if (typeof t.unref === "function") t.unref();
              wake = () => {
                clearTimeout(t);
                resolve();
              };
            });
            wake = null;
          }
        }
      })();
    },
    async stop() {
      running = false;
      wake?.();
      await loop;
      loop = null;
      if (current === worker) current = null;
    },
    kick() {
      wake?.();
    },
    renew,
  };
  return worker;
}
