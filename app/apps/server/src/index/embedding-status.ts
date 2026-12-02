import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { readEmbeddingSettings, readSettingsRow, type EmbeddingSettingsRow } from "./embedding-settings.js";
import { pgvectorAvailable } from "./vector-index.js";

/**
 * Where a workspace's meaning search stands (Settings and MCP
 * `get_index_health`). Counts and codes only: never a vector, a title or a
 * word of a page.
 */

type Queryable = Pick<pg.Pool, "query">;

export type SemanticReason =
  | "disabled"
  | "no_embedder"
  | "dimension_unknown"
  | "pgvector_unavailable"
  | "reembed_in_progress";

/** Why vector search is off for this workspace, or null when it may run. Mixed models are never queried. */
export async function semanticBlocker(
  row: EmbeddingSettingsRow | null,
  db: Queryable = defaultPool,
): Promise<SemanticReason | null> {
  if (!row || !row.enabled) return "disabled";
  if (row.adapter === "none" || !row.model) return "no_embedder";
  if (!row.fingerprint || !row.dim) return "dimension_unknown";
  if (!(await pgvectorAvailable(db))) return "pgvector_unavailable";
  if (row.reembed_required) return "reembed_in_progress";
  return null;
}

export interface EmbeddingStatus {
  enabled: boolean;
  provider: { adapter: string; model: string | null; dim: number | null; fingerprint: string | null; isExternal: boolean };
  pgvectorAvailable: boolean;
  semanticReady: boolean;
  /** Why it is not ready, as a code. */
  semanticReason: SemanticReason | null;
  reembedRequired: boolean;
  vectorsPurgeAfter: string | null;
  chunks: { total: number; embedded: number; pending: number; egressBlocked: number; failed: number; retrying: number };
  /** Share of the chunks that can be embedded that are (egress-blocked ones never can). */
  progress: number;
  worker: {
    leaseHeld: boolean;
    leaseExpiresAt: string | null;
    lastRunAt: string | null;
    nextRunAt: string | null;
    embeddedTotal: number;
    lastError: string | null;
  };
  lastError: string | null;
  lastErrorAt: string | null;
}

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

export async function embeddingStatus(orgId: string, db: Queryable = defaultPool): Promise<EmbeddingStatus> {
  const row = await readSettingsRow(orgId, db);
  const view = await readEmbeddingSettings(orgId, db);
  const { rows: counts } = await db.query<{
    total: number;
    embedded: number;
    pending: number;
    blocked: number;
    failed: number;
    retrying: number;
  }>(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE c.embedding_state = 'embedded' AND c.embedder_id = $2)::int AS embedded,
            count(*) FILTER (WHERE c.embedding_state = 'pending'
                              OR (c.embedding_state = 'embedded' AND c.embedder_id IS DISTINCT FROM $2))::int AS pending,
            count(*) FILTER (WHERE c.embedding_state = 'egress_blocked')::int AS blocked,
            count(*) FILTER (WHERE c.embedding_state = 'failed')::int AS failed,
            count(*) FILTER (WHERE c.embedding_state = 'failed' AND c.embedding_next_retry_at IS NOT NULL)::int AS retrying
       FROM note_chunks c
       JOIN notes n ON n.id = c.doc_id AND n.deleted_at IS NULL
      WHERE c.vault_id IN (SELECT id FROM vaults WHERE organization_id = $1)`,
    [orgId, row?.fingerprint ?? null],
  );
  const c = counts[0];
  const { rows: jobs } = await db.query<{
    lease_owner: string | null;
    lease_expires_at: Date | null;
    last_run_at: Date | null;
    next_run_at: Date | null;
    embedded_total: string;
    last_error: string | null;
    live: boolean;
  }>(
    `SELECT lease_owner, lease_expires_at, last_run_at, next_run_at, embedded_total, last_error,
            (lease_owner IS NOT NULL AND lease_expires_at > now()) AS live
       FROM embedding_jobs WHERE org_id = $1`,
    [orgId],
  );
  const j = jobs[0];
  const reason = await semanticBlocker(row, db);
  const embeddable = c.total - c.blocked;
  return {
    enabled: view.enabled,
    provider: { adapter: view.adapter, model: view.model, dim: view.dim, fingerprint: view.fingerprint, isExternal: view.isExternal },
    pgvectorAvailable: view.pgvectorAvailable,
    semanticReady: reason === null,
    semanticReason: reason,
    reembedRequired: view.reembedRequired,
    vectorsPurgeAfter: view.vectorsPurgeAfter,
    chunks: {
      total: c.total,
      embedded: c.embedded,
      pending: c.pending,
      egressBlocked: c.blocked,
      failed: c.failed,
      retrying: c.retrying,
    },
    progress: embeddable > 0 ? Math.min(1, c.embedded / embeddable) : view.enabled ? 1 : 0,
    worker: {
      leaseHeld: j?.live ?? false,
      leaseExpiresAt: j?.live ? iso(j.lease_expires_at) : null,
      lastRunAt: iso(j?.last_run_at),
      nextRunAt: iso(j?.next_run_at),
      embeddedTotal: Number(j?.embedded_total ?? 0),
      lastError: j?.last_error ?? null,
    },
    lastError: view.lastError,
    lastErrorAt: iso(row?.last_error_at),
  };
}
