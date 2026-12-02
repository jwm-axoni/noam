import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type pg from "pg";
import { config } from "../config.js";
import { pool as defaultPool } from "../db/pool.js";
import { createLocalEmbedder, DEFAULT_LOCAL_MODEL, LOCAL_MODELS, localRuntimeProblem } from "./embedders/local.js";
import { createOpenAiEmbedder, endpointProblem, probeDimension } from "./embedders/openai.js";
import { fingerprintOf, type AsyncEmbedder } from "./embedders/types.js";
import { pgvectorAvailable } from "./vector-index.js";

/**
 * A workspace's meaning-search settings (migration 064 `embedding_settings`):
 * the switch and the embedder its admin chose. This module checks no role:
 * the routes do.
 *
 * Rules every write keeps:
 *   - Nothing is embedded unless `enabled` and an adapter is chosen.
 *   - The API key is encrypted (AES-256-GCM, HKDF of SOURCES_SECRET_KEY else
 *     JWT_SECRET, the workspace id as additional data) and never returned:
 *     only `hasApiKey`.
 *   - `fingerprint` = `<adapter>:<model>:<dim>` (`@<endpoint hash>` for an
 *     endpoint, which can serve other weights under one name). A change of fingerprint (or
 *     turning on) sets `reembed_required`; every vector of another embedder is
 *     cleared and its chunk queued again, so a query never mixes two models.
 *     Semantic search stays off until the worker has embedded everything.
 *   - Turning off keeps the vectors for `EMBEDDINGS_PURGE_GRACE_HOURS`
 *     (`vectors_purge_after`); turning on again before then clears the purge,
 *     and after it (the worker was down) deletes them and embeds again.
 *   - A stored key belongs to one endpoint: changing the base URL's origin (or
 *     the adapter) without a new key removes it.
 */

type Queryable = Pick<pg.Pool, "query">;
type Pool = Queryable & Pick<pg.Pool, "connect">;

export type EmbeddingAdapterChoice = "none" | "local" | "openai";

export interface EmbeddingSettingsRow {
  org_id: string;
  enabled: boolean;
  adapter: EmbeddingAdapterChoice;
  model: string | null;
  base_url: string | null;
  api_key_enc: string | null;
  dim: number | null;
  fingerprint: string | null;
  generation: number;
  reembed_required: boolean;
  vectors_purge_after: Date | null;
  last_error: string | null;
  last_error_at: Date | null;
  updated_at: Date;
}

export interface EmbeddingSettingsView {
  enabled: boolean;
  adapter: EmbeddingAdapterChoice;
  model: string | null;
  baseUrl: string | null;
  hasApiKey: boolean;
  /** A stored key the server can no longer decrypt (its secret was rotated). */
  apiKeyUnreadable: boolean;
  dim: number | null;
  fingerprint: string | null;
  /** True when page text leaves the server (the OpenAI-compatible endpoint). */
  isExternal: boolean;
  vectorsPurgeAfter: string | null;
  pgvectorAvailable: boolean;
  reembedRequired: boolean;
  lastError: string | null;
  updatedAt: string | null;
  /** The built-in models an admin can pick, for the setup screen. */
  localModels: Array<{ model: string; dim: number; label: string }>;
  /** False when this server's platform cannot run the built-in model (e.g. a musl/Alpine image). */
  localModelSupported: boolean;
  /** Hours the vectors are kept after meaning search is turned off (`EMBEDDINGS_PURGE_GRACE_HOURS`), for the setup screen's confirm. */
  purgeGraceHours: number;
}

export class EmbeddingSettingsError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

// ── the key, encrypted at rest ──────────────────────────────────────────────

function keyMaterial(): Buffer {
  const material = process.env.SOURCES_SECRET_KEY || config.jwtSecret;
  return Buffer.from(hkdfSync("sha256", material, "noam-embeddings", "embedding-key-v1", 32));
}

function encryptKey(plain: string, orgId: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyMaterial(), iv);
  c.setAAD(Buffer.from(orgId, "utf8"));
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1:${Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64")}`;
}

/** Null when it cannot be read (a rotated secret, or a row copied from another workspace). */
export function decryptKey(stored: string, orgId: string): string | null {
  try {
    if (!stored.startsWith("v1:")) return null;
    const raw = Buffer.from(stored.slice(3), "base64");
    const d = createDecipheriv("aes-256-gcm", keyMaterial(), raw.subarray(0, 12));
    d.setAAD(Buffer.from(orgId, "utf8"));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

// ── reading ─────────────────────────────────────────────────────────────────

const COLUMNS = `org_id, enabled, adapter, model, base_url, api_key_enc, dim, fingerprint, generation,
  reembed_required, vectors_purge_after, last_error, last_error_at, updated_at`;

export async function readSettingsRow(orgId: string, db: Queryable = defaultPool): Promise<EmbeddingSettingsRow | null> {
  const { rows } = await db.query<EmbeddingSettingsRow>(`SELECT ${COLUMNS} FROM embedding_settings WHERE org_id = $1`, [
    orgId,
  ]);
  return rows[0] ?? null;
}

const LOCAL_MODEL_LIST = Object.entries(LOCAL_MODELS).map(([model, m]) => ({ model, dim: m.dim, label: m.label }));

export async function readEmbeddingSettings(orgId: string, db: Queryable = defaultPool): Promise<EmbeddingSettingsView> {
  const r = await readSettingsRow(orgId, db);
  return {
    enabled: r?.enabled ?? false,
    adapter: r?.adapter ?? "none",
    model: r?.model ?? null,
    baseUrl: r?.base_url ?? null,
    hasApiKey: Boolean(r?.api_key_enc),
    apiKeyUnreadable: r?.api_key_enc ? decryptKey(r.api_key_enc, orgId) === null : false,
    dim: r?.dim ?? null,
    fingerprint: r?.fingerprint ?? null,
    isExternal: r?.adapter === "openai",
    vectorsPurgeAfter: r?.vectors_purge_after ? r.vectors_purge_after.toISOString() : null,
    pgvectorAvailable: await pgvectorAvailable(db),
    reembedRequired: r?.reembed_required ?? false,
    lastError: r?.last_error ?? null,
    updatedAt: r ? r.updated_at.toISOString() : null,
    localModels: LOCAL_MODEL_LIST,
    localModelSupported: localRuntimeProblem() === null,
    purgeGraceHours: config.embeddingsPurgeGraceHours,
  };
}

// ── writing ─────────────────────────────────────────────────────────────────

/** What a PUT may say. Absent = keep; `apiKey: null` removes the key. */
export interface EmbeddingSettingsPatch {
  enabled?: boolean;
  adapter?: EmbeddingAdapterChoice;
  model?: string | null;
  baseUrl?: string | null;
  apiKey?: string | null;
  dim?: number | null;
}

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const ADAPTERS: readonly EmbeddingAdapterChoice[] = ["none", "local", "openai"];

/** Validate the request body's shape. Throws an EmbeddingSettingsError with a code. */
export function parsePatch(body: unknown): EmbeddingSettingsPatch {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new EmbeddingSettingsError("invalid_body");
  const b = body as Record<string, unknown>;
  const known = new Set(["enabled", "adapter", "model", "baseUrl", "apiKey", "dim"]);
  for (const k of Object.keys(b)) if (!known.has(k)) throw new EmbeddingSettingsError("unknown_field");
  const out: EmbeddingSettingsPatch = {};
  if (b.enabled !== undefined) {
    if (typeof b.enabled !== "boolean") throw new EmbeddingSettingsError("invalid_enabled");
    out.enabled = b.enabled;
  }
  if (b.adapter !== undefined) {
    if (!ADAPTERS.includes(b.adapter as EmbeddingAdapterChoice)) throw new EmbeddingSettingsError("invalid_adapter");
    out.adapter = b.adapter as EmbeddingAdapterChoice;
  }
  if (b.model !== undefined) {
    if (b.model !== null && (typeof b.model !== "string" || !MODEL_RE.test(b.model.trim()))) {
      throw new EmbeddingSettingsError("invalid_model");
    }
    out.model = b.model === null ? null : (b.model as string).trim();
  }
  if (b.baseUrl !== undefined) {
    if (b.baseUrl !== null && (typeof b.baseUrl !== "string" || b.baseUrl.trim().length === 0 || b.baseUrl.length > 500)) {
      throw new EmbeddingSettingsError("invalid_base_url");
    }
    out.baseUrl = b.baseUrl === null ? null : (b.baseUrl as string).trim().replace(/\/+$/, "");
  }
  if (b.apiKey !== undefined) {
    if (b.apiKey !== null) {
      if (typeof b.apiKey !== "string") throw new EmbeddingSettingsError("invalid_api_key");
      const k = b.apiKey.trim();
      // A key is one printable line.
      if (k.length < 8 || k.length > 500 || /[^\x21-\x7e]/.test(k)) throw new EmbeddingSettingsError("invalid_api_key");
      out.apiKey = k;
    } else out.apiKey = null;
  }
  if (b.dim !== undefined) {
    if (b.dim !== null && (typeof b.dim !== "number" || !Number.isInteger(b.dim) || b.dim < 1 || b.dim > 4000)) {
      throw new EmbeddingSettingsError("invalid_dim");
    }
    out.dim = b.dim as number | null;
  }
  return out;
}

/** The chunks of this workspace's vaults (alias `c`). */
const ORG_CHUNKS = `c.vault_id IN (SELECT id FROM vaults WHERE organization_id = $1)`;

/** Queue every chunk of the workspace whose vector is not of `fingerprint` (or is missing). */
export async function clearForeignVectors(orgId: string, fingerprint: string | null, db: Queryable): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE note_chunks c
        SET embedding = NULL, embedder_id = NULL, embedding_state = 'pending', embedding_attempts = 0,
            embedding_next_retry_at = NULL, embedding_error = NULL, embedding_policy_key = NULL
      WHERE ${ORG_CHUNKS}
        AND (c.embedding IS NOT NULL OR c.embedder_id IS NOT NULL)
        AND c.embedder_id IS DISTINCT FROM $2`,
    [orgId, fingerprint],
  );
  return rowCount ?? 0;
}

/** Give every failed or egress-blocked chunk a fresh start (a settings change may have fixed it). */
async function requeueStuck(orgId: string, db: Queryable): Promise<void> {
  await db.query(
    `UPDATE note_chunks c
        SET embedding_state = 'pending', embedding_attempts = 0, embedding_next_retry_at = NULL,
            embedding_error = NULL, embedding_policy_key = NULL
      WHERE ${ORG_CHUNKS} AND c.embedding_state IN ('failed', 'egress_blocked')`,
    [orgId],
  );
}

/** Delete every vector of the workspace (after the grace period, or on purpose). */
export async function purgeVectors(orgId: string, db: Queryable = defaultPool): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE note_chunks c
        SET embedding = NULL, embedder_id = NULL, embedding_state = 'pending', embedding_attempts = 0,
            embedding_next_retry_at = NULL, embedding_error = NULL, embedding_policy_key = NULL
      WHERE ${ORG_CHUNKS} AND (c.embedding IS NOT NULL OR c.embedding_state <> 'pending')`,
    [orgId],
  );
  return rowCount ?? 0;
}

export interface SettingsChange {
  view: EmbeddingSettingsView;
  /** What changed, for the admin audit line. */
  changed: { switch: "on" | "off" | null; embedder: boolean; key: "set" | "removed" | null };
  cleared: number;
}

export interface UpdateOptions {
  db?: Pool;
  production?: boolean;
  allowInsecureHttp?: boolean;
  /** Hours the vectors survive a switch-off (tests pass 0). */
  purgeGraceHours?: number;
  /** Why the built-in model cannot run here (tests stand in another platform). */
  localRuntimeProblem?: () => string | null;
  /** `EMBEDDINGS_ALLOW_PRIVATE_NETWORKS` (tests pass it). */
  allowPrivateNetworks?: boolean;
}

/** The scheme, host and port a key is sent to; null for none or an unparseable URL. */
function originOf(raw: string | null): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Apply a PUT: merge the patch over the stored settings, validate the whole,
 * write it, and do what the change implies (clear vectors of another model,
 * start or cancel the purge grace period, re-queue stuck chunks). One
 * transaction, holding the settings row.
 */
export async function updateEmbeddingSettings(
  orgId: string,
  patch: EmbeddingSettingsPatch,
  by: string,
  opts: UpdateOptions = {},
): Promise<SettingsChange> {
  const db = opts.db ?? defaultPool;
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // The lock order every embedding transaction keeps (see embedding-worker.ts):
    // the settings row, then the chunks, then the job row.
    await client.query(`INSERT INTO embedding_settings (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING`, [orgId]);
    const { rows } = await client.query<EmbeddingSettingsRow>(
      `SELECT ${COLUMNS} FROM embedding_settings WHERE org_id = $1 FOR UPDATE`,
      [orgId],
    );
    const cur = rows[0];
    const adapter = patch.adapter ?? cur.adapter;
    const adapterChanged = adapter !== cur.adapter;
    let model = patch.model !== undefined ? patch.model : adapterChanged ? null : cur.model;
    let baseUrl = patch.baseUrl !== undefined ? patch.baseUrl : adapterChanged ? null : cur.base_url;
    let keyEnc = cur.api_key_enc;
    let key: "set" | "removed" | null = null;
    if (patch.apiKey !== undefined) {
      keyEnc = patch.apiKey === null ? null : encryptKey(patch.apiKey, orgId);
      key = patch.apiKey === null ? (cur.api_key_enc ? "removed" : null) : "set";
    } else if (cur.api_key_enc && (adapter !== cur.adapter || originOf(baseUrl) !== originOf(cur.base_url))) {
      // A key was given to ONE endpoint: it never follows the settings to
      // another origin (or adapter), where it would be sent as a bearer token.
      keyEnc = null;
      key = "removed";
    }
    let dim: number | null;
    if (adapter === "none") {
      model = null;
      baseUrl = null;
      dim = null;
    } else if (adapter === "local") {
      model = model ?? DEFAULT_LOCAL_MODEL;
      const known = LOCAL_MODELS[model];
      if (!known) throw new EmbeddingSettingsError("unknown_local_model");
      if (baseUrl) throw new EmbeddingSettingsError("base_url_not_used");
      const unsupported = (opts.localRuntimeProblem ?? localRuntimeProblem)();
      if (unsupported && (adapterChanged || model !== cur.model)) throw new EmbeddingSettingsError(unsupported);
      if (patch.dim !== undefined && patch.dim !== null && patch.dim !== known.dim) throw new EmbeddingSettingsError("invalid_dim");
      dim = known.dim;
    } else {
      if (!model) throw new EmbeddingSettingsError("model_required");
      if (!baseUrl) throw new EmbeddingSettingsError("base_url_required");
      const problem = endpointProblem(baseUrl, {
        production: opts.production ?? process.env.NODE_ENV === "production",
        allowInsecureHttp: opts.allowInsecureHttp ?? config.allowInsecureHttp,
        allowPrivateNetworks: opts.allowPrivateNetworks ?? config.embeddingsAllowPrivateNetworks,
      });
      if (problem) throw new EmbeddingSettingsError(problem);
      // The size is the admin's when given; else kept while the model and endpoint are, else learned by the worker.
      dim =
        patch.dim !== undefined ? patch.dim : model === cur.model && baseUrl === cur.base_url && !adapterChanged ? cur.dim : null;
    }
    const enabled = patch.enabled ?? cur.enabled;
    if (enabled && adapter === "none") throw new EmbeddingSettingsError("adapter_required");
    const fingerprint = adapter !== "none" && model && dim ? fingerprintOf(adapter, model, dim, baseUrl) : null;
    const embedderChanged =
      adapter !== cur.adapter || model !== cur.model || dim !== cur.dim || baseUrl !== cur.base_url;
    const turnedOn = enabled && !cur.enabled;
    const turnedOff = !enabled && cur.enabled;
    const anyChange = embedderChanged || turnedOn || turnedOff || key !== null;

    let purgeAfter = cur.vectors_purge_after;
    if (enabled) purgeAfter = null;
    else if (turnedOff) {
      const hours = opts.purgeGraceHours ?? config.embeddingsPurgeGraceHours;
      const { rows: t } = await client.query<{ at: Date }>(`SELECT now() + make_interval(hours => $1) AS at`, [hours]);
      purgeAfter = t[0].at;
    }
    let cleared = 0;
    let reembed = cur.reembed_required;
    if (turnedOn && cur.vectors_purge_after) {
      // The grace period already ran out (the worker that purges was not
      // running): those vectors were due for deletion, so they go now and
      // everything is embedded again, rather than coming back to life.
      const { rows: due } = await client.query<{ expired: boolean }>(`SELECT $1::timestamptz <= now() AS expired`, [
        cur.vectors_purge_after,
      ]);
      if (due[0]?.expired) {
        cleared += await purgeVectors(orgId, client);
        reembed = true;
      }
    }
    if (enabled && (turnedOn || fingerprint !== cur.fingerprint || embedderChanged)) {
      // A different model (or a size not known yet): nothing stored under another id may stay.
      // With no size known yet, no stored vector can be of the new embedder: "" clears them all.
      cleared += await clearForeignVectors(orgId, fingerprint ?? "", client);
      reembed = true;
    }
    if (anyChange) await requeueStuck(orgId, client);
    await client.query(
      `UPDATE embedding_settings
          SET enabled = $2, adapter = $3, model = $4, base_url = $5, api_key_enc = $6, dim = $7, fingerprint = $8,
              generation = generation + CASE WHEN $9 THEN 1 ELSE 0 END,
              reembed_required = $10, vectors_purge_after = $11,
              last_error = CASE WHEN $9 THEN NULL ELSE last_error END,
              last_error_at = CASE WHEN $9 THEN NULL ELSE last_error_at END,
              updated_by = $12, updated_at = now()
        WHERE org_id = $1`,
      [orgId, enabled, adapter, model, baseUrl, keyEnc, dim, fingerprint, anyChange, reembed, purgeAfter, by],
    );
    if (anyChange) {
      await client.query(
        `INSERT INTO embedding_jobs (org_id) VALUES ($1)
         ON CONFLICT (org_id) DO UPDATE SET next_run_at = now(), backoff_count = 0, last_error = NULL, updated_at = now()`,
        [orgId],
      );
    }
    // Read before COMMIT, on this transaction's own connection: after it, a
    // concurrent change may already have committed, and this answer (and its
    // audit row) would describe that change instead. A second connection from
    // the pool while this one is held would also stall a pool of one.
    const view = await readEmbeddingSettings(orgId, client);
    await client.query("COMMIT");
    return {
      view,
      changed: { switch: turnedOn ? "on" : turnedOff ? "off" : null, embedder: embedderChanged, key },
      cleared,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ── the embedder a workspace's settings name ────────────────────────────────

export interface EmbedderSpec {
  adapter: "local" | "openai";
  model: string;
  baseUrl: string | null;
  apiKey: string | null;
  dim: number | null;
}

/** Builds the embedder for a spec whose `dim` is known. */
export type EmbedderFactory = (spec: EmbedderSpec & { dim: number }) => AsyncEmbedder;

export const defaultEmbedderFactory: EmbedderFactory = (spec) => {
  if (spec.adapter === "local") {
    return createLocalEmbedder({ model: spec.model, cacheDir: config.embedCacheDir ?? null, allowDownload: !config.embedOffline });
  }
  return createOpenAiEmbedder({
    baseUrl: spec.baseUrl ?? "",
    model: spec.model,
    apiKey: spec.apiKey,
    dim: spec.dim,
    allowInsecureHttp: config.allowInsecureHttp,
    allowPrivateNetworks: config.embeddingsAllowPrivateNetworks,
  });
};

/** Learns the size of an endpoint whose `dim` was left unset. */
export type DimensionProbe = (spec: EmbedderSpec) => Promise<number>;

export const defaultDimensionProbe: DimensionProbe = (spec) =>
  probeDimension({
    baseUrl: spec.baseUrl ?? "",
    model: spec.model,
    apiKey: spec.apiKey,
    allowInsecureHttp: config.allowInsecureHttp,
    allowPrivateNetworks: config.embeddingsAllowPrivateNetworks,
  });

/** The decrypted spec of a workspace whose meaning search is on, or null. Throws `api_key_unreadable`. */
export function specOf(row: EmbeddingSettingsRow): EmbedderSpec | null {
  if (!row.enabled || row.adapter === "none" || !row.model) return null;
  let apiKey: string | null = null;
  if (row.api_key_enc) {
    apiKey = decryptKey(row.api_key_enc, row.org_id);
    if (apiKey === null) throw new EmbeddingSettingsError("api_key_unreadable");
  }
  return { adapter: row.adapter, model: row.model, baseUrl: row.base_url, apiKey, dim: row.dim };
}
