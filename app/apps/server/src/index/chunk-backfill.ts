import type pg from "pg";
import { CHUNKER_VERSION } from "@noam/contracts/chunks";
import { pool as defaultPool } from "../db/pool.js";
import { approvedTitleOf, chunkDoc, liveTitleOf } from "./chunks.js";

/**
 * The passage index backfill (migration 062 `chunk_backfill`): chunks every
 * note of a vault that the indexer has not chunked yet, both readings.
 *
 * Resumable: one row per vault keeps a doc_id cursor, written after each
 * batch, so a restart carries on after the last batch it finished. A note
 * whose readings are already current (the live state names the revision the
 * indexer last saw, the approved state names its current approval, both at
 * this chunker version and title) is skipped without decoding its Yjs state.
 *
 * Gentle on Postgres: one vault at a time, batches of `batchSize` notes, each
 * note in its own short transaction, and a pause between batches. One process
 * runs a vault at a time (a session advisory lock), so several instances may
 * all call `resumeChunkBackfills` at boot.
 */

type Queryable = Pick<pg.Pool, "query">;
type Pool = Queryable & Pick<pg.Pool, "connect">;

export const CHUNK_BACKFILL_BATCH = 50;
export const CHUNK_BACKFILL_PAUSE_MS = 100;

export type BackfillStatus = "pending" | "running" | "done" | "failed";

export interface BackfillOptions {
  batchSize?: number;
  pauseMs?: number;
  /** Stop after this many batches (tests: simulate a restart mid-way). */
  maxBatches?: number;
  db?: Pool;
}

interface CandidateRow {
  id: string;
  vault_id: string;
  title: string | null;
  rel_path: string;
  source_revision: string | null;
  live_rev: string | null;
  live_title: string | null;
  live_ver: number | null;
  appr_rev: string | null;
  appr_path: string | null;
  aps_rev: string | null;
  aps_title: string | null;
  aps_ver: number | null;
}

/** Does this note need a re-chunk? Pure, over what the batch query read. */
export function needsChunking(r: CandidateRow): boolean {
  const liveCurrent =
    r.live_rev !== null &&
    r.live_ver === CHUNKER_VERSION &&
    r.source_revision !== null &&
    r.live_rev === r.source_revision &&
    r.live_title === liveTitleOf(r);
  if (!liveCurrent) return true;
  if (r.appr_rev === null) return r.aps_rev !== null;
  return !(r.aps_rev === r.appr_rev && r.aps_ver === CHUNKER_VERSION && r.aps_title === approvedTitleOf(r, r.appr_path));
}

const BATCH_SQL = `
  SELECT n.id, n.vault_id, n.title, n.rel_path,
         ks.source_revision,
         ls.revision AS live_rev, ls.title AS live_title, ls.chunker_version AS live_ver,
         a.revision AS appr_rev, a.rel_path AS appr_path,
         aps.revision AS aps_rev, aps.title AS aps_title, aps.chunker_version AS aps_ver
    FROM notes n
    LEFT JOIN note_knowledge_state ks ON ks.doc_id = n.id
    LEFT JOIN note_chunk_state ls ON ls.doc_id = n.id AND ls.reading = 'live'
    LEFT JOIN note_chunk_state aps ON aps.doc_id = n.id AND aps.reading = 'approved'
    LEFT JOIN LATERAL (
      SELECT revision, rel_path FROM note_approvals WHERE doc_id = n.id ORDER BY id DESC LIMIT 1
    ) a ON true
   WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id > $2
   ORDER BY n.id
   LIMIT $3`;

/**
 * `total` and `processed` are both counted from the vault's live notes NOW
 * (processed = those at or before the cursor), so a note deleted or added
 * mid-run never leaves `processed > total`. `cursor` is the SQL for the
 * cursor this update leaves behind (inside an UPDATE the column itself is
 * still the old value).
 */
function progressSql(cursor: string): string {
  return `total = (SELECT count(*) FROM notes WHERE vault_id = $1 AND deleted_at IS NULL),
          processed = (SELECT count(*) FROM notes WHERE vault_id = $1 AND deleted_at IS NULL AND id <= ${cursor})`;
}

function lockKey(vaultId: string): string {
  return `chunk_backfill:${vaultId}`;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === "function") t.unref();
  });

/**
 * Queue a backfill for each vault. A vault with no row, or whose last run is
 * done or failed, starts over from the beginning; one already pending or
 * running keeps its cursor (a resume). Returns the vaults it (re)queued.
 */
export async function enqueueChunkBackfill(vaultIds: string[], db: Queryable = defaultPool): Promise<string[]> {
  if (vaultIds.length === 0) return [];
  const { rows } = await db.query<{ vault_id: string }>(
    `INSERT INTO chunk_backfill (vault_id, status)
       SELECT v.id, 'pending' FROM vaults v WHERE v.id = ANY($1::text[])
     ON CONFLICT (vault_id) DO UPDATE
       SET status = 'pending', cursor = '', processed = 0, chunked = 0, failed = 0,
           last_error = NULL, started_at = NULL, finished_at = NULL, updated_at = now()
       WHERE chunk_backfill.status IN ('done', 'failed')
     RETURNING vault_id`,
    [vaultIds],
  );
  return rows.map((r) => r.vault_id);
}

/**
 * Run (or resume) one vault's backfill to the end. Returns what it did:
 * `busy` when another process holds the vault, `idle` when nothing was queued.
 */
export async function runChunkBackfill(
  vaultId: string,
  opts: BackfillOptions = {},
): Promise<"done" | "failed" | "stopped" | "busy" | "idle"> {
  const db = opts.db ?? defaultPool;
  const batchSize = opts.batchSize ?? CHUNK_BACKFILL_BATCH;
  const pauseMs = opts.pauseMs ?? CHUNK_BACKFILL_PAUSE_MS;
  const lock = await db.connect();
  try {
    const { rows: got } = await lock.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok",
      [lockKey(vaultId)],
    );
    if (!got[0]?.ok) return "busy";
    try {
      const { rows } = await db.query<{ status: BackfillStatus; cursor: string }>(
        "SELECT status, cursor FROM chunk_backfill WHERE vault_id = $1",
        [vaultId],
      );
      const job = rows[0];
      if (!job || job.status === "done" || job.status === "failed") return "idle";
      await db.query(
        `UPDATE chunk_backfill
            SET status = 'running', started_at = coalesce(started_at, now()), last_error = NULL, updated_at = now(),
                ${progressSql("chunk_backfill.cursor")}
          WHERE vault_id = $1`,
        [vaultId],
      );
      let cursor = job.cursor;
      for (let batch = 0; ; batch++) {
        if (opts.maxBatches !== undefined && batch >= opts.maxBatches) return "stopped";
        let candidates: CandidateRow[];
        try {
          candidates = (await db.query<CandidateRow>(BATCH_SQL, [vaultId, cursor, batchSize])).rows;
        } catch (err) {
          await recordFailure(db, vaultId, err);
          return "failed";
        }
        if (candidates.length === 0) break;
        let chunked = 0;
        let failed = 0;
        let lastError: string | null = null;
        for (const row of candidates) {
          if (!needsChunking(row)) continue;
          try {
            const r = await chunkDoc(row.id, db);
            if (r && (r.live || r.approved)) chunked++;
          } catch (err) {
            failed++;
            lastError = errorCode(err);
            console.error(`[chunks] backfill failed for ${row.id}:`, err);
          }
        }
        cursor = candidates[candidates.length - 1].id;
        await db.query(
          `UPDATE chunk_backfill
              SET cursor = $2, chunked = chunked + $3, failed = failed + $4,
                  last_error = coalesce($5, last_error), updated_at = now(), ${progressSql("$2")}
            WHERE vault_id = $1`,
          [vaultId, cursor, chunked, failed, lastError],
        );
        if (candidates.length < batchSize) break;
        if (pauseMs > 0) await sleep(pauseMs);
      }
      await db.query(
        `UPDATE chunk_backfill
            SET status = 'done', finished_at = now(), updated_at = now(), ${progressSql("chunk_backfill.cursor")}
          WHERE vault_id = $1`,
        [vaultId],
      );
      return "done";
    } finally {
      await lock.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey(vaultId)]).catch(() => {});
    }
  } finally {
    lock.release();
  }
}

/** A fixed, content-free reason: an error message could quote note text. */
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code) ? `chunk_failed:${code}` : "chunk_failed";
}

async function recordFailure(db: Queryable, vaultId: string, err: unknown): Promise<void> {
  console.error(`[chunks] backfill of vault ${vaultId} stopped:`, err);
  await db
    .query(
      "UPDATE chunk_backfill SET status = 'failed', last_error = $2, updated_at = now() WHERE vault_id = $1",
      [vaultId, errorCode(err)],
    )
    .catch(() => {});
}

/**
 * Boot: queue every vault that has never been backfilled, and every vault
 * with a live note whose chunks are not current: a live reading missing or at
 * an older chunker version, or an approved reading that is not the note's
 * current approval (a crash between an approval and its chunks, an approval
 * row gone, a version bump). Then drain. Best-effort.
 */
export async function resumeChunkBackfills(opts: BackfillOptions = {}): Promise<number> {
  const db = opts.db ?? defaultPool;
  await db.query(
    `INSERT INTO chunk_backfill (vault_id, status)
       SELECT v.id, 'pending' FROM vaults v
        WHERE NOT EXISTS (SELECT 1 FROM chunk_backfill b WHERE b.vault_id = v.id)
     ON CONFLICT (vault_id) DO NOTHING`,
  );
  const { rows } = await db.query<{ vault_id: string }>(
    `SELECT DISTINCT n.vault_id FROM notes n
       LEFT JOIN note_chunk_state s ON s.doc_id = n.id AND s.reading = 'live'
       LEFT JOIN note_chunk_state aps ON aps.doc_id = n.id AND aps.reading = 'approved'
       LEFT JOIN LATERAL (
         SELECT revision FROM note_approvals WHERE doc_id = n.id ORDER BY id DESC LIMIT 1
       ) a ON true
      WHERE n.deleted_at IS NULL
        AND (s.doc_id IS NULL OR s.chunker_version <> $1
             OR (a.revision IS NULL) <> (aps.doc_id IS NULL)
             OR aps.revision <> a.revision OR aps.chunker_version <> $1)`,
    [CHUNKER_VERSION],
  );
  await enqueueChunkBackfill(rows.map((r) => r.vault_id), db);
  return kickChunkBackfills(opts);
}

/**
 * Run every pending or running vault backfill on this process, one at a time,
 * re-reading the queue until a pass finds nothing it has not tried, so a vault
 * queued while another runs is picked up in the same drain.
 */
export async function drainChunkBackfills(opts: BackfillOptions = {}): Promise<number> {
  const db = opts.db ?? defaultPool;
  const tried = new Set<string>();
  let done = 0;
  for (;;) {
    const { rows } = await db.query<{ vault_id: string }>(
      "SELECT vault_id FROM chunk_backfill WHERE status IN ('pending', 'running') ORDER BY updated_at, vault_id",
    );
    const next = rows.map((r) => r.vault_id).filter((id) => !tried.has(id));
    if (next.length === 0) return done;
    for (const vaultId of next) {
      tried.add(vaultId);
      try {
        if ((await runChunkBackfill(vaultId, opts)) === "done") done++;
      } catch (err) {
        await recordFailure(db, vaultId, err);
      }
    }
  }
}

let draining: Promise<number> | null = null;
let kickedAgain = false;

/**
 * Start a drain unless one is already running here; never throws. A kick
 * while one runs (a vault requeued after the drain already ran it) makes it
 * drain once more before it settles, and the promise it returns covers that.
 */
export function kickChunkBackfills(opts: BackfillOptions = {}): Promise<number> {
  if (draining) {
    kickedAgain = true;
    return draining;
  }
  draining = (async () => {
    let done = 0;
    do {
      kickedAgain = false;
      try {
        done += await drainChunkBackfills(opts);
      } catch (err) {
        console.error("[chunks] backfill drain failed:", err);
      }
    } while (kickedAgain);
    return done;
  })().finally(() => {
    draining = null;
  });
  return draining;
}

// ── status (Settings › System) ──────────────────────────────────────────────

export interface PassageIndexVaultStatus {
  vaultId: string;
  notes: number;
  liveChunked: number;
  approvedNotes: number;
  approvedChunked: number;
  chunks: number;
  embeddedChunks: number;
  backfill: {
    status: BackfillStatus;
    total: number;
    processed: number;
    chunked: number;
    failed: number;
    lastError: string | null;
    startedAt: string | null;
    finishedAt: string | null;
    updatedAt: string;
  } | null;
}

export interface PassageIndexStatus {
  chunkerVersion: number;
  notes: number;
  liveChunked: number;
  pending: number;
  approvedNotes: number;
  approvedChunked: number;
  chunks: number;
  embeddedChunks: number;
  status: "current" | "pending" | "running" | "failed";
  vaults: PassageIndexVaultStatus[];
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

/**
 * Coverage of the passage index for one workspace's vaults, counted from the
 * index itself (not the job's counters): a note's live reading is current when
 * its state names the revision the indexer last saw, at this chunker version.
 * Counts only, never a title or text.
 */
export async function passageIndexStatus(orgId: string, db: Queryable = defaultPool): Promise<PassageIndexStatus> {
  const { rows } = await db.query<{
    vault_id: string;
    notes: number;
    live_chunked: number;
    approved_notes: number;
    approved_chunked: number;
    chunks: number;
    embedded: number;
    status: BackfillStatus | null;
    total: number | null;
    processed: number | null;
    chunked: number | null;
    failed: number | null;
    last_error: string | null;
    started_at: Date | null;
    finished_at: Date | null;
    updated_at: Date | null;
  }>(
    `SELECT v.id AS vault_id,
            (SELECT count(*)::int FROM notes n WHERE n.vault_id = v.id AND n.deleted_at IS NULL) AS notes,
            (SELECT count(*)::int FROM notes n
               JOIN note_chunk_state s ON s.doc_id = n.id AND s.reading = 'live'
               LEFT JOIN note_knowledge_state ks ON ks.doc_id = n.id
              WHERE n.vault_id = v.id AND n.deleted_at IS NULL AND s.chunker_version = $2
                AND (ks.source_revision IS NULL OR ks.source_revision = s.revision)) AS live_chunked,
            (SELECT count(DISTINCT a.doc_id)::int FROM note_approvals a
               JOIN notes n ON n.id = a.doc_id AND n.deleted_at IS NULL
              WHERE n.vault_id = v.id) AS approved_notes,
            (SELECT count(*)::int FROM notes n
               JOIN note_chunk_state s ON s.doc_id = n.id AND s.reading = 'approved'
              WHERE n.vault_id = v.id AND n.deleted_at IS NULL AND s.chunker_version = $2
                AND s.revision = (SELECT revision FROM note_approvals a WHERE a.doc_id = n.id ORDER BY a.id DESC LIMIT 1))
              AS approved_chunked,
            (SELECT count(*)::int FROM note_chunks c WHERE c.vault_id = v.id) AS chunks,
            (SELECT count(*)::int FROM note_chunks c WHERE c.vault_id = v.id AND c.embedding IS NOT NULL) AS embedded,
            b.status, b.total, b.processed, b.chunked, b.failed, b.last_error, b.started_at, b.finished_at, b.updated_at
       FROM vaults v
       LEFT JOIN chunk_backfill b ON b.vault_id = v.id
      WHERE v.organization_id = $1
      ORDER BY v.created_at, v.id`,
    [orgId, CHUNKER_VERSION],
  );
  const vaults: PassageIndexVaultStatus[] = rows.map((r) => ({
    vaultId: r.vault_id,
    notes: r.notes,
    liveChunked: r.live_chunked,
    approvedNotes: r.approved_notes,
    approvedChunked: r.approved_chunked,
    chunks: r.chunks,
    embeddedChunks: r.embedded,
    backfill: r.status
      ? {
          status: r.status,
          total: r.total ?? 0,
          processed: r.processed ?? 0,
          chunked: r.chunked ?? 0,
          failed: r.failed ?? 0,
          lastError: r.last_error,
          startedAt: iso(r.started_at),
          finishedAt: iso(r.finished_at),
          updatedAt: iso(r.updated_at)!,
        }
      : null,
  }));
  const sum = (f: (v: PassageIndexVaultStatus) => number) => vaults.reduce((a, v) => a + f(v), 0);
  const notes = sum((v) => v.notes);
  const liveChunked = sum((v) => v.liveChunked);
  const approvedNotes = sum((v) => v.approvedNotes);
  const approvedChunked = sum((v) => v.approvedChunked);
  const jobs = vaults.map((v) => v.backfill?.status);
  const status = jobs.includes("running")
    ? "running"
    : jobs.includes("failed")
      ? "failed"
      : liveChunked < notes || approvedChunked < approvedNotes || jobs.includes("pending")
        ? "pending"
        : "current";
  return {
    chunkerVersion: CHUNKER_VERSION,
    notes,
    liveChunked,
    pending: notes - liveChunked + (approvedNotes - approvedChunked),
    approvedNotes,
    approvedChunked,
    chunks: sum((v) => v.chunks),
    embeddedChunks: sum((v) => v.embeddedChunks),
    status,
    vaults,
  };
}
