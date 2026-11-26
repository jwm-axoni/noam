import { randomUUID } from "node:crypto";
import type pg from "pg";
import { pool } from "../db/pool.js";
import { config } from "../config.js";
import { canReadFolder } from "../factory/access.js";
import { canCreateIn } from "../permissions/http-gates.js";
import { listReadableDocsInVault } from "../permissions/vault-docs.js";
import { defaultLookup } from "./net.js";
import { providerFor } from "./registry.js";
import { runSource, type RunDeps } from "./runner.js";
import { encryptSecret } from "./secrets.js";
import { SourceError, type ProviderEnv } from "./types.js";

/**
 * Source rows: create / update / view, and the schedule tick. The secret
 * (`secret_enc`) is written here and read only by the runner; `sourceView` is
 * the ONE shape any route returns, and it carries `hasSecret`, never the value.
 */

export interface SourceRow {
  id: string;
  org_id: string;
  vault_id: string;
  target_folder_id: string;
  provider: string;
  name: string;
  config: Record<string, unknown>;
  secret_enc: string | null;
  created_by: string | null;
  enabled: boolean;
  delete_missing: boolean;
  schedule_minutes: number | null;
  next_run_at: Date | null;
  last_run_at: Date | null;
  last_run_status: string | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

export function sourceView(r: SourceRow) {
  const provider = providerFor(r.provider);
  return {
    id: r.id,
    orgId: r.org_id,
    vaultId: r.vault_id,
    targetFolderId: r.target_folder_id,
    provider: r.provider,
    upload: provider?.upload ?? false,
    name: r.name,
    config: r.config,
    hasSecret: r.secret_enc !== null,
    createdBy: r.created_by,
    enabled: r.enabled,
    deleteMissing: r.delete_missing,
    scheduleMinutes: r.schedule_minutes,
    nextRunAt: r.next_run_at,
    lastRunAt: r.last_run_at,
    lastRunStatus: r.last_run_status,
    lastError: r.last_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function runView(r: {
  id: string;
  source_id: string;
  trigger: string;
  status: string;
  counts: unknown;
  report: unknown;
  error: string | null;
  started_by: string | null;
  started_at: Date;
  finished_at: Date | null;
}) {
  return {
    id: Number(r.id),
    sourceId: r.source_id,
    trigger: r.trigger,
    status: r.status,
    counts: r.counts,
    report: r.report,
    error: r.error,
    startedBy: r.started_by,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}

interface ReportEntry {
  externalId?: string;
  title?: string;
  docId?: string;
  reason?: string;
  restricted?: boolean;
}
const ENTRY_LISTS = ["conflicts", "failures", "missing"] as const;

/**
 * Run reports as `viewerId` may see them. A report names imported titles and
 * docIds, and a run writes as the CREATOR, so it can name notes (or refused
 * notes in subfolders) the viewer cannot read:
 *
 *   - a viewer who cannot read the target folder gets `report: null` and
 *     `reportRestricted: true` (counts stay: they are only numbers);
 *   - otherwise every entry whose note — its `docId`, else the note its
 *     upstream id is mapped to in `source_items` — is not in the viewer's
 *     readable set (`listReadableDocsInVault`) keeps only `externalId` and
 *     `reason`, plus `restricted: true`. An entry with no note at all (a page
 *     that never landed in Noam) names only upstream data and is kept.
 */
export async function viewerReports<T extends { report: unknown }>(
  runs: T[],
  viewerId: string,
  source: Pick<SourceRow, "id" | "vault_id" | "target_folder_id">,
): Promise<Array<T & { reportRestricted?: boolean }>> {
  if (!runs.length) return [];
  if (!(await canReadFolder(viewerId, source.target_folder_id))) {
    return runs.map((r) => ({ ...r, report: null, reportRestricted: true }));
  }
  const entriesOf = (report: unknown): ReportEntry[] => {
    if (!report || typeof report !== "object") return [];
    const out: ReportEntry[] = [];
    for (const k of ENTRY_LISTS) {
      const list = (report as Record<string, unknown>)[k];
      if (Array.isArray(list)) out.push(...(list as ReportEntry[]));
    }
    return out;
  };
  const all = runs.flatMap((r) => entriesOf(r.report));
  if (!all.length) return runs;
  const extIds = [...new Set(all.filter((e) => !e.docId && e.externalId).map((e) => String(e.externalId)))];
  const mapped = new Map<string, string>();
  if (extIds.length) {
    const { rows } = await pool.query<{ external_id: string; doc_id: string }>(
      "SELECT external_id, doc_id FROM source_items WHERE source_id = $1 AND external_id = ANY($2::text[])",
      [source.id, extIds],
    );
    for (const r of rows) mapped.set(r.external_id, r.doc_id);
  }
  const readable = await listReadableDocsInVault(viewerId, source.vault_id);
  const redact = (e: ReportEntry): ReportEntry => {
    const docId = e.docId ?? (e.externalId !== undefined ? mapped.get(String(e.externalId)) : undefined);
    if (!docId || readable.has(docId)) return e;
    return { externalId: e.externalId, reason: e.reason, restricted: true };
  };
  return runs.map((r) => {
    if (!r.report || typeof r.report !== "object") return r;
    const report = { ...(r.report as Record<string, unknown>) };
    for (const k of ENTRY_LISTS) {
      const list = report[k];
      if (Array.isArray(list)) report[k] = (list as ReportEntry[]).map(redact);
    }
    return { ...r, report };
  });
}

export const MAX_SOURCES_PER_ORG = 50;

function providerEnv(deps: Pick<RunDeps, "fetch" | "lookup" | "allowPrivateNetworks">): ProviderEnv {
  return {
    fetch: deps.fetch ?? fetch,
    lookup: deps.lookup ?? defaultLookup,
    allowPrivateNetworks: deps.allowPrivateNetworks ?? config.sourcesAllowPrivateNetworks,
  };
}

function parseName(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 200) {
    throw new SourceError(400, "invalid_name", "name must be a non-empty string of at most 200 characters");
  }
  return raw.trim();
}

function parseSchedule(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 15 || raw > 10080) {
    throw new SourceError(400, "invalid_schedule", "scheduleMinutes must be null or an integer from 15 to 10080");
  }
  return raw;
}

function parseBool(raw: unknown, field: string): boolean {
  if (typeof raw !== "boolean") throw new SourceError(400, "invalid_body", `${field} must be a boolean`);
  return raw;
}

function parseConfigObject(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SourceError(400, "invalid_config", "config must be an object");
  }
  return raw as Record<string, unknown>;
}

async function checkTarget(userId: string, vaultId: string, folderId: unknown): Promise<string> {
  if (typeof folderId !== "string") {
    throw new SourceError(400, "invalid_target", "targetFolderId is required");
  }
  const { rows } = await pool.query("SELECT 1 FROM folders WHERE id = $1 AND vault_id = $2", [folderId, vaultId]);
  if (!rows[0]) throw new SourceError(400, "invalid_target", "targetFolderId must be a folder of this workspace");
  if (!(await canCreateIn(userId, vaultId, folderId))) {
    throw new SourceError(403, "no_write_access", "You cannot create notes in the target folder");
  }
  return folderId;
}

export async function createSource(
  input: { userId: string; orgId: string; vaultId: string; body: Record<string, unknown> },
  deps: Pick<RunDeps, "fetch" | "lookup" | "allowPrivateNetworks"> = {},
): Promise<SourceRow> {
  const b = input.body;
  const provider = typeof b.provider === "string" ? providerFor(b.provider) : null;
  if (!provider) throw new SourceError(400, "unknown_provider", "provider must be one of the listed providers");
  const name = parseName(b.name);
  const target = await checkTarget(input.userId, input.vaultId, b.targetFolderId);
  const schedule = parseSchedule(b.scheduleMinutes);
  if (schedule !== null && provider.upload) {
    throw new SourceError(400, "invalid_schedule", "An uploaded export cannot run on a schedule");
  }
  const enabled = b.enabled === undefined ? true : parseBool(b.enabled, "enabled");
  const deleteMissing = b.deleteMissing === undefined ? false : parseBool(b.deleteMissing, "deleteMissing");
  const v = await provider.validateConfig(parseConfigObject(b.config), null, providerEnv(deps));
  if (provider.needsSecret && !v.secret) throw new SourceError(400, "secret_required", "A token is required");
  const { rows: n } = await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM sources WHERE org_id = $1", [
    input.orgId,
  ]);
  if (Number(n[0].n) >= MAX_SOURCES_PER_ORG) {
    throw new SourceError(409, "source_limit", `An organization can have at most ${MAX_SOURCES_PER_ORG} sources`);
  }
  const { rows } = await pool.query<SourceRow>(
    `INSERT INTO sources (id, org_id, vault_id, target_folder_id, provider, name, config, secret_enc, created_by,
                          enabled, delete_missing, schedule_minutes, next_run_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
             CASE WHEN $12::int IS NULL THEN NULL ELSE now() END)
     RETURNING *`,
    [
      randomUUID(),
      input.orgId,
      input.vaultId,
      target,
      provider.id,
      name,
      JSON.stringify(v.config),
      v.secret ? encryptSecret(v.secret) : null,
      input.userId,
      enabled,
      deleteMissing,
      schedule,
    ],
  );
  return rows[0];
}

/**
 * PATCH. A change to what the source reads or where it writes (config, token,
 * target, deleteMissing) re-binds `created_by` to the caller, after the caller's own
 * `canCreateIn` on the target: nobody points another person's source at a
 * place only that person may write.
 */
export async function updateSource(
  source: SourceRow,
  userId: string,
  body: Record<string, unknown>,
  deps: Pick<RunDeps, "fetch" | "lookup" | "allowPrivateNetworks"> = {},
): Promise<SourceRow> {
  const provider = providerFor(source.provider);
  if (!provider) throw new SourceError(409, "unknown_provider", "Unknown provider");
  const sets: string[] = [];
  const vals: unknown[] = [source.id];
  const set = (col: string, v: unknown) => {
    vals.push(v);
    sets.push(`${col} = $${vals.length}`);
  };
  let rebind = false;
  if (body.name !== undefined) set("name", parseName(body.name));
  if (body.enabled !== undefined) set("enabled", parseBool(body.enabled, "enabled"));
  if (body.deleteMissing !== undefined) {
    const v = parseBool(body.deleteMissing, "deleteMissing");
    set("delete_missing", v);
    // Deleting notes is a write AS the creator: whoever turns it on owns it.
    if (v !== source.delete_missing) rebind = true;
  }
  if (body.scheduleMinutes !== undefined) {
    const s = parseSchedule(body.scheduleMinutes);
    if (s !== null && provider.upload) {
      throw new SourceError(400, "invalid_schedule", "An uploaded export cannot run on a schedule");
    }
    set("schedule_minutes", s);
    set("next_run_at", s === null ? null : new Date());
  }
  let targetId = source.target_folder_id;
  if (body.targetFolderId !== undefined && body.targetFolderId !== source.target_folder_id) {
    targetId = await checkTarget(userId, source.vault_id, body.targetFolderId);
    set("target_folder_id", targetId);
    rebind = true;
  }
  if (body.config !== undefined) {
    const v = await provider.validateConfig(parseConfigObject(body.config), source.config, providerEnv(deps));
    set("config", JSON.stringify(v.config));
    if (v.secret !== undefined) set("secret_enc", encryptSecret(v.secret));
    rebind = true;
  }
  if (rebind) {
    if (targetId === source.target_folder_id) await checkTarget(userId, source.vault_id, targetId);
    set("created_by", userId);
  }
  if (!sets.length) return source;
  const { rows } = await pool.query<SourceRow>(
    `UPDATE sources SET ${sets.join(", ")}, updated_at = now() WHERE id = $1 RETURNING *`,
    vals,
  );
  return rows[0];
}

// ── schedule ────────────────────────────────────────────────────────────────

export const SOURCES_TICK_LOCK_KEY = "noam.sources.tick";
/** Scheduled runs per tick; the rest wait for the next tick. */
export const SOURCES_RUNS_PER_TICK = 5;

export async function runSourcesTick(deps: RunDeps, db: pg.Pool = pool): Promise<{ ran: boolean; runs: number }> {
  const lockClient = await db.connect();
  let locked = false;
  try {
    const { rows: l } = await lockClient.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok",
      [SOURCES_TICK_LOCK_KEY],
    );
    locked = l[0]?.ok === true;
    if (!locked) return { ran: false, runs: 0 };
    const { rows } = await db.query<{ id: string; provider: string }>(
      `SELECT id, provider FROM sources
        WHERE enabled AND schedule_minutes IS NOT NULL AND next_run_at <= now()
        ORDER BY next_run_at, id LIMIT $1`,
      [SOURCES_RUNS_PER_TICK],
    );
    let runs = 0;
    for (const r of rows) {
      if (providerFor(r.provider)?.upload) continue;
      try {
        await runSource(r.id, { trigger: "schedule", userId: null }, deps);
        runs++;
      } catch (err) {
        if (!(err instanceof SourceError && err.code === "run_in_progress")) {
          console.error(`[sources] scheduled run of ${r.id} failed:`, err);
        }
      }
    }
    return { ran: true, runs };
  } finally {
    if (locked) {
      await lockClient.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [SOURCES_TICK_LOCK_KEY]).catch(() => {});
    }
    lockClient.release();
  }
}

/** The in-process interval (SOURCES_POLL_SECONDS; 0 = off). */
export function startSourcesScheduler(seconds: number, deps: RunDeps): { stop(): void } | null {
  if (!(seconds > 0)) return null;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    runSourcesTick(deps)
      .catch((err) => console.error("[sources] tick failed:", err))
      .finally(() => {
        running = false;
      });
  }, seconds * 1000);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
