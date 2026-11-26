import { randomUUID } from "node:crypto";
import type pg from "pg";
import { pool } from "../db/pool.js";
import { config } from "../config.js";
import { effectivePermission, type Permission } from "../permissions/resolver.js";
import type { FactoryAccessRow } from "./access.js";
import type { SourceSelector } from "./sources.js";

/**
 * Factory model (migration 034): factories, immutable recipe versions, pins,
 * the request queue and the per-request trace. The worker (worker.ts) and the
 * review/publication path (review.ts) build on these.
 */

type Queryable = Pick<pg.Pool, "query">;

/** A refusal with an HTTP status and a stable `code` (the MCP layer maps it to a tool error). */
export class FactoryError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 422,
    readonly code: string,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export type RequestStatus =
  | "queued"
  | "running"
  | "draft_ready"
  | "approved"
  | "rejected"
  | "failed"
  | "cancelled";
export type SubmitVia = "ui" | "mcp" | "api" | "trigger";

export interface FactoryRow extends FactoryAccessRow {
  name: string;
  status: "active" | "paused";
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface RecipeRow {
  id: string;
  factory_id: string;
  version: number;
  instructions: string;
  source_selector: SourceSelector;
  output_template: string;
  generator: string;
  published_by: string | null;
  published_at: Date;
}

export interface RequestRow {
  id: string;
  factory_id: string;
  submitted_by: string | null;
  submitted_via: SubmitVia;
  inputs: Record<string, string>;
  idempotency_key: string | null;
  /** The trigger that submitted it (submitted_via = 'trigger'), else null. */
  trigger_id: string | null;
  /** The note a note trigger fired for (a read GATE, see requestView), else null. */
  trigger_doc_id: string | null;
  status: RequestStatus;
  recipe_version: number | null;
  attempt_count: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
}

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

// ── factories ───────────────────────────────────────────────────────────────

export async function getFactory(id: string, db: Queryable = pool): Promise<FactoryRow | null> {
  const { rows } = await db.query<FactoryRow>("SELECT * FROM factories WHERE id = $1", [id]);
  return rows[0] ?? null;
}

export async function requireFactory(id: string, db: Queryable = pool): Promise<FactoryRow> {
  const f = await getFactory(id, db);
  if (!f) throw new FactoryError(404, "not_found", "Unknown factory");
  return f;
}

export async function listFactoriesInOrg(
  organizationId: string,
  vaultId?: string,
): Promise<FactoryRow[]> {
  const { rows } = await pool.query<FactoryRow>(
    `SELECT * FROM factories
      WHERE organization_id = $1 AND ($2::text IS NULL OR vault_id = $2)
      ORDER BY created_at ASC, id ASC`,
    [organizationId, vaultId ?? null],
  );
  return rows;
}

export async function createFactory(input: {
  vaultId: string;
  name: string;
  outputFolderId: string;
  ownerUserId: string;
  createdBy: string;
}): Promise<FactoryRow> {
  const name = input.name.trim();
  if (!name || name.length > 120 || /[/\\\0]/.test(name)) {
    throw new FactoryError(400, "invalid_name", "name must be 1-120 characters with no slashes");
  }
  const { rows: v } = await pool.query<{ organization_id: string }>(
    "SELECT organization_id FROM vaults WHERE id = $1",
    [input.vaultId],
  );
  if (!v[0]) throw new FactoryError(404, "not_found", "Unknown workspace");
  const { rows: f } = await pool.query<{ id: string }>(
    "SELECT id FROM folders WHERE id = $1 AND vault_id = $2",
    [input.outputFolderId, input.vaultId],
  );
  if (!f[0]) {
    throw new FactoryError(400, "invalid_output_folder", "outputFolderId must be a folder in this workspace");
  }
  const id = randomUUID();
  try {
    const { rows } = await pool.query<FactoryRow>(
      `INSERT INTO factories (id, organization_id, vault_id, name, owner_user_id, output_folder_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [id, v[0].organization_id, input.vaultId, name, input.ownerUserId, input.outputFolderId, input.createdBy],
    );
    return rows[0];
  } catch (err) {
    if ((err as { code?: string }).code === "23505") {
      throw new FactoryError(409, "name_taken", "A factory with this name already exists in this workspace");
    }
    throw err;
  }
}

/**
 * Set (or clear, with null) the agent participant a factory runs AS
 * (migration 041). Must be a LIVE agent of the factory's org. The route allows
 * this to the factory OWNER only, like recipes and pins: it decides what the
 * factory reads.
 */
export async function setFactoryRunAs(f: FactoryRow, participantId: string | null): Promise<FactoryRow> {
  if (participantId !== null) {
    const { rows: a } = await pool.query(
      `SELECT 1 FROM participants
        WHERE id = $1 AND organization_id = $2 AND kind = 'agent' AND deactivated_at IS NULL`,
      [participantId, f.organization_id],
    );
    if (!a[0]) throw new FactoryError(400, "invalid_run_as", "runAsParticipantId must be a live agent of this workspace");
  }
  const { rows } = await pool.query<FactoryRow>(
    "UPDATE factories SET run_as_participant_id = $2, updated_at = now() WHERE id = $1 RETURNING *",
    [f.id, participantId],
  );
  if (!rows[0]) throw new FactoryError(404, "not_found", "Unknown factory");
  return rows[0];
}

export async function setFactoryStatus(id: string, status: "active" | "paused"): Promise<FactoryRow> {
  const { rows } = await pool.query<FactoryRow>(
    "UPDATE factories SET status = $2, updated_at = now() WHERE id = $1 RETURNING *",
    [id, status],
  );
  if (!rows[0]) throw new FactoryError(404, "not_found", "Unknown factory");
  return rows[0];
}

// ── recipes + pins ──────────────────────────────────────────────────────────

export async function getRecipe(
  factoryId: string,
  version: number,
  db: Queryable = pool,
): Promise<RecipeRow | null> {
  const { rows } = await db.query<RecipeRow>(
    "SELECT * FROM factory_recipes WHERE factory_id = $1 AND version = $2",
    [factoryId, version],
  );
  return rows[0] ?? null;
}

export async function listRecipes(factoryId: string): Promise<RecipeRow[]> {
  const { rows } = await pool.query<RecipeRow>(
    "SELECT * FROM factory_recipes WHERE factory_id = $1 ORDER BY version ASC",
    [factoryId],
  );
  return rows;
}

/** The pinned version: the newest pin row. Null before anything is pinned. */
export async function pinnedVersion(factoryId: string, db: Queryable = pool): Promise<number | null> {
  const { rows } = await db.query<{ recipe_version: number }>(
    "SELECT recipe_version FROM factory_recipe_pins WHERE factory_id = $1 ORDER BY id DESC LIMIT 1",
    [factoryId],
  );
  return rows[0]?.recipe_version ?? null;
}

export async function listPins(factoryId: string) {
  const { rows } = await pool.query<{
    id: string;
    recipe_version: number;
    kind: string;
    pinned_by: string | null;
    pinned_at: Date;
  }>(
    "SELECT id, recipe_version, kind, pinned_by, pinned_at FROM factory_recipe_pins WHERE factory_id = $1 ORDER BY id ASC",
    [factoryId],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    version: r.recipe_version,
    kind: r.kind,
    pinnedBy: r.pinned_by,
    pinnedAt: iso(r.pinned_at),
  }));
}

/**
 * Publish the next version. The version number is taken under a row lock on the
 * factory, so two concurrent publishes get 2 and 3, never two 2s. The first
 * version is pinned automatically (a factory with nothing pinned cannot run);
 * later ones only when `pin` is true — publish, run the eval cases, then pin.
 */
export async function publishRecipe(input: {
  factoryId: string;
  instructions: string;
  sourceSelector: SourceSelector;
  outputTemplate: string;
  generator?: string;
  pin?: boolean;
  userId: string;
}): Promise<{ version: number; pinned: boolean }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: f } = await client.query("SELECT id FROM factories WHERE id = $1 FOR UPDATE", [
      input.factoryId,
    ]);
    if (!f[0]) throw new FactoryError(404, "not_found", "Unknown factory");
    const { rows: m } = await client.query<{ v: number | null }>(
      "SELECT max(version) AS v FROM factory_recipes WHERE factory_id = $1",
      [input.factoryId],
    );
    const version = (m[0]?.v ?? 0) + 1;
    await client.query(
      `INSERT INTO factory_recipes
         (factory_id, version, instructions, source_selector, output_template, generator, published_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        input.factoryId,
        version,
        input.instructions,
        JSON.stringify(input.sourceSelector),
        input.outputTemplate,
        input.generator ?? "builtin:assemble",
        input.userId,
      ],
    );
    const pin = version === 1 || input.pin === true;
    if (pin) {
      await client.query(
        `INSERT INTO factory_recipe_pins (factory_id, recipe_version, kind, pinned_by)
         VALUES ($1, $2, 'pin', $3)`,
        [input.factoryId, version, input.userId],
      );
    }
    await client.query("COMMIT");
    return { version, pinned: pin };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Pin a version. Never an edit: a NEW pin row, so the pin history is the audit
 * of what ran when. Naming an older version than the current pin is recorded
 * as a `rollback`. Requests already bound to a version keep it (see the worker).
 */
export async function pinRecipe(input: {
  factoryId: string;
  version: number;
  userId: string;
}): Promise<{ version: number; kind: "pin" | "rollback"; previous: number | null }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: f } = await client.query("SELECT id FROM factories WHERE id = $1 FOR UPDATE", [
      input.factoryId,
    ]);
    if (!f[0]) throw new FactoryError(404, "not_found", "Unknown factory");
    if (!(await getRecipe(input.factoryId, input.version, client))) {
      throw new FactoryError(404, "unknown_version", `No recipe version ${input.version}`);
    }
    const previous = await pinnedVersion(input.factoryId, client);
    const kind = previous !== null && input.version < previous ? "rollback" : "pin";
    if (previous !== input.version) {
      await client.query(
        `INSERT INTO factory_recipe_pins (factory_id, recipe_version, kind, pinned_by)
         VALUES ($1, $2, $3, $4)`,
        [input.factoryId, input.version, kind, input.userId],
      );
    }
    await client.query("COMMIT");
    return { version: input.version, kind, previous };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ── inputs ──────────────────────────────────────────────────────────────────

const INPUT_KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

/** Request inputs: a flat object of at most 32 short scalar values, stored as strings. */
export function normalizeInputs(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new FactoryError(400, "invalid_inputs", "inputs must be an object");
  }
  const out: Record<string, string> = {};
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 32) throw new FactoryError(400, "invalid_inputs", "inputs has more than 32 keys");
  for (const [k, v] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!INPUT_KEY.test(k)) throw new FactoryError(400, "invalid_inputs", `inputs key "${k}" is not a simple name`);
    if (!["string", "number", "boolean"].includes(typeof v)) {
      throw new FactoryError(400, "invalid_inputs", `inputs.${k} must be text, a number or a boolean`);
    }
    const s = String(v);
    if (s.length > 4_096 || s.includes("\0")) {
      throw new FactoryError(400, "invalid_inputs", `inputs.${k} is too long`);
    }
    out[k] = s;
  }
  return out;
}

// ── requests ────────────────────────────────────────────────────────────────

/** Key-order-free equality (JSONB hands keys back in its own order). */
function sameInputs(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

/**
 * Enqueue a request. With an `idempotencyKey`, a retried submit returns the
 * request the first one created (`created: false`) and enqueues nothing; the
 * unique index on (factory_id, submitted_by, idempotency_key) makes that hold
 * under a race too. The key is per SUBMITTER: another member using the same key
 * gets a request of their own, never a view of someone else's. Reusing a key with DIFFERENT inputs is refused (409), never silently
 * answered with a request for something else.
 *
 * A paused factory still accepts requests: they wait in the queue.
 */
export async function submitRequest(input: {
  factory: FactoryRow;
  userId: string;
  via: SubmitVia;
  inputs: unknown;
  idempotencyKey?: string | null;
  /** Set only by src/factory/triggers.ts (with via = 'trigger'). */
  triggerId?: string | null;
  /** The note a note trigger fired for (with via = 'trigger'). */
  triggerDocId?: string | null;
}): Promise<{ request: RequestRow; created: boolean }> {
  const inputs = normalizeInputs(input.inputs);
  const key = input.idempotencyKey ?? null;
  if (key !== null && (typeof key !== "string" || key.length === 0 || key.length > 200)) {
    throw new FactoryError(400, "invalid_idempotency_key", "idempotencyKey must be 1-200 characters");
  }
  if ((await pinnedVersion(input.factory.id)) === null) {
    throw new FactoryError(409, "no_recipe_pinned", "This factory has no recipe version pinned yet");
  }
  const { rows } = await pool.query<RequestRow>(
    `INSERT INTO factory_requests
       (id, factory_id, submitted_by, submitted_via, inputs, idempotency_key, max_attempts, trigger_id,
        trigger_doc_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (factory_id, submitted_by, idempotency_key) DO NOTHING
     RETURNING *`,
    [
      randomUUID(),
      input.factory.id,
      input.userId,
      input.via,
      JSON.stringify(inputs),
      key,
      config.factoryMaxAttempts,
      input.triggerId ?? null,
      input.triggerDocId ?? null,
    ],
  );
  if (rows[0]) return { request: rows[0], created: true };
  const { rows: existing } = await pool.query<RequestRow>(
    "SELECT * FROM factory_requests WHERE factory_id = $1 AND submitted_by = $2 AND idempotency_key = $3",
    [input.factory.id, input.userId, key],
  );
  const prior = existing[0];
  if (!prior) throw new Error("idempotent submit: conflicting row vanished");
  if (!sameInputs(prior.inputs, inputs)) {
    throw new FactoryError(
      409,
      "idempotency_conflict",
      "This idempotencyKey was already used for a request with different inputs",
      { requestId: prior.id },
    );
  }
  return { request: prior, created: false };
}

export async function getRequest(id: string, db: Queryable = pool): Promise<RequestRow | null> {
  const { rows } = await db.query<RequestRow>("SELECT * FROM factory_requests WHERE id = $1", [id]);
  return rows[0] ?? null;
}

export async function requireRequestOf(factoryId: string, requestId: string): Promise<RequestRow> {
  const r = await getRequest(requestId);
  if (!r || r.factory_id !== factoryId) throw new FactoryError(404, "not_found", "Unknown request");
  return r;
}

/** Cancel a request that has not been decided. A running attempt is fenced out by the status change. */
export async function cancelRequest(requestId: string): Promise<RequestRow> {
  const { rows } = await pool.query<RequestRow>(
    `UPDATE factory_requests
        SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL,
            completed_at = now(), updated_at = now()
      WHERE id = $1 AND status IN ('queued', 'running', 'draft_ready', 'failed')
      RETURNING *`,
    [requestId],
  );
  if (!rows[0]) throw new FactoryError(409, "not_cancellable", "Only an undecided request can be cancelled");
  await pool.query(
    `UPDATE factory_attempts SET status = 'cancelled', finished_at = now()
      WHERE request_id = $1 AND status = 'running'`,
    [requestId],
  );
  return rows[0];
}

/**
 * Safe retry of a FAILED request: back to the queue with a fresh attempt
 * budget. Safe because nothing a retry does can double up — the draft, the
 * review and the receipt are each unique per request.
 */
export async function retryRequest(requestId: string): Promise<RequestRow> {
  const { rows } = await pool.query<RequestRow>(
    `UPDATE factory_requests
        SET status = 'queued', max_attempts = attempt_count + $2, last_error = NULL,
            completed_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
      WHERE id = $1 AND status = 'failed'
      RETURNING *`,
    [requestId, config.factoryMaxAttempts],
  );
  if (!rows[0]) throw new FactoryError(409, "not_retryable", "Only a failed request can be retried");
  return rows[0];
}

// ── views ───────────────────────────────────────────────────────────────────

export function factoryView(f: FactoryRow, pinned: number | null) {
  return {
    id: f.id,
    organizationId: f.organization_id,
    vaultId: f.vault_id,
    name: f.name,
    ownerUserId: f.owner_user_id,
    status: f.status,
    outputFolderId: f.output_folder_id,
    runAsParticipantId: f.run_as_participant_id ?? null,
    pinnedVersion: pinned,
    createdAt: iso(f.created_at),
  };
}

export function recipeView(r: RecipeRow) {
  return {
    version: r.version,
    instructions: r.instructions,
    sourceSelector: r.source_selector,
    outputTemplate: r.output_template,
    generator: r.generator,
    publishedBy: r.published_by,
    publishedAt: iso(r.published_at),
  };
}

/** The inputs a note trigger fills in from the note (reserved: fixed inputs may not use them). */
export const EVENT_INPUT_KEYS = ["docId", "title", "reasons"] as const;

/**
 * A request as a viewer sees it. A request a NOTE trigger made carries the
 * note's id, title and freshness reasons in its inputs (and the id in its
 * idempotency key); those are shown only when the caller has checked that
 * the viewer can read that note (`triggerDocVisible`). Otherwise — the
 * default, so a forgotten check fails closed — the event-derived inputs and
 * the key are withheld and `inputsRedacted` is true.
 */
export function requestView(r: RequestRow, opts: { triggerDocVisible?: boolean } = {}) {
  const redact = r.trigger_doc_id != null && opts.triggerDocVisible !== true;
  let inputs = r.inputs;
  if (redact) {
    inputs = { ...r.inputs };
    for (const k of EVENT_INPUT_KEYS) delete inputs[k];
  }
  return {
    id: r.id,
    factoryId: r.factory_id,
    status: r.status,
    submittedBy: r.submitted_by,
    submittedVia: r.submitted_via,
    inputs,
    inputsRedacted: redact,
    idempotencyKey: redact ? null : r.idempotency_key,
    triggerId: r.trigger_id ?? null,
    recipeVersion: r.recipe_version,
    attemptCount: r.attempt_count,
    maxAttempts: r.max_attempts,
    lastError: r.last_error,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    completedAt: iso(r.completed_at),
  };
}

interface AttemptRow {
  id: string;
  request_id: string;
  attempt_number: number;
  worker_id: string;
  recipe_version: number;
  status: string;
  step: string;
  lease_expires_at: Date;
  skipped_sources: number;
  source_count: number | null;
  error: string | null;
  started_at: Date;
  finished_at: Date | null;
}

function attemptView(a: AttemptRow) {
  return {
    attemptNumber: a.attempt_number,
    workerId: a.worker_id,
    recipeVersion: a.recipe_version,
    status: a.status,
    step: a.step,
    leaseExpiresAt: iso(a.lease_expires_at),
    skippedSources: a.skipped_sources,
    error: a.error,
    startedAt: iso(a.started_at),
    finishedAt: iso(a.finished_at),
  };
}

/** Can the viewer read the note a note trigger fired for? (true when there is none) */
export async function triggerDocVisible(
  r: Pick<RequestRow, "trigger_doc_id">,
  docPermission: (docId: string) => Promise<Permission>,
): Promise<boolean> {
  return r.trigger_doc_id == null || (await docPermission(r.trigger_doc_id)) !== "none";
}

export async function listRequests(
  factoryId: string,
  limit: number,
  docPermission: (docId: string) => Promise<Permission>,
) {
  const { rows } = await pool.query<RequestRow>(
    "SELECT * FROM factory_requests WHERE factory_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2",
    [factoryId, Math.min(Math.max(limit, 1), 200)],
  );
  if (rows.length === 0) return [];
  const { rows: attempts } = await pool.query<AttemptRow>(
    "SELECT * FROM factory_attempts WHERE request_id = ANY($1::text[]) ORDER BY attempt_number ASC",
    [rows.map((r) => r.id)],
  );
  const out = [];
  for (const r of rows) {
    out.push({
      ...requestView(r, { triggerDocVisible: await triggerDocVisible(r, docPermission) }),
      attempts: attempts.filter((a) => a.request_id === r.id).map(attemptView),
    });
  }
  return out;
}

interface SourceRow {
  attempt_id: string;
  ordinal: number;
  doc_id: string;
  rel_path: string;
  title: string;
  revision: string;
  approval_status: string;
  approved_revision: string | null;
  used_text: string;
  read_at: Date;
}

/**
 * The full trace of one request: every attempt with the sources IT read (doc,
 * revision, approval status at read time), the draft, the review and the
 * receipt. `sources` at the top level are the ones behind the draft.
 *
 * `docPermission` is the VIEWER's access: a source they cannot read keeps its
 * id, revision and approval status (that is the trace) but not its title or
 * path, and is marked `restricted`.
 *
 * The DRAFT is gated the same way, as a whole: it was built from the owner's
 * reads, so its content is returned only to a viewer who can read EVERY source
 * behind it. Anyone else gets the draft's revision and metadata with
 * `content: null, restricted: true` (approving is refused for them as well,
 * see review.ts).
 */
export async function requestTrace(
  request: RequestRow,
  docPermission: (docId: string) => Promise<Permission>,
) {
  const { attempts, sourceRows, drafts, reviews, receipts } = await readTraceSnapshot(request.id);
  const permCache = new Map<string, Permission>();
  const visible = async (docId: string) => {
    if (!permCache.has(docId)) permCache.set(docId, await docPermission(docId));
    return permCache.get(docId) !== "none";
  };
  const sourceView = async (s: SourceRow) => {
    const base = {
      docId: s.doc_id,
      revision: s.revision,
      approvalStatus: s.approval_status,
      approvedRevision: s.approved_revision,
      usedText: s.used_text,
      readAt: iso(s.read_at),
    };
    return (await visible(s.doc_id))
      ? { ...base, title: s.title, relPath: s.rel_path, restricted: false }
      : { ...base, restricted: true };
  };
  const bySource = new Map<string, Awaited<ReturnType<typeof sourceView>>[]>();
  for (const s of sourceRows) {
    const list = bySource.get(s.attempt_id) ?? [];
    list.push(await sourceView(s));
    bySource.set(s.attempt_id, list);
  }

  const draft = drafts[0] ?? null;
  const draftAttempt = draft ? attempts.find((a) => a.id === draft.attempt_id) : undefined;
  const lastAttempt = attempts.at(-1);
  const traced = draftAttempt ?? lastAttempt;
  let draftReadable = true;
  if (draft) {
    // Fail closed: the draft's sources must be ALL there in this snapshot (the
    // attempt's recorded `source_count`), or there is nothing trustworthy to
    // check and the content is withheld.
    const ids = sourceIdsIfComplete(
      draftAttempt?.source_count ?? null,
      sourceRows.filter((s) => s.attempt_id === draft.attempt_id).map((s) => s.doc_id),
    );
    draftReadable = ids !== null;
    // A note trigger's note is behind the draft too (its title can be in it).
    for (const id of ids === null ? [] : withTriggerDoc(ids, request.trigger_doc_id)) {
      if (!(await visible(id))) {
        draftReadable = false;
        break;
      }
    }
  }

  return {
    request: requestView(request, {
      triggerDocVisible: request.trigger_doc_id == null || (await visible(request.trigger_doc_id)),
    }),
    attempts: attempts.map((a) => ({ ...attemptView(a), sources: bySource.get(a.id) ?? [] })),
    sources: traced ? bySource.get(traced.id) ?? [] : [],
    draft: draft
      ? {
          id: draft.id,
          attemptNumber: draftAttempt?.attempt_number ?? null,
          recipeVersion: draft.recipe_version,
          generator: draft.generator,
          revision: draft.revision,
          content: draftReadable ? draft.content : null,
          restricted: !draftReadable,
          createdAt: iso(draft.created_at),
        }
      : null,
    review: reviews[0]
      ? {
          decision: reviews[0].decision,
          draftRevision: reviews[0].draft_revision,
          reviewerId: reviews[0].reviewer_id,
          // A reviewer's reason can quote the sources, so it follows the draft's gate.
          reason: draftReadable ? reviews[0].reason : null,
          createdAt: iso(reviews[0].created_at),
        }
      : null,
    receipt: receipts[0]
      ? {
          id: Number(receipts[0].id),
          noteId: receipts[0].note_id,
          vaultId: receipts[0].vault_id,
          relPath: receipts[0].rel_path,
          revision: receipts[0].revision,
          recipeVersion: receipts[0].recipe_version,
          sources: receipts[0].sources,
          status: receipts[0].status,
          bodyWritten: receipts[0].body_written,
          publishedAt: iso(receipts[0].published_at),
        }
      : null,
  };
}

interface DraftRow {
  id: string;
  attempt_id: string;
  recipe_version: number;
  generator: string;
  content: string;
  revision: string;
  created_at: Date;
}

/**
 * Everything the trace shows, read in ONE snapshot (a REPEATABLE READ, read
 * only transaction). Read statement by statement, a draft committed between
 * the sources query and the drafts query could appear with none of its source
 * rows, and the every-source gate would then check nothing.
 */
async function readTraceSnapshot(requestId: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { rows: attempts } = await client.query<AttemptRow>(
      "SELECT * FROM factory_attempts WHERE request_id = $1 ORDER BY attempt_number ASC",
      [requestId],
    );
    const { rows: sourceRows } = await client.query<SourceRow>(
      "SELECT * FROM factory_sources WHERE request_id = $1 ORDER BY attempt_id ASC, ordinal ASC",
      [requestId],
    );
    const { rows: drafts } = await client.query<DraftRow>("SELECT * FROM factory_drafts WHERE request_id = $1", [
      requestId,
    ]);
    const { rows: reviews } = await client.query<{
      id: string;
      decision: string;
      draft_revision: string;
      reviewer_id: string | null;
      reason: string | null;
      created_at: Date;
    }>("SELECT * FROM factory_reviews WHERE request_id = $1", [requestId]);
    const { rows: receipts } = await client.query<{
      id: string;
      note_id: string;
      vault_id: string;
      rel_path: string;
      revision: string;
      recipe_version: number;
      sources: unknown;
      status: string;
      body_written: boolean | null;
      published_at: Date | null;
    }>("SELECT * FROM factory_receipts WHERE request_id = $1", [requestId]);
    await client.query("COMMIT");
    return { attempts, sourceRows, drafts, reviews, receipts };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * The source ids behind an attempt, or `null` when they cannot be trusted to
 * be complete: the attempt never recorded a count, or fewer (or more) rows are
 * visible than it recorded. `null` means "treat what was built from them as
 * restricted". Zero ids is only returned when the attempt RECORDED zero.
 */
/** `ids` plus the note a note trigger fired for: the every-source gates cover it too. */
export function withTriggerDoc(ids: string[], triggerDocId: string | null | undefined): string[] {
  return triggerDocId ? [...ids, triggerDocId] : ids;
}

export function sourceIdsIfComplete(sourceCount: number | null, ids: string[]): string[] | null {
  if (sourceCount === null || sourceCount !== ids.length) return null;
  return ids;
}

/**
 * The source rows behind `attemptId` in ONE statement (one snapshot), with the
 * fail-closed rule of {@link sourceIdsIfComplete}: `ids` is null when they are
 * not all visible. `rows` are what is visible either way (for a receipt).
 */
export async function attemptSources(
  attemptId: string,
  db: Queryable = pool,
): Promise<{
  ids: string[] | null;
  rows: Array<{ doc_id: string; revision: string; approval_status: string }>;
}> {
  const { rows } = await db.query<{
    source_count: number | null;
    trigger_doc_id: string | null;
    sources: Array<{ doc_id: string; revision: string; approval_status: string }>;
  }>(
    `SELECT a.source_count,
            (SELECT r.trigger_doc_id FROM factory_requests r WHERE r.id = a.request_id) AS trigger_doc_id,
            COALESCE(
              (SELECT json_agg(json_build_object('doc_id', s.doc_id, 'revision', s.revision,
                                                 'approval_status', s.approval_status)
                               ORDER BY s.ordinal)
                 FROM factory_sources s WHERE s.attempt_id = a.id),
              '[]'::json) AS sources
       FROM factory_attempts a WHERE a.id = $1`,
    [attemptId],
  );
  const r = rows[0];
  if (!r) return { ids: null, rows: [] };
  const ids = sourceIdsIfComplete(r.source_count, r.sources.map((s) => s.doc_id));
  // `ids` is what every-source gates check, so a note trigger's note joins it;
  // `rows` stays the attempt's own reads (the receipt's frozen trace).
  return { ids: ids === null ? null : withTriggerDoc(ids, r.trigger_doc_id), rows: r.sources };
}

/**
 * Can `userId` read every one of `docIds`? The gate for anything derived from
 * a factory's reads (a draft, an eval output) and for approving a draft.
 */
export async function canReadAllSources(
  userId: string,
  docIds: Iterable<string>,
  docPermission: (docId: string) => Promise<Permission> = (d) => effectivePermission(userId, d),
): Promise<boolean> {
  for (const id of new Set(docIds)) {
    if ((await docPermission(id)) === "none") return false;
  }
  return true;
}

/** Viewer access for the trace over HTTP (a session: the user's own permission). */
export const userDocPermission = (userId: string) => (docId: string) =>
  effectivePermission(userId, docId);
