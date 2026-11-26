import { randomUUID } from "node:crypto";
import type pg from "pg";
import { pool } from "../db/pool.js";
import { listReadableDocsInVault } from "../permissions/vault-docs.js";
import { canSubmit } from "./access.js";
import { CronError, isValidTimeZone, nextFireAfter, parseCron } from "./cron.js";
import {
  FactoryError,
  getFactory,
  EVENT_INPUT_KEYS,
  normalizeInputs,
  pinnedVersion,
  submitRequest,
  type FactoryRow,
} from "./store.js";

/**
 * Factory triggers (migration 036): automated submissions.
 *
 *   schedule      a 5-field cron in an IANA timezone (cron.ts) + fixed inputs.
 *   note_stale    a note in scope whose `note_freshness.state` is one of the
 *                 configured states (stale | overdue | unapproved).
 *   note_created  a note created in scope after the trigger's watermark.
 *
 * A trigger fires by submitting an ORDINARY request through `submitRequest`:
 * `submitted_via = 'trigger'`, `submitted_by` = the trigger's creator,
 * `trigger_id` set. Exactly-once rides on the unique
 * (factory_id, submitted_by, idempotency_key) index:
 *   schedule      `trigger:<id>:<scheduled instant ISO>`
 *   note events   `trigger:<id>:<docId>:<since | created_at>`
 * so a note fires once per stale episode (a review moves `since`, and the
 * next episode has a new key), and two instances racing the same window
 * create one request.
 *
 * Never escalates: before firing, the creator must still be able to SUBMIT
 * (`canSubmit`: a member who can read the output folder) — else `last_error`
 * and nothing fires; and a note event only fires for a note in the creator's
 * readable set (`listReadableDocsInVault`), so an unreadable note's id or
 * title never lands in a request's inputs. The creator is whoever last set
 * the trigger's CONFIG: a PATCH that changes it re-binds `created_by` to the
 * caller (after the same `canSubmit` check as a create), so nobody can point
 * someone else's trigger at notes only that person reads. A creator demoted
 * from admin keeps their triggers firing as long as `canSubmit` holds (by
 * design: firing is a submit, and members may submit).
 *
 * A note trigger's request records the note in `factory_requests.trigger_doc_id`.
 * Its event-derived inputs (docId, title, reasons) are shown only to viewers
 * who can read that note (`store.ts requestView`), the every-source gates on
 * its draft include it (`attemptSources`), and its published output is never
 * named after them (`review.ts fileStem`). A PAUSED factory fires nothing and
 * records nothing (a schedule's window stays due, a watermark stays put, so
 * they fire once on resume).
 *
 * Floods: at most `TRIGGER_MAX_PER_TICK` requests per trigger per tick, and
 * nothing while the factory already has `FACTORY_QUEUE_CAP` queued requests.
 * A schedule fires at most once per tick and, after downtime, ONCE for all
 * the windows it missed (then `next_fire_at` moves past now).
 */

type Queryable = Pick<pg.Pool, "query">;

export type TriggerKind = "schedule" | "note_stale" | "note_created";
export const TRIGGER_KINDS: readonly TriggerKind[] = ["schedule", "note_stale", "note_created"];
export type StaleState = "stale" | "overdue" | "unapproved";
const STALE_STATES: readonly StaleState[] = ["stale", "overdue", "unapproved"];

/** Requests one trigger may submit in one tick. */
export const TRIGGER_MAX_PER_TICK = 20;
/** A factory with this many queued requests takes no more from triggers. */
export const FACTORY_QUEUE_CAP = 100;
/** Triggers one factory may have (409 `trigger_limit`). */
export const MAX_TRIGGERS_PER_FACTORY = 20;
/** Notes a note_created trigger looks at per tick. */
export const NOTE_CREATED_SCAN = 50;
/**
 * A note_created trigger only sees notes at least this old, so a note whose
 * transaction commits a moment after a later one is not stepped over by the
 * watermark.
 */
export const NOTE_CREATED_SETTLE_MS = 10_000;

export interface ScheduleConfig {
  cron: string;
  timezone: string;
  inputs: Record<string, string>;
}
export interface NoteStaleConfig {
  folderId: string | null;
  states: StaleState[];
  inputs: Record<string, string>;
}
export interface NoteCreatedConfig {
  folderId: string | null;
  inputs: Record<string, string>;
}
export type TriggerConfig = ScheduleConfig | NoteStaleConfig | NoteCreatedConfig;

export interface TriggerRow {
  id: string;
  factory_id: string;
  kind: TriggerKind;
  enabled: boolean;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  config: TriggerConfig;
  last_fired_at: Date | null;
  next_fire_at: Date | null;
  watermark_at: Date | null;
  watermark_id: string | null;
  last_error: string | null;
}

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

function bad(message: string, code = "invalid_trigger"): never {
  throw new FactoryError(400, code, message);
}

// ── config ──────────────────────────────────────────────────────────────────

async function folderInVault(
  folderId: unknown,
  vaultId: string,
  userId: string | null,
  db: Queryable,
): Promise<string | null> {
  if (folderId === undefined || folderId === null) return null;
  if (typeof folderId !== "string" || folderId.length === 0 || folderId.length > 256) {
    bad("folderId must be a folder id");
  }
  const { rows } = await db.query("SELECT 1 FROM folders WHERE id = $1 AND vault_id = $2", [folderId, vaultId]);
  if (!rows[0]) bad("folderId must be a folder in this factory's workspace", "invalid_folder");
  // Someone ELSE's personal space ("My notes", migration 037), or a folder in
  // one, is never a trigger scope: even a trigger that cannot read the notes
  // would learn when they are created or go stale. The caller's own is fine.
  const { rows: personal } = await db.query(
    `WITH RECURSIVE up AS (
        SELECT id, parent_id FROM folders WHERE id = $1
        UNION ALL
        SELECT f.id, f.parent_id FROM folders f JOIN up u ON f.id = u.parent_id
     )
     SELECT 1 FROM up JOIN personal_spaces p ON p.folder_id = up.id
      WHERE p.user_id IS DISTINCT FROM $2::text LIMIT 1`,
    [folderId, userId],
  );
  if (personal[0]) bad("folderId is inside someone else's personal space", "personal_space_folder");
  return folderId;
}

/** Inputs a note event writes; fixed inputs may not use them. */
const MAPPED_KEYS: readonly string[] = EVENT_INPUT_KEYS;
/** Inputs a request may carry (store.ts normalizeInputs). */
const MAX_INPUT_KEYS = 32;

export async function parseTriggerConfig(
  kind: TriggerKind,
  raw: unknown,
  factory: FactoryRow,
  db: Queryable = pool,
  /** Who is setting the scope; their own personal space is allowed. */
  userId: string | null = null,
): Promise<TriggerConfig> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) bad("config must be an object");
  const c = raw as Record<string, unknown>;
  const inputs = normalizeInputs(c.inputs);
  if (kind === "schedule") {
    let schedule;
    try {
      schedule = parseCron(c.cron);
    } catch (err) {
      if (err instanceof CronError) bad(`cron: ${err.message}`, "invalid_cron");
      throw err;
    }
    const timezone = c.timezone === undefined ? "UTC" : c.timezone;
    if (!isValidTimeZone(timezone)) bad("timezone must be an IANA timezone such as Europe/Berlin", "invalid_timezone");
    if (!nextFireAfter(schedule, timezone, new Date())) bad("cron never fires", "invalid_cron");
    return { cron: schedule.source, timezone, inputs };
  }
  for (const k of MAPPED_KEYS) {
    if (k in inputs) bad(`inputs.${k} is filled in from the note and cannot be fixed`);
  }
  // Leave room for the keys the note event adds (3 for note_stale, 2 for note_created).
  const added = kind === "note_stale" ? 3 : 2;
  if (Object.keys(inputs).length > MAX_INPUT_KEYS - added) {
    bad(`inputs may have at most ${MAX_INPUT_KEYS - added} keys for a ${kind} trigger`, "invalid_inputs");
  }
  const folderId = await folderInVault(c.folderId, factory.vault_id, userId, db);
  if (kind === "note_created") return { folderId, inputs };
  const states = c.states === undefined ? ["stale"] : c.states;
  if (
    !Array.isArray(states) ||
    states.length === 0 ||
    !states.every((s) => STALE_STATES.includes(s as StaleState)) ||
    new Set(states).size !== states.length
  ) {
    bad("states must be a non-empty subset of stale, overdue, unapproved");
  }
  return { folderId, states: states as StaleState[], inputs };
}

function scheduleNext(config: ScheduleConfig, after: Date): Date | null {
  return nextFireAfter(parseCron(config.cron), config.timezone, after);
}

// ── CRUD ────────────────────────────────────────────────────────────────────

export async function listTriggers(factoryId: string): Promise<TriggerRow[]> {
  const { rows } = await pool.query<TriggerRow>(
    "SELECT * FROM factory_triggers WHERE factory_id = $1 ORDER BY created_at ASC, id ASC",
    [factoryId],
  );
  return rows;
}

export async function requireTriggerOf(factoryId: string, triggerId: string): Promise<TriggerRow> {
  const { rows } = await pool.query<TriggerRow>(
    "SELECT * FROM factory_triggers WHERE id = $1 AND factory_id = $2",
    [triggerId, factoryId],
  );
  if (!rows[0]) throw new FactoryError(404, "not_found", "Unknown trigger");
  return rows[0];
}

export async function createTrigger(input: {
  factory: FactoryRow;
  kind: unknown;
  config: unknown;
  enabled?: unknown;
  userId: string;
}): Promise<TriggerRow> {
  if (!TRIGGER_KINDS.includes(input.kind as TriggerKind)) {
    bad("kind must be schedule, note_stale or note_created");
  }
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") bad("enabled must be a boolean");
  const kind = input.kind as TriggerKind;
  const config = await parseTriggerConfig(kind, input.config, input.factory, pool, input.userId);
  const now = new Date();
  const next = kind === "schedule" ? scheduleNext(config as ScheduleConfig, now) : null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // The factory row lock serialises creates, so the cap holds under a race.
    await client.query("SELECT 1 FROM factories WHERE id = $1 FOR UPDATE", [input.factory.id]);
    const { rows: c } = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM factory_triggers WHERE factory_id = $1",
      [input.factory.id],
    );
    if ((c[0]?.n ?? 0) >= MAX_TRIGGERS_PER_FACTORY) {
      throw new FactoryError(409, "trigger_limit", `A factory can have at most ${MAX_TRIGGERS_PER_FACTORY} triggers`);
    }
    const { rows } = await client.query<TriggerRow>(
      `INSERT INTO factory_triggers
         (id, factory_id, kind, enabled, created_by, config, next_fire_at, watermark_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $3 = 'note_created' THEN now() END)
       RETURNING *`,
      [randomUUID(), input.factory.id, kind, input.enabled ?? true, input.userId, JSON.stringify(config), next],
    );
    await client.query("COMMIT");
    return rows[0];
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Change `enabled` and/or `config` (the kind is fixed). Turning a trigger on
 * starts it from NOW: a schedule's next window is computed afresh and a
 * note_created watermark moves to now, so what happened while it was off
 * does not fire. A changed schedule config recomputes its next window.
 */
export async function updateTrigger(
  t: TriggerRow,
  factory: FactoryRow,
  patch: { enabled?: unknown; config?: unknown },
  userId: string,
): Promise<TriggerRow> {
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") bad("enabled must be a boolean");
  if (patch.enabled === undefined && patch.config === undefined) bad("nothing to change (enabled, config)");
  // Changing what it fires on or with makes the caller its creator: it then
  // reads and submits as THEM, never as whoever set it up first.
  if (patch.config !== undefined && !(await canSubmit(userId, factory))) {
    throw new FactoryError(403, "not_submitter", "You need read access to this factory's output folder");
  }
  const config = patch.config === undefined ? t.config : await parseTriggerConfig(t.kind, patch.config, factory, pool, userId);
  const creator = patch.config === undefined ? t.created_by : userId;
  const enabled = (patch.enabled as boolean | undefined) ?? t.enabled;
  const turnedOn = enabled && !t.enabled;
  const now = new Date();
  let next = t.next_fire_at;
  if (t.kind === "schedule" && (turnedOn || patch.config !== undefined)) {
    next = scheduleNext(config as ScheduleConfig, now);
  }
  const { rows } = await pool.query<TriggerRow>(
    `UPDATE factory_triggers
        SET enabled = $2, config = $3, next_fire_at = $4, updated_at = now(), created_by = $6,
            last_error = CASE WHEN $5 THEN NULL ELSE last_error END,
            watermark_at = CASE WHEN $5 AND kind = 'note_created' THEN now() ELSE watermark_at END,
            watermark_id = CASE WHEN $5 AND kind = 'note_created' THEN NULL ELSE watermark_id END
      WHERE id = $1 RETURNING *`,
    [t.id, enabled, JSON.stringify(config), next, turnedOn, creator],
  );
  if (!rows[0]) throw new FactoryError(404, "not_found", "Unknown trigger");
  return rows[0];
}

export async function deleteTrigger(t: TriggerRow): Promise<void> {
  await pool.query("DELETE FROM factory_triggers WHERE id = $1", [t.id]);
}

export function triggerView(t: TriggerRow) {
  return {
    id: t.id,
    factoryId: t.factory_id,
    kind: t.kind,
    enabled: t.enabled,
    createdBy: t.created_by,
    createdAt: iso(t.created_at),
    updatedAt: iso(t.updated_at),
    config: t.config,
    lastFiredAt: iso(t.last_fired_at),
    nextFireAt: iso(t.next_fire_at),
    lastError: t.last_error,
  };
}

// ── firing ──────────────────────────────────────────────────────────────────

export type FireOutcome =
  | { status: "fired"; created: number }
  | { status: "not_due" | "paused" | "disabled" }
  | { status: "blocked"; error: string };

async function setError(t: TriggerRow, error: string | null): Promise<void> {
  await pool.query("UPDATE factory_triggers SET last_error = $2 WHERE id = $1", [t.id, error]);
}

/**
 * The checks before any fire. A paused factory or a disabled trigger fires
 * nothing and records nothing; a creator who can no longer submit (or is gone)
 * records `last_error` and fires nothing.
 */
async function preflight(
  t: TriggerRow,
  factory: FactoryRow,
): Promise<{ ok: true; creator: string } | { ok: false; outcome: FireOutcome }> {
  if (!t.enabled) return { ok: false, outcome: { status: "disabled" } };
  if (factory.status !== "active") return { ok: false, outcome: { status: "paused" } };
  let error: string | null = null;
  if (!t.created_by) error = "creator_missing";
  else if (!(await canSubmit(t.created_by, factory))) error = "creator_cannot_submit";
  else if ((await pinnedVersion(factory.id)) === null) error = "no_recipe_pinned";
  if (error) {
    await setError(t, error);
    return { ok: false, outcome: { status: "blocked", error } };
  }
  return { ok: true, creator: t.created_by! };
}

/** How many more requests the factory's queue takes from triggers now. */
async function queueRoom(factoryId: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM factory_requests WHERE factory_id = $1 AND status = 'queued'",
    [factoryId],
  );
  return Math.max(0, FACTORY_QUEUE_CAP - (rows[0]?.n ?? 0));
}

/** Submit one request for the trigger. Returns whether a NEW request was created. */
async function submitFor(
  t: TriggerRow,
  factory: FactoryRow,
  creator: string,
  inputs: Record<string, string>,
  key: string,
  triggerDocId: string | null = null,
): Promise<boolean> {
  try {
    const { created } = await submitRequest({
      factory,
      userId: creator,
      via: "trigger",
      inputs,
      idempotencyKey: key,
      triggerId: t.id,
      triggerDocId,
    });
    return created;
  } catch (err) {
    // The key was used with other inputs (the config's fixed inputs changed
    // between two fires of the same window): it already fired.
    if (err instanceof FactoryError && err.code === "idempotency_conflict") return false;
    throw err;
  }
}

const clip = (s: string) => (s.length > 4_000 ? s.slice(0, 4_000) : s);

/**
 * A note event's key part for the note: a sha256 prefix of the doc id, since
 * doc ids are client-supplied and unbounded while a key is at most 200
 * characters. (Same expression as {@link KEY_DOC_SQL}.)
 */
const KEY_DOC_SQL = (col: string) => `substr(encode(sha256(convert_to(${col}, 'UTF8')), 'hex'), 1, 32)`;

/**
 * Submit one note event's request, isolated: a refusal for THIS note is
 * recorded in `last_error` and the caller moves on (a note_created watermark
 * still advances past it), so one bad note cannot stall the trigger.
 */
async function submitNoteEvent(
  t: TriggerRow,
  factory: FactoryRow,
  creator: string,
  inputs: Record<string, string>,
  key: string,
  docId: string,
): Promise<{ created: boolean; error: string | null }> {
  try {
    return { created: await submitFor(t, factory, creator, inputs, key, docId), error: null };
  } catch (err) {
    const code = err instanceof FactoryError ? err.code : "internal_error";
    if (!(err instanceof FactoryError)) console.error(`[factory-triggers] trigger ${t.id} submit failed:`, err);
    return { created: false, error: `submit_failed:${code}` };
  }
}

function noteTitle(title: string | null, relPath: string): string {
  if (title && title.trim()) return title;
  const base = relPath.split("/").pop() ?? relPath;
  return base.replace(/\.md$/i, "");
}

/** A schedule: fire the due window ONCE, then move past now. */
async function fireSchedule(t: TriggerRow, factory: FactoryRow, now: Date): Promise<FireOutcome> {
  if (!t.next_fire_at || t.next_fire_at.getTime() > now.getTime()) return { status: "not_due" };
  const pre = await preflight(t, factory);
  if (!pre.ok) return pre.outcome;
  if ((await queueRoom(factory.id)) <= 0) {
    await setError(t, "queue_full");
    return { status: "blocked", error: "queue_full" };
  }
  const config = t.config as ScheduleConfig;
  const instant = t.next_fire_at;
  const created = await submitFor(t, factory, pre.creator, config.inputs, `trigger:${t.id}:${instant.toISOString()}`);
  // Every window up to now is covered by this one request (no backlog storm).
  const next = scheduleNext(config, now);
  // Compare-and-set on the window: a concurrent tick that already advanced it
  // changes nothing here (and its submit hit the same idempotency key).
  await pool.query(
    `UPDATE factory_triggers
        SET next_fire_at = $3, last_error = $4,
            enabled = CASE WHEN $3::timestamptz IS NULL THEN false ELSE enabled END,
            last_fired_at = CASE WHEN $5 THEN now() ELSE last_fired_at END
      WHERE id = $1 AND next_fire_at = $2`,
    [t.id, instant, next, next ? null : "schedule_has_no_future_fire", created],
  );
  return { status: "fired", created: created ? 1 : 0 };
}

/** The factory's own output folder subtree ($9 / the named parameter). */
const OUT_SCOPE_CTE = `
  out_scope AS (
    SELECT id FROM folders WHERE id = $9::text
    UNION
    SELECT f.id FROM folders f JOIN out_scope s ON f.parent_id = s.id
  )`;

/** The folder subtree (as an id list) or null for the whole vault. */
const SCOPE_CTE = `
  scope AS (
    SELECT id FROM folders WHERE id = $2::text
    UNION
    SELECT f.id FROM folders f JOIN scope s ON f.parent_id = s.id
  )`;

/** note_stale: every in-scope, READABLE note in a configured state whose episode has not fired. */
async function fireNoteStale(t: TriggerRow, factory: FactoryRow): Promise<FireOutcome> {
  const pre = await preflight(t, factory);
  if (!pre.ok) return pre.outcome;
  const config = t.config as NoteStaleConfig;
  const budget = Math.min(TRIGGER_MAX_PER_TICK, await queueRoom(factory.id));
  if (budget <= 0) {
    await setError(t, "queue_full");
    return { status: "blocked", error: "queue_full" };
  }
  const readable = [...(await listReadableDocsInVault(pre.creator, factory.vault_id))];
  const { rows } = await pool.query<{
    doc_id: string;
    title: string | null;
    rel_path: string;
    reasons: string[];
    key: string;
  }>(
    `WITH RECURSIVE ${SCOPE_CTE}, ${OUT_SCOPE_CTE},
     cand AS (
       SELECT nf.doc_id, nf.since, n.title, n.rel_path, nf.reasons,
              'trigger:' || $3::text || ':' || ${KEY_DOC_SQL("nf.doc_id")} || ':' ||
                to_char(nf.since AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS key
         FROM note_freshness nf
         JOIN notes n ON n.id = nf.doc_id AND n.deleted_at IS NULL
        WHERE nf.vault_id = $1 AND n.vault_id = $1
          AND nf.state = ANY($4::text[]) AND nf.since IS NOT NULL
          AND ($2::text IS NULL OR n.folder_id IN (SELECT id FROM scope))
          AND (n.folder_id IS NULL OR n.folder_id NOT IN (SELECT id FROM out_scope))
          AND nf.doc_id = ANY($5::text[])
     )
     SELECT c.doc_id, c.title, c.rel_path, c.reasons, c.key FROM cand c
      WHERE NOT EXISTS (
        SELECT 1 FROM factory_requests r
         WHERE r.factory_id = $6 AND r.submitted_by = $7 AND r.idempotency_key = c.key)
      ORDER BY c.since ASC, c.doc_id ASC
      LIMIT $8`,
    [
      factory.vault_id,
      config.folderId,
      t.id,
      config.states,
      readable,
      factory.id,
      pre.creator,
      budget,
      factory.output_folder_id,
    ],
  );
  let created = 0;
  let lastError: string | null = null;
  for (const r of rows) {
    const inputs = {
      ...config.inputs,
      docId: r.doc_id,
      title: clip(noteTitle(r.title, r.rel_path)),
      reasons: clip(r.reasons.join(", ")),
    };
    const out = await submitNoteEvent(t, factory, pre.creator, inputs, r.key, r.doc_id);
    if (out.created) created++;
    lastError = out.error ?? lastError;
  }
  await pool.query(
    `UPDATE factory_triggers SET last_error = $3,
            last_fired_at = CASE WHEN $2 > 0 THEN now() ELSE last_fired_at END
      WHERE id = $1`,
    [t.id, created, lastError],
  );
  return { status: "fired", created };
}

/**
 * note_created: notes created in scope after the (created_at, id) watermark,
 * oldest first, at most `NOTE_CREATED_SCAN` looked at and
 * `TRIGGER_MAX_PER_TICK` fired per tick. The watermark advances over every
 * note LOOKED AT up to where the budget ran out (an unreadable one is passed
 * over for good, so it never fires even if shared later). Notes in the
 * factory's own output folder never fire it (a published draft would
 * otherwise trigger the next one).
 */
async function fireNoteCreated(t: TriggerRow, factory: FactoryRow, now: Date): Promise<FireOutcome> {
  const pre = await preflight(t, factory);
  if (!pre.ok) return pre.outcome;
  const config = t.config as NoteCreatedConfig;
  const budget = Math.min(TRIGGER_MAX_PER_TICK, await queueRoom(factory.id));
  if (budget <= 0) {
    await setError(t, "queue_full");
    return { status: "blocked", error: "queue_full" };
  }
  const { rows } = await pool.query<{
    id: string;
    title: string | null;
    rel_path: string;
    created_at: Date;
    key: string;
  }>(
    // The watermark is compared against the STORED row (microseconds), never
    // a round trip through a JS Date (milliseconds), so notes sharing one
    // millisecond are not handed back again.
    `WITH RECURSIVE ${SCOPE_CTE}, ${OUT_SCOPE_CTE.replace("$9", "$5")}
     SELECT n.id, n.title, n.rel_path, n.created_at,
            'trigger:' || $3::text || ':' || ${KEY_DOC_SQL("n.id")} || ':' ||
              to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS key
       FROM notes n
       JOIN factory_triggers t ON t.id = $3
      WHERE n.vault_id = $1 AND n.deleted_at IS NULL
        AND ($2::text IS NULL OR n.folder_id IN (SELECT id FROM scope))
        AND (n.folder_id IS NULL OR n.folder_id NOT IN (SELECT id FROM out_scope))
        AND (n.created_at, n.id) > (COALESCE(t.watermark_at, t.created_at), COALESCE(t.watermark_id, ''))
        AND n.created_at <= $4::timestamptz
      ORDER BY n.created_at ASC, n.id ASC
      LIMIT ${NOTE_CREATED_SCAN}`,
    [
      factory.vault_id,
      config.folderId,
      t.id,
      new Date(now.getTime() - NOTE_CREATED_SETTLE_MS),
      factory.output_folder_id,
    ],
  );
  if (rows.length === 0) return { status: "fired", created: 0 };
  const readable = await listReadableDocsInVault(pre.creator, factory.vault_id);
  let created = 0;
  let fired = 0;
  let mark: string | null = null;
  let lastError: string | null = null;
  for (const r of rows) {
    if (readable.has(r.id)) {
      if (fired >= budget) break;
      fired++;
      const inputs = { ...config.inputs, docId: r.id, title: clip(noteTitle(r.title, r.rel_path)) };
      const out = await submitNoteEvent(t, factory, pre.creator, inputs, r.key, r.id);
      if (out.created) created++;
      lastError = out.error ?? lastError;
    }
    mark = r.id;
  }
  if (mark) {
    // Forward only: a concurrent run that went further keeps its watermark.
    // The created_at is re-read by id so its microseconds survive.
    await pool.query(
      `UPDATE factory_triggers t
          SET watermark_at = n.created_at, watermark_id = n.id, last_error = $4,
              last_fired_at = CASE WHEN $3 > 0 THEN now() ELSE t.last_fired_at END
         FROM notes n
        WHERE t.id = $1 AND n.id = $2
          AND (t.watermark_at IS NULL OR (n.created_at, n.id) > (t.watermark_at, COALESCE(t.watermark_id, '')))`,
      [t.id, mark, created, lastError],
    );
  }
  return { status: "fired", created };
}

/** Run one trigger as the tick would (also the test seam). */
export async function runTrigger(
  t: TriggerRow,
  opts: { now?: Date; factory?: FactoryRow } = {},
): Promise<FireOutcome> {
  const factory = opts.factory ?? (await getFactory(t.factory_id));
  if (!factory) return { status: "disabled" };
  const now = opts.now ?? new Date();
  if (t.kind === "schedule") return fireSchedule(t, factory, now);
  if (t.kind === "note_stale") return fireNoteStale(t, factory);
  return fireNoteCreated(t, factory, now);
}

/**
 * The manual test fire (`POST …/triggers/:tid/fire`, schedule only): one
 * request now with the trigger's inputs, submitted by the CALLER (who must be
 * able to submit) with `trigger_id` set. The schedule's next window is untouched.
 */
export async function fireTriggerNow(t: TriggerRow, factory: FactoryRow, userId: string) {
  if (t.kind !== "schedule") {
    throw new FactoryError(400, "not_schedule", "Only a schedule trigger can be fired by hand");
  }
  if (factory.status !== "active") throw new FactoryError(409, "factory_paused", "This factory is paused");
  // A manual fire is the CALLER's submission (the trigger only lends its inputs).
  if (!(await canSubmit(userId, factory))) {
    throw new FactoryError(403, "not_submitter", "You need read access to this factory's output folder");
  }
  if ((await queueRoom(factory.id)) <= 0) throw new FactoryError(409, "queue_full", "The factory's queue is full");
  const { request } = await submitRequest({
    factory,
    userId,
    via: "trigger",
    inputs: (t.config as ScheduleConfig).inputs,
    idempotencyKey: `trigger:${t.id}:manual:${randomUUID()}`,
    triggerId: t.id,
  });
  return request;
}

/**
 * Fire the org's note_stale triggers. Best-effort. Called by the interval
 * sweep tick after each org's sweep commits (never from an HTTP path: the
 * approval/review/governance routes leave it to the ticks).
 */
export async function fireNoteStaleTriggersForOrg(orgId: string): Promise<void> {
  const { rows } = await pool.query<TriggerRow>(
    `SELECT t.* FROM factory_triggers t
       JOIN factories f ON f.id = t.factory_id
      WHERE f.organization_id = $1 AND t.kind = 'note_stale' AND t.enabled
      ORDER BY t.created_at, t.id`,
    [orgId],
  );
  for (const t of rows) {
    try {
      await runTrigger(t);
    } catch (err) {
      console.error(`[factory-triggers] note_stale trigger ${t.id} failed:`, err);
      await setError(t, "internal_error").catch(() => {});
    }
  }
}

// ── the tick ────────────────────────────────────────────────────────────────

export const TRIGGER_TICK_LOCK_KEY = "noam.factory.triggers.tick";

export interface TriggerTickResult {
  ran: boolean;
  triggers: number;
  created: number;
}

/**
 * One tick: every enabled trigger (schedules only when due), unless another
 * instance or an overlapping tick holds the tick lock (session
 * `pg_try_advisory_lock` on a dedicated connection).
 */
export async function runTriggerTick(
  db: pg.Pool = pool,
  opts: { now?: Date } = {},
): Promise<TriggerTickResult> {
  const lockClient = await db.connect();
  let locked = false;
  try {
    const { rows: l } = await lockClient.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok",
      [TRIGGER_TICK_LOCK_KEY],
    );
    locked = l[0]?.ok === true;
    if (!locked) return { ran: false, triggers: 0, created: 0 };
    const now = opts.now ?? new Date();
    const { rows } = await db.query<TriggerRow>(
      `SELECT t.* FROM factory_triggers t
        WHERE t.enabled AND (t.kind <> 'schedule' OR t.next_fire_at <= $1)
        ORDER BY t.created_at, t.id`,
      [now],
    );
    let created = 0;
    for (const t of rows) {
      try {
        const out = await runTrigger(t, { now });
        if (out.status === "fired") created += out.created;
      } catch (err) {
        console.error(`[factory-triggers] trigger ${t.id} failed:`, err);
        await setError(t, "internal_error").catch(() => {});
      }
    }
    return { ran: true, triggers: rows.length, created };
  } finally {
    if (locked) {
      await lockClient
        .query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [TRIGGER_TICK_LOCK_KEY])
        .catch(() => {});
    }
    lockClient.release();
  }
}

/** The in-process interval (FACTORY_TRIGGER_POLL_SECONDS; 0 = off). */
export function startTriggerScheduler(seconds: number, db: pg.Pool = pool): { stop(): void } | null {
  if (!(seconds > 0)) return null;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    runTriggerTick(db)
      .catch((err) => console.error("[factory-triggers] tick failed:", err))
      .finally(() => {
        running = false;
      });
  }, seconds * 1000);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
