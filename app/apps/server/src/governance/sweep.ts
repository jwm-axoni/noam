import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { fireNoteStaleTriggersForOrg } from "../factory/triggers.js";
import { noteTypesForSweep } from "./verification.js";

/**
 * The freshness sweep: evaluates every live note of an org against its
 * governance policy (`policy.ts`) and upserts one `note_freshness` row per
 * note. ONE set-based statement per org (no per-note JS), so ~10k notes is a
 * single query plan with per-note index lookups.
 *
 * Clocks. `last_reviewed` = the newest of the note's current approval and its
 * newest "Still accurate" review; every clock below starts no earlier than it,
 * so approving or confirming a note resets them all.
 *   - review:      due at   max(last_reviewed, created) + interval
 *                  `due` from min(7, interval/4) days before, `overdue` after.
 *   - no_edit:     max(last edit, last_reviewed) + stale_after_no_edit_days
 *                  (last edit = `notes.last_edited_at`, else `created_at`).
 *   - drift:       the note HAS an approval and its live revision
 *                  (`note_knowledge_state.source_revision`, the indexer's
 *                  sha256 of the live body) differs. The drift starts at the
 *                  first captured version after the approval that differs
 *                  from it, else the last edit after it, else the approval;
 *                  stale once that is approval_drift_days old.
 *   - unapproved:  a MANAGED note (effective interval not null) with no
 *                  approval at all, max(created, last still-accurate) +
 *                  flag_unapproved_in_managed_after_days.
 *
 * Which rule applies (migration 043): the note's own page rule, else the rule
 * of its frontmatter `type` (`verification.ts noteTypesForSweep`), else the
 * closest folder rule, else the vault default. Its interval and verifiers are
 * used; `rule_source`, `mode` and `verifiers` are stored on the verdict.
 *
 * State precedence: in_review (someone asked for approval) > stale (no_edit |
 * approval_drift | review_overdue when `review_due_counts`) > overdue >
 * unapproved > due > fresh. `reasons` lists every criterion that holds. A note
 * is exempt (always `fresh`, no reasons) under an `off` rule (a folder rule
 * with a NULL interval is one) or while it is marked obsolete.
 *
 * `now` is a parameter so the clocks are testable without backdating rows.
 */

type Queryable = Pick<pg.Pool, "query">;

export interface SweepOptions {
  /** Evaluate as of this instant (default: the database's now()). */
  now?: Date;
  /**
   * After the sweep commits, fire the org's `note_stale` factory triggers and
   * wait for them (default false). Only the interval tick sets it: the HTTP
   * paths that sweep (approvals, reviews, governance PUT/sweep) never run
   * triggers inline, and the trigger tick picks their results up.
   */
  fireTriggers?: boolean;
  /** Only these notes (e.g. right after a review). Default: every live note. */
  docIds?: string[];
}

export interface SweepSummary {
  orgId: string;
  evaluated: number;
  counts: Record<"fresh" | "due" | "overdue" | "stale" | "unapproved" | "in_review", number>;
}

const SWEEP_SQL = `
WITH RECURSIVE
pol AS (SELECT * FROM governance_policies WHERE org_id = $1),
org_folders AS (
  SELECT f.id, f.parent_id FROM folders f
    JOIN vaults v ON v.id = f.vault_id
   WHERE v.organization_id = $1
),
anc AS (
  SELECT id AS folder_id, id AS ancestor_id, parent_id, 0 AS depth FROM org_folders
  UNION ALL
  SELECT a.folder_id, p.id, p.parent_id, a.depth + 1
    FROM anc a JOIN folders p ON p.id = a.parent_id
   WHERE a.depth < 256
),
folder_rule AS (
  SELECT DISTINCT ON (a.folder_id)
         a.folder_id, r.review_interval_days, r.reviewer_kind, r.reviewer_group_id
    FROM anc a
    JOIN governance_folder_rules r ON r.folder_id = a.ancestor_id AND r.org_id = $1
   ORDER BY a.folder_id, a.depth
),
base AS (
  SELECT n.id AS doc_id, n.vault_id, n.created_at, n.last_edited_at,
         COALESCE(n.last_edited_at, n.created_at) AS last_edit,
         CASE WHEN pv.doc_id IS NOT NULL THEN 'page'
              WHEN tr.type_value IS NOT NULL THEN 'type'
              WHEN fr.folder_id IS NOT NULL THEN 'folder'
              ELSE 'vault' END AS rule_source,
         CASE WHEN pv.doc_id IS NOT NULL THEN pv.mode
              WHEN tr.type_value IS NOT NULL THEN tr.mode
              WHEN fr.folder_id IS NOT NULL THEN
                CASE WHEN fr.review_interval_days IS NULL THEN 'off' ELSE 'recurring' END
              WHEN pol.review_interval_days IS NOT NULL THEN 'recurring'
         END AS mode,
         CASE WHEN pv.doc_id IS NOT NULL THEN pv.review_interval_days
              WHEN tr.type_value IS NOT NULL THEN tr.review_interval_days
              WHEN fr.folder_id IS NOT NULL THEN fr.review_interval_days
              ELSE pol.review_interval_days END AS interval_days,
         -- A page rule with no verifiers of its own inherits them: the type
         -- rule's, else the folder/vault reviewer. A type rule with none
         -- means the note's owner.
         COALESCE(NULLIF(pv.verifiers, '[]'::jsonb), NULLIF(tr.verifiers, '[]'::jsonb), '[]'::jsonb) AS verifiers,
         CASE WHEN COALESCE(NULLIF(pv.verifiers, '[]'::jsonb), NULLIF(tr.verifiers, '[]'::jsonb)) IS NOT NULL
                THEN 'verifiers'
              WHEN tr.type_value IS NOT NULL THEN 'owner'
              WHEN fr.folder_id IS NOT NULL THEN fr.reviewer_kind
              ELSE pol.reviewer_kind END AS rk,
         CASE WHEN COALESCE(NULLIF(pv.verifiers, '[]'::jsonb), NULLIF(tr.verifiers, '[]'::jsonb)) IS NOT NULL
                OR tr.type_value IS NOT NULL THEN NULL
              WHEN fr.folder_id IS NOT NULL THEN fr.reviewer_group_id
              ELSE pol.reviewer_group_id END AS rg,
         lc.state AS lifecycle,
         ks.source_revision AS live_rev,
         ap.revision AS appr_rev, ap.approved_at,
         sa.at AS sa_at,
         prev.drift_since AS prev_drift_since,
         pol.stale_after_no_edit_days, pol.approval_drift_days, pol.review_due_counts,
         pol.flag_unapproved_in_managed_after_days
    FROM notes n
    JOIN vaults v ON v.id = n.vault_id AND v.organization_id = $1
    CROSS JOIN pol
    LEFT JOIN folder_rule fr ON fr.folder_id = n.folder_id
    LEFT JOIN page_verification pv ON pv.doc_id = n.id AND pv.org_id = $1
    LEFT JOIN unnest($4::text[], $5::text[]) AS nt(doc_id, type_value) ON nt.doc_id = n.id
    LEFT JOIN governance_type_rules tr ON tr.org_id = $1 AND tr.type_value = nt.type_value
    LEFT JOIN note_lifecycle lc ON lc.doc_id = n.id
    LEFT JOIN note_knowledge_state ks ON ks.doc_id = n.id
    LEFT JOIN note_freshness prev ON prev.doc_id = n.id
    LEFT JOIN LATERAL (
      SELECT a.revision, a.approved_at FROM note_approvals a
       WHERE a.doc_id = n.id ORDER BY a.id DESC LIMIT 1
    ) ap ON true
    LEFT JOIN LATERAL (
      SELECT max(r.created_at) AS at FROM note_reviews r
       WHERE r.doc_id = n.id AND r.action = 'still_accurate'
    ) sa ON true
   WHERE n.deleted_at IS NULL
     AND ($3::text[] IS NULL OR n.id = ANY($3::text[]))
),
clk AS (
  SELECT b.*,
         GREATEST(b.approved_at, b.sa_at) AS last_reviewed,
         (COALESCE(b.mode = 'off', false) OR COALESCE(b.lifecycle = 'obsolete', false)) AS exempt,
         -- "Managed" for the never-approved flag: an approval rule, or (folder
         -- and vault rules, which have no mode of their own) any review interval.
         CASE WHEN b.rule_source IN ('page', 'type') THEN b.mode = 'approval'
              ELSE b.interval_days IS NOT NULL END AS managed,
         CASE WHEN b.interval_days IS NOT NULL THEN
           GREATEST(b.created_at, b.approved_at, b.sa_at) + make_interval(days => b.interval_days)
         END AS due_at,
         CASE WHEN b.appr_rev IS NOT NULL AND b.live_rev IS NOT NULL AND b.live_rev <> b.appr_rev THEN
           LEAST(
             -- The persisted start wins while it still post-dates the current
             -- approval and "Still accurate": version pruning must never
             -- move an outstanding drift's clock forward.
             CASE WHEN b.prev_drift_since >= GREATEST(b.approved_at, COALESCE(b.sa_at, b.approved_at))
                  THEN b.prev_drift_since END,
             GREATEST(
               COALESCE(
                 (SELECT min(nv.created_at) FROM note_versions nv
                   WHERE nv.doc_id = b.doc_id AND nv.created_at > b.approved_at AND nv.sha256 <> b.appr_rev),
                 CASE WHEN b.last_edited_at > b.approved_at THEN b.last_edited_at END,
                 b.approved_at),
               b.sa_at))
         END AS drift_start
    FROM base b
),
thr AS (
  SELECT c.*,
         c.due_at - make_interval(days => LEAST(7, GREATEST(1, c.interval_days / 4))) AS t_due,
         CASE WHEN c.stale_after_no_edit_days IS NOT NULL THEN
           GREATEST(c.last_edit, c.last_reviewed) + make_interval(days => c.stale_after_no_edit_days)
         END AS t_no_edit,
         CASE WHEN c.approval_drift_days IS NOT NULL THEN
           c.drift_start + make_interval(days => c.approval_drift_days)
         END AS t_drift,
         CASE WHEN c.flag_unapproved_in_managed_after_days IS NOT NULL
               AND c.managed AND c.appr_rev IS NULL THEN
           GREATEST(c.created_at, c.sa_at) + make_interval(days => c.flag_unapproved_in_managed_after_days)
         END AS t_unapproved
    FROM clk c
),
flags AS (
  SELECT t.*,
         NOT t.exempt AND t.due_at IS NOT NULL AND t.due_at <= $2 AS f_overdue,
         NOT t.exempt AND t.t_due IS NOT NULL AND t.t_due <= $2 AS f_due,
         NOT t.exempt AND t.t_no_edit IS NOT NULL AND t.t_no_edit <= $2 AS f_no_edit,
         NOT t.exempt AND t.t_drift IS NOT NULL AND t.t_drift <= $2 AS f_drift,
         NOT t.exempt AND t.t_unapproved IS NOT NULL AND t.t_unapproved <= $2 AS f_unapproved
    FROM thr t
),
verdict AS (
  SELECT f.*,
         CASE
           -- stale outranks a pending review: asking for one changes nothing
           -- about what the AI gates (ai.ts) may serve until it is approved.
           WHEN f.f_no_edit OR f.f_drift OR (f.f_overdue AND f.review_due_counts) THEN 'stale'
           WHEN f.lifecycle = 'in_review' THEN 'in_review'
           WHEN f.f_overdue THEN 'overdue'
           WHEN f.f_unapproved THEN 'unapproved'
           WHEN f.f_due THEN 'due'
           ELSE 'fresh'
         END AS state
    FROM flags f
),
upserted AS (
  INSERT INTO note_freshness AS nf (
    doc_id, org_id, vault_id, state, reasons, since, last_reviewed_at, review_due_at,
    reviewer_kind, reviewer_group_id, swept_at, drift_since,
    rule_source, mode, verifiers, lifecycle, review_interval_days)
  SELECT v.doc_id, $1, v.vault_id, v.state,
         array_remove(ARRAY[
           CASE WHEN v.f_overdue THEN 'review_overdue' WHEN v.f_due THEN 'review_due' END,
           CASE WHEN v.f_no_edit THEN 'no_edit' END,
           CASE WHEN v.f_drift THEN 'approval_drift' END,
           CASE WHEN v.f_unapproved THEN 'unapproved' END,
           CASE WHEN v.lifecycle = 'in_review' THEN 'in_review' END
         ], NULL)::text[],
         CASE v.state
           WHEN 'stale' THEN LEAST(
             CASE WHEN v.f_no_edit THEN v.t_no_edit END,
             CASE WHEN v.f_drift THEN v.t_drift END,
             CASE WHEN v.f_overdue AND v.review_due_counts THEN v.due_at END)
           WHEN 'overdue' THEN v.due_at
           WHEN 'unapproved' THEN v.t_unapproved
           WHEN 'due' THEN v.t_due
           WHEN 'in_review' THEN (SELECT l.set_at FROM note_lifecycle l WHERE l.doc_id = v.doc_id)
           ELSE v.last_reviewed
         END,
         v.last_reviewed,
         CASE WHEN v.exempt THEN NULL ELSE v.due_at END,
         CASE WHEN v.exempt THEN NULL
              WHEN v.rk = 'group' AND NOT EXISTS (
                SELECT 1 FROM groups g WHERE g.id = v.rg AND g.org_id = $1 AND g.deleted_at IS NULL)
              THEN 'admins'
              ELSE v.rk END,
         CASE WHEN v.exempt OR v.rk <> 'group' THEN NULL ELSE v.rg END,
         $2,
         v.drift_start,
         v.rule_source,
         v.mode,
         -- an obsolete note keeps its verifiers, who may restore it
        CASE WHEN COALESCE(v.mode = 'off', false) THEN '[]'::jsonb ELSE v.verifiers END,
         v.lifecycle,
         CASE WHEN v.exempt THEN NULL ELSE v.interval_days END
    FROM verdict v
  ON CONFLICT (doc_id) DO UPDATE SET
    org_id = EXCLUDED.org_id,
    vault_id = EXCLUDED.vault_id,
    state = EXCLUDED.state,
    reasons = EXCLUDED.reasons,
    since = EXCLUDED.since,
    last_reviewed_at = EXCLUDED.last_reviewed_at,
    review_due_at = EXCLUDED.review_due_at,
    reviewer_kind = EXCLUDED.reviewer_kind,
    reviewer_group_id = EXCLUDED.reviewer_group_id,
    swept_at = EXCLUDED.swept_at,
    drift_since = EXCLUDED.drift_since,
    rule_source = EXCLUDED.rule_source,
    mode = EXCLUDED.mode,
    verifiers = EXCLUDED.verifiers,
    lifecycle = EXCLUDED.lifecycle,
    review_interval_days = EXCLUDED.review_interval_days
  RETURNING nf.state
)
SELECT state, count(*)::int AS n FROM upserted GROUP BY state
`;

/** Lock-key namespace for per-org sweeps (two-int4 advisory keys). */
const ORG_LOCK_CLASS = 0x6e6f6631; // "nof1"

/**
 * Sweep one org. Serialised per org with a transaction-scoped advisory lock.
 * With `fireTriggers` (the interval tick), after the sweep COMMITS and its
 * connection is released, the org's `note_stale` factory triggers fire
 * (src/factory/triggers.ts); a trigger failure is logged and never fails the
 * sweep.
 */
export async function sweepOrg(
  orgId: string,
  opts: SweepOptions = {},
  db: pg.Pool = defaultPool,
): Promise<SweepSummary> {
  const summary = await sweepOrgCommitted(orgId, opts, db);
  if (opts.fireTriggers) {
    try {
      await fireNoteStaleTriggersForOrg(orgId);
    } catch (err) {
      console.error(`[freshness] note_stale triggers for org ${orgId} failed:`, err);
    }
  }
  return summary;
}

async function sweepOrgCommitted(
  orgId: string,
  opts: SweepOptions,
  db: pg.Pool,
): Promise<SweepSummary> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1::int4, hashtext($2))", [ORG_LOCK_CLASS, orgId]);
    const now = opts.now ?? (await client.query<{ now: Date }>("SELECT now() AS now")).rows[0].now;
    const docIds = opts.docIds ?? null;
    const types = await noteTypesForSweep(orgId, docIds, client);
    const { rows } = await client.query<{ state: keyof SweepSummary["counts"]; n: number }>(SWEEP_SQL, [
      orgId,
      now,
      docIds,
      [...types.keys()],
      [...types.values()],
    ]);
    // Rows that no longer describe a live, governed note: soft-deleted notes,
    // and every row of an org whose policy was removed.
    await client.query(
      `DELETE FROM note_freshness f
        WHERE f.org_id = $1
          AND ($2::text[] IS NULL OR f.doc_id = ANY($2::text[]))
          AND (NOT EXISTS (SELECT 1 FROM governance_policies p WHERE p.org_id = $1)
               OR EXISTS (SELECT 1 FROM notes n WHERE n.id = f.doc_id AND n.deleted_at IS NOT NULL))`,
      [orgId, docIds],
    );
    await client.query("COMMIT");
    const counts: SweepSummary["counts"] = { fresh: 0, due: 0, overdue: 0, stale: 0, unapproved: 0, in_review: 0 };
    let evaluated = 0;
    for (const r of rows) {
      counts[r.state] = r.n;
      evaluated += r.n;
    }
    return { orgId, evaluated, counts };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Re-evaluate the given notes in place (after an approval or a review). Best-effort. */
export async function resweepNotes(orgId: string, docIds: string[], db: pg.Pool = defaultPool): Promise<void> {
  try {
    await sweepOrg(orgId, { docIds }, db);
  } catch (err) {
    console.error(`[freshness] re-sweep of ${docIds.join(",")} failed:`, err);
  }
}

/** Session-level advisory key for the interval tick: one runner across instances. */
export const SWEEP_TICK_LOCK_KEY = "noam.freshness.sweep.tick";

export interface TickResult {
  ran: boolean;
  orgs: SweepSummary[];
}

/**
 * One interval tick: sweep every org with a policy, unless another instance
 * (or an overlapping tick on this one) holds the tick lock, in which case it
 * does nothing. `pg_try_advisory_lock` on a dedicated connection; released in
 * `finally` (and by Postgres if the connection dies).
 */
export async function runSweepTick(
  db: pg.Pool = defaultPool,
  opts: { now?: Date; fireTriggers?: boolean } = {},
): Promise<TickResult> {
  const lockClient = await db.connect();
  let locked = false;
  try {
    const { rows } = await lockClient.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok",
      [SWEEP_TICK_LOCK_KEY],
    );
    locked = rows[0]?.ok === true;
    if (!locked) return { ran: false, orgs: [] };
    const { rows: orgs } = await db.query<{ org_id: string }>(
      "SELECT org_id FROM governance_policies ORDER BY org_id",
    );
    const out: SweepSummary[] = [];
    for (const o of orgs) {
      try {
        out.push(await sweepOrg(o.org_id, { now: opts.now, fireTriggers: opts.fireTriggers ?? true }, db));
      } catch (err) {
        console.error(`[freshness] sweep of org ${o.org_id} failed:`, err);
      }
    }
    // Orgs whose policy row is gone keep no verdicts.
    await db.query(
      `DELETE FROM note_freshness f
        WHERE NOT EXISTS (SELECT 1 FROM governance_policies p WHERE p.org_id = f.org_id)`,
    );
    return { ran: true, orgs: out };
  } finally {
    if (locked) {
      await lockClient
        .query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [SWEEP_TICK_LOCK_KEY])
        .catch(() => {});
    }
    lockClient.release();
  }
}

/** The in-process interval (FRESHNESS_SWEEP_MINUTES; 0 = off). */
/**
 * `fireTriggers: false` (FACTORY_TRIGGER_POLL_SECONDS=0 on this instance) keeps the
 * sweep from firing note_stale factory triggers, so 0 turns every trigger off.
 */
export function startFreshnessSweeper(
  minutes: number,
  db: pg.Pool = defaultPool,
  opts: { fireTriggers?: boolean } = {},
): { stop(): void } | null {
  if (!(minutes > 0)) return null;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    runSweepTick(db, { fireTriggers: opts.fireTriggers ?? true })
      .catch((err) => console.error("[freshness] sweep tick failed:", err))
      .finally(() => {
        running = false;
      });
  }, minutes * 60_000);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

/** The freshness verdicts of some notes, for labelling AI reads. */
export async function freshnessOf(
  docIds: string[],
  db: Queryable = defaultPool,
): Promise<Map<string, { state: string; reasons: string[]; lifecycle?: string }>> {
  if (docIds.length === 0) return new Map();
  const { rows } = await db.query<{ doc_id: string; state: string; reasons: string[]; lifecycle: string | null }>(
    "SELECT doc_id, state, reasons, lifecycle FROM note_freshness WHERE doc_id = ANY($1::text[])",
    [docIds],
  );
  // `lifecycle` only when set, so a note with none keeps the shape it always had.
  return new Map(
    rows.map((r) => [
      r.doc_id,
      { state: r.state, reasons: r.reasons, ...(r.lifecycle ? { lifecycle: r.lifecycle } : {}) },
    ]),
  );
}
