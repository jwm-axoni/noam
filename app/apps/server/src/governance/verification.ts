import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { effectiveTypes, typeNeedles } from "../pagetypes/match.js";
import { typeDefsOfOrg } from "../pagetypes/store.js";
import { scanHeads } from "../registry/note-kinds.js";
import { KB_DEFAULT_RECHECK_DAYS } from "../knowledge/base-defaults.js";
import { PolicyValidationError } from "./policy.js";

/**
 * Verification rules (migration 043): how a page stays accurate, set per note
 * TYPE (frontmatter `type`, part of the governance policy) or per PAGE.
 *
 * Precedence, most specific first: page rule > type rule > closest folder rule
 * > vault default. The sweep (`sweep.ts`) applies it; this module validates and
 * stores the rules and the lifecycle, and answers "is this user a verifier".
 *
 *   recurring  verifiers re-confirm every `reviewIntervalDays` ("Still accurate")
 *   approval   edits are approved (note_approvals); the interval is optional,
 *              and an unapproved note is flagged like one in a managed folder
 *   off        exempt from every freshness criterion
 *
 * `verifiers` lists people and groups. On a TYPE rule an empty list means the
 * note's owner; on a PAGE rule it means "inherit" (the type's verifiers, else
 * the folder/vault reviewer).
 * A rule's verifiers may approve and confirm the notes it covers (on top of
 * org owners/admins), as long as they can read the note.
 */

type Queryable = Pick<pg.Pool, "query">;

export type VerificationMode = "recurring" | "approval" | "off";
export type Verifier = { kind: "user"; id: string } | { kind: "group"; id: string };

export interface VerificationRule {
  mode: VerificationMode;
  reviewIntervalDays: number | null;
  verifiers: Verifier[];
}

export interface TypeRule extends VerificationRule {
  type: string;
}

export const MAX_TYPE_RULES = 200;
export const MAX_VERIFIERS = 20;
export const MAX_TYPE_CHARS = 100;
export const MAX_LIFECYCLE_MESSAGE = 1000;
const MAX_DAYS = 3650;
const MODES: readonly VerificationMode[] = ["recurring", "approval", "off"];

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The stored form of a frontmatter `type` value: trimmed, lowercased. */
export function normalizeType(v: string): string {
  return v.trim().toLowerCase();
}

/** Shape validation of one rule (ids are checked by `checkVerifierRefs`). */
export function parseRule(v: unknown, field: string): VerificationRule {
  if (!isObject(v)) throw new PolicyValidationError(`${field} must be an object`);
  const mode = v.mode;
  if (!MODES.includes(mode as VerificationMode)) {
    throw new PolicyValidationError(`${field}.mode must be recurring, approval or off`);
  }
  const daysRaw = v.reviewIntervalDays ?? null;
  if (daysRaw !== null && (typeof daysRaw !== "number" || !Number.isInteger(daysRaw) || daysRaw < 1 || daysRaw > MAX_DAYS)) {
    throw new PolicyValidationError(`${field}.reviewIntervalDays must be null or an integer from 1 to ${MAX_DAYS}`);
  }
  const days = daysRaw as number | null;
  const vRaw = v.verifiers ?? [];
  if (!Array.isArray(vRaw)) throw new PolicyValidationError(`${field}.verifiers must be an array`);
  if (vRaw.length > MAX_VERIFIERS) throw new PolicyValidationError(`${field}: at most ${MAX_VERIFIERS} verifiers`);
  const seen = new Set<string>();
  const verifiers: Verifier[] = [];
  vRaw.forEach((x, i) => {
    if (!isObject(x) || (x.kind !== "user" && x.kind !== "group") || typeof x.id !== "string" || x.id.length === 0) {
      throw new PolicyValidationError(`${field}.verifiers[${i}] must be { kind: user | group, id }`);
    }
    const key = `${x.kind}:${x.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    verifiers.push({ kind: x.kind, id: x.id });
  });
  if (mode === "recurring" && days === null) {
    throw new PolicyValidationError(`${field}: a recurring check needs reviewIntervalDays`, "interval_required");
  }
  if (mode === "off" && (days !== null || verifiers.length > 0)) {
    throw new PolicyValidationError(`${field}: an "off" rule takes no interval and no verifiers`);
  }
  return { mode: mode as VerificationMode, reviewIntervalDays: days, verifiers };
}

/** Optional `types` of a governance PUT. `undefined` = leave the stored rules alone. */
export function parseTypeRules(v: unknown): TypeRule[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw new PolicyValidationError("types must be an array");
  if (v.length > MAX_TYPE_RULES) throw new PolicyValidationError(`At most ${MAX_TYPE_RULES} type rules`);
  const seen = new Set<string>();
  return v.map((t, i) => {
    const field = `types[${i}]`;
    if (!isObject(t) || typeof t.type !== "string") throw new PolicyValidationError(`${field}.type is required`);
    const type = normalizeType(t.type);
    if (type.length === 0 || type.length > MAX_TYPE_CHARS || /[\u0000-\u001f\u007f]/.test(type)) {
      throw new PolicyValidationError(`${field}.type must be 1 to ${MAX_TYPE_CHARS} printable characters`);
    }
    if (seen.has(type)) throw new PolicyValidationError(`${field}: type "${type}" has two rules`);
    seen.add(type);
    return { type, ...parseRule(t, field) };
  });
}

/** Every user verifier must be a member of the org, every group live in it. */
export async function checkVerifierRefs(orgId: string, verifiers: Verifier[], db: Queryable = defaultPool) {
  const users = [...new Set(verifiers.filter((v) => v.kind === "user").map((v) => v.id))];
  const groups = [...new Set(verifiers.filter((v) => v.kind === "group").map((v) => v.id))];
  if (users.length > 0) {
    const { rows } = await db.query<{ userId: string }>(
      `SELECT "userId" FROM member WHERE "organizationId" = $1 AND "userId" = ANY($2::text[])`,
      [orgId, users],
    );
    const found = new Set(rows.map((r) => r.userId));
    const missing = users.filter((u) => !found.has(u));
    if (missing.length > 0) {
      throw new PolicyValidationError(`Verifier(s) not in this workspace: ${missing.join(", ")}`, "unknown_verifier");
    }
  }
  if (groups.length > 0) {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM groups WHERE org_id = $1 AND deleted_at IS NULL AND id = ANY($2::text[])`,
      [orgId, groups],
    );
    const found = new Set(rows.map((r) => r.id));
    const missing = groups.filter((g) => !found.has(g));
    if (missing.length > 0) {
      throw new PolicyValidationError(`Unknown group(s) in this workspace: ${missing.join(", ")}`, "unknown_group");
    }
  }
}

/** Replace the org's type rules (inside the governance PUT's transaction). */
export async function writeTypeRules(orgId: string, rules: TypeRule[], client: Queryable): Promise<void> {
  await client.query("DELETE FROM governance_type_rules WHERE org_id = $1", [orgId]);
  for (const r of rules) {
    await client.query(
      `INSERT INTO governance_type_rules (org_id, type_value, mode, review_interval_days, verifiers)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [orgId, r.type, r.mode, r.reviewIntervalDays, JSON.stringify(r.verifiers)],
    );
  }
}

export async function readTypeRules(orgId: string, db: Queryable = defaultPool): Promise<TypeRule[]> {
  const { rows } = await db.query<{
    type_value: string;
    mode: VerificationMode;
    review_interval_days: number | null;
    verifiers: Verifier[];
  }>(
    `SELECT type_value, mode, review_interval_days, verifiers
       FROM governance_type_rules WHERE org_id = $1 ORDER BY type_value`,
    [orgId],
  );
  return rows.map((r) => ({
    type: r.type_value,
    mode: r.mode,
    reviewIntervalDays: r.review_interval_days,
    verifiers: r.verifiers,
  }));
}

/**
 * The type value the sweep matches each note on. A note inside a knowledge
 * base takes the first frontmatter `type` value its OWN knowledge base has a
 * rule for (those outrank the workspace's), else the first value with a
 * workspace type rule; a rule in another knowledge base never counts, so one
 * knowledge base's settings cannot change how a note elsewhere is matched.
 * Only notes whose frontmatter mentions `type`, or a required property of one of the
 * workspace's type definitions, are parsed (`scanHeads`).
 * Empty map when the org has no type rules (its own or any knowledge base's).
 */
export async function noteTypesForSweep(
  orgId: string,
  docIds: string[] | null,
  db: Queryable = defaultPool,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const { rows: wsRows } = await db.query<{ type_value: string }>(
    "SELECT type_value FROM governance_type_rules WHERE org_id = $1",
    [orgId],
  );
  const { rows: kbRows } = await db.query<{ folder_id: string; type_value: string }>(
    "SELECT folder_id, type_value FROM knowledge_base_type_rules WHERE org_id = $1",
    [orgId],
  );
  if (wsRows.length === 0 && kbRows.length === 0) return out;
  const workspace = new Set(wsRows.map((r) => r.type_value));
  const byKb = new Map<string, Set<string>>();
  for (const r of kbRows) {
    if (!byKb.has(r.folder_id)) byKb.set(r.folder_id, new Set());
    byKb.get(r.folder_id)!.add(r.type_value);
  }
  const ids =
    docIds ??
    (
      await db.query<{ id: string }>(
        `SELECT n.id FROM notes n JOIN vaults v ON v.id = n.vault_id
          WHERE v.organization_id = $1 AND n.deleted_at IS NULL`,
        [orgId],
      )
    ).rows.map((r) => r.id);
  if (ids.length === 0) return out;
  // Each note's closest knowledge base, only when some knowledge base has type rules.
  const kbOf = new Map<string, string>();
  if (byKb.size > 0) {
    const { rows } = await db.query<{ doc_id: string; folder_id: string }>(
      `WITH RECURSIVE chain AS (
         SELECT n.id AS doc_id, f.id, f.parent_id, 0 AS depth
           FROM notes n JOIN folders f ON f.id = n.folder_id WHERE n.id = ANY($1::text[])
         UNION ALL
         SELECT c.doc_id, p.id, p.parent_id, c.depth + 1
           FROM chain c JOIN folders p ON p.id = c.parent_id WHERE c.depth < 256
       )
       SELECT DISTINCT ON (c.doc_id) c.doc_id, k.folder_id
         FROM chain c JOIN knowledge_bases k ON k.folder_id = c.id AND k.org_id = $2
        ORDER BY c.doc_id, c.depth`,
      [ids, orgId],
    );
    for (const r of rows) kbOf.set(r.doc_id, r.folder_id);
  }
  // A page's types as the lists read them: what it says, else the one type whose required
  // properties it carries (`pagetypes/match.ts`), by its own vault's definitions.
  const defsByVault = await typeDefsOfOrg(orgId, db);
  const vaultOf = new Map<string, string>();
  const needles = new Set<string>(["type"]);
  if (defsByVault.size > 0) {
    for (const defs of defsByVault.values()) for (const n of typeNeedles(defs)) needles.add(n);
    const { rows } = await db.query<{ id: string; vault_id: string }>(
      "SELECT id, vault_id FROM notes WHERE id = ANY($1::text[])",
      [ids],
    );
    for (const r of rows) vaultOf.set(r.id, r.vault_id);
  }
  await scanHeads(
    ids,
    [...needles],
    (id, head) => {
      const values = effectiveTypes(head, defsByVault.get(vaultOf.get(id) ?? "") ?? []).map(normalizeType);
      const own = byKb.get(kbOf.get(id) ?? "");
      const pick = (own && values.find((t) => own.has(t))) ?? values.find((t) => workspace.has(t));
      if (pick) out.set(id, pick);
    },
    null,
    db,
  );
  return out;
}

export interface PageRuleRow extends VerificationRule {
  adminSet: boolean;
  updatedBy: string | null;
  updatedAt: string;
}

export async function readPageRule(docId: string, db: Queryable = defaultPool): Promise<PageRuleRow | null> {
  const { rows } = await db.query<{
    mode: VerificationMode;
    review_interval_days: number | null;
    verifiers: Verifier[];
    admin_set: boolean;
    updated_by: string | null;
    updated_at: Date;
  }>("SELECT mode, review_interval_days, verifiers, admin_set, updated_by, updated_at FROM page_verification WHERE doc_id = $1", [
    docId,
  ]);
  const r = rows[0];
  if (!r) return null;
  return {
    mode: r.mode,
    reviewIntervalDays: r.review_interval_days,
    verifiers: r.verifiers,
    adminSet: r.admin_set,
    updatedBy: r.updated_by,
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

export async function writePageRule(
  docId: string,
  orgId: string,
  rule: VerificationRule | null,
  userId: string,
  adminSet = false,
  db: Queryable = defaultPool,
): Promise<void> {
  if (rule === null) {
    await db.query("DELETE FROM page_verification WHERE doc_id = $1", [docId]);
    return;
  }
  await db.query(
    `INSERT INTO page_verification (doc_id, org_id, mode, review_interval_days, verifiers, admin_set, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $7, $6, now())
     ON CONFLICT (doc_id) DO UPDATE SET
       org_id = EXCLUDED.org_id, mode = EXCLUDED.mode,
       review_interval_days = EXCLUDED.review_interval_days, verifiers = EXCLUDED.verifiers,
       admin_set = EXCLUDED.admin_set, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [docId, orgId, rule.mode, rule.reviewIntervalDays, JSON.stringify(rule.verifiers), userId, adminSet],
  );
}

export type LifecycleState = "in_review" | "obsolete";

export interface Lifecycle {
  state: LifecycleState;
  revision: string | null;
  message: string | null;
  setBy: string | null;
  setAt: string;
  /**
   * Why it is in review: null when someone asked for one, `edited_after_verified`
   * when the page was edited while it was verified (migration 057, `verified-lock.ts`).
   */
  origin: LifecycleOrigin | null;
  /**
   * The page's path before the rename that sent it (or kept it) in review
   * (migration 059, `rename-review.ts`); null when the review is for a text
   * edit only, or someone asked for it.
   */
  renamedFrom: string | null;
  /** Who made that rename and when (null with `renamedFrom`, or the renamer's account gone). */
  renamedBy: string | null;
  renamedAt: string | null;
}

export type LifecycleOrigin = "edited_after_verified";

export async function readLifecycle(docId: string, db: Queryable = defaultPool): Promise<Lifecycle | null> {
  const { rows } = await db.query<{
    state: LifecycleState;
    revision: string | null;
    message: string | null;
    set_by: string | null;
    set_at: Date;
    origin: LifecycleOrigin | null;
    renamed_from: string | null;
    renamed_by: string | null;
    renamed_at: Date | null;
  }>(
    "SELECT state, revision, message, set_by, set_at, origin, renamed_from, renamed_by, renamed_at FROM note_lifecycle WHERE doc_id = $1",
    [docId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    state: r.state,
    revision: r.revision,
    message: r.message,
    setBy: r.set_by,
    setAt: new Date(r.set_at).toISOString(),
    origin: r.origin ?? null,
    renamedFrom: r.renamed_from ?? null,
    renamedBy: r.renamed_by ?? null,
    renamedAt: r.renamed_at ? new Date(r.renamed_at).toISOString() : null,
  };
}

/**
 * An in-review row that was sent back for an edit stays that, under the same
 * editor, when it is asked for again: otherwise the editor could re-ask
 * (taking `set_by`, dropping the origin) and then withdraw their own request,
 * putting "Verified" back on text nobody reviewed.
 */
const KEEP_EDITED = `(EXCLUDED.state = 'in_review' AND note_lifecycle.state = 'in_review' AND note_lifecycle.origin = 'edited_after_verified')`;

export async function setLifecycle(
  docId: string,
  orgId: string,
  state: LifecycleState | null,
  fields: {
    revision?: string | null;
    message?: string | null;
    /** Null for an unattributed write (a service token, a replicated update). */
    userId: string | null;
    origin?: LifecycleOrigin | null;
  },
  db: Queryable = defaultPool,
): Promise<void> {
  if (state === null) {
    await db.query("DELETE FROM note_lifecycle WHERE doc_id = $1", [docId]);
    return;
  }
  await db.query(
    `INSERT INTO note_lifecycle (doc_id, org_id, state, revision, message, set_by, set_at, origin)
     VALUES ($1, $2, $3, $4, $5, $6, now(), $7)
     ON CONFLICT (doc_id) DO UPDATE SET
       org_id = EXCLUDED.org_id, state = EXCLUDED.state, revision = EXCLUDED.revision,
       message = CASE WHEN ${KEEP_EDITED} THEN COALESCE(EXCLUDED.message, note_lifecycle.message) ELSE EXCLUDED.message END,
       set_by = CASE WHEN ${KEEP_EDITED} THEN note_lifecycle.set_by ELSE EXCLUDED.set_by END,
       set_at = now(),
       origin = CASE WHEN ${KEEP_EDITED} THEN note_lifecycle.origin ELSE EXCLUDED.origin END,
       renamed_from = CASE WHEN ${KEEP_EDITED} THEN note_lifecycle.renamed_from ELSE NULL END,
       renamed_by = CASE WHEN ${KEEP_EDITED} THEN note_lifecycle.renamed_by ELSE NULL END,
       renamed_at = CASE WHEN ${KEEP_EDITED} THEN note_lifecycle.renamed_at ELSE NULL END`,
    [docId, orgId, state, fields.revision ?? null, fields.message ?? null, fields.userId, state === "in_review" ? (fields.origin ?? null) : null],
  );
}

/**
 * Run one lifecycle transition atomically: `fn` sees the note's lifecycle as it
 * is NOW and writes through the same client, all inside one transaction that
 * holds the note's `notes` row lock (`FOR NO KEY UPDATE`: it serialises every
 * transition of one note but still lets other rows reference the note). The
 * lifecycle row itself cannot be locked when there is none yet, which is why
 * the note row is. Without it a check made before an await (`peekContent`)
 * can be stale by the time the write lands — an editor's `request_review`
 * overwrote an admin's `obsolete`, and a `withdraw` deleted one. Returns
 * `null` when the note row is gone.
 */
export async function withLifecycleLock<T>(
  docId: string,
  fn: (current: Lifecycle | null, db: pg.PoolClient) => Promise<T>,
): Promise<T | null> {
  const client = await defaultPool.connect();
  try {
    await client.query("BEGIN");
    const { rowCount } = await client.query("SELECT 1 FROM notes WHERE id = $1 FOR NO KEY UPDATE", [docId]);
    if (!rowCount) {
      await client.query("ROLLBACK");
      return null;
    }
    const result = await fn(await readLifecycle(docId, client), client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * An approval ends a pending review request — but only one it has SEEN.
 *
 * Rule: the request is cleared when it asked about exactly the approved
 * revision, or when it was made before the approver's text was read
 * (`textReadAt`, the database clock just before that read). A request made
 * after the read is for text the approver never saw (an approval of A whose
 * read raced a request for a newer B), so it stays. Comparing revisions alone
 * would keep a request open after the approver approved a later fix of the
 * very text the request was about; comparing times alone is the order the two
 * actually happened in, and both come from the one database clock.
 */
export async function clearInReview(
  docId: string,
  seen: { approvedRevision: string; textReadAt: string },
  db: Queryable = defaultPool,
): Promise<void> {
  await db.query(
    `DELETE FROM note_lifecycle
      WHERE doc_id = $1 AND state = 'in_review'
        AND (revision IS NOT DISTINCT FROM $2 OR set_at <= $3::timestamptz)`,
    [docId, seen.approvedRevision, seen.textReadAt],
  );
}

/**
 * The database clock now, for `clearInReview`'s `textReadAt`. Kept as text so
 * the microseconds survive (a JS Date would cut them to milliseconds).
 */
export async function dbNow(db: Queryable = defaultPool): Promise<string> {
  const { rows } = await db.query<{ now: string }>("SELECT clock_timestamp()::text AS now");
  return rows[0]!.now;
}

/**
 * Whether `userId` is a named verifier of the note per its CURRENT sweep
 * verdict (`note_freshness.verifiers`, the effective rule's list). An empty
 * list means "the owner" and names nobody here: owners already have their own
 * gates. Read access is the caller's job.
 */
export async function isNamedVerifier(userId: string, docId: string, db: Queryable = defaultPool): Promise<boolean> {
  const { rows } = await db.query<{ ok: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM note_freshness f
         CROSS JOIN LATERAL jsonb_array_elements(f.verifiers) v
        WHERE f.doc_id = $1
          AND ((v->>'kind' = 'user' AND v->>'id' = $2)
            OR (v->>'kind' = 'group' AND EXISTS (
                  SELECT 1 FROM group_members gm JOIN groups g ON g.id = gm.group_id AND g.deleted_at IS NULL
                   WHERE gm.group_id = v->>'id' AND gm.user_id = $2)))
     ) AS ok`,
    [docId, userId],
  );
  return rows[0]?.ok === true;
}

/**
 * The rule a note follows WITHOUT its page rule, in the sweep's precedence
 * (`sweep.ts` `ruled`): its knowledge base's rule for its type, its workspace
 * type rule, then the CLOSER of its knowledge base and its closest folder rule
 * (the knowledge base wins a tie), else the vault default. A knowledge base is
 * always `approval`; folder and vault rules have no mode of their own (an
 * interval reads as `recurring`, a folder's NULL as `off`, the vault's NULL as
 * no rule). Used to bound what a non-admin may set.
 */
export async function inheritedRule(
  orgId: string,
  docId: string,
  db: Queryable = defaultPool,
): Promise<{
  source: "knowledge_base_type" | "type" | "knowledge_base" | "folder" | "vault";
  mode: VerificationMode | null;
  reviewIntervalDays: number | null;
}> {
  const t = (await noteTypesForSweep(orgId, [docId], db)).get(docId);
  const { rows: chain } = await db.query<{
    kb_id: string | null;
    kb_depth: number | null;
    kb_days: number | null;
    kt_found: boolean;
    kt_days: number | null;
    fr_depth: number | null;
    fr_days: number | null;
  }>(
    `WITH RECURSIVE chain AS (
       SELECT f.id, f.parent_id, 0 AS depth FROM folders f JOIN notes n ON n.folder_id = f.id WHERE n.id = $1
       UNION ALL
       SELECT p.id, p.parent_id, c.depth + 1 FROM chain c JOIN folders p ON p.id = c.parent_id WHERE c.depth < 256
     ),
     kb AS (
       SELECT k.folder_id, c.depth, COALESCE(s.recheck_days, ${KB_DEFAULT_RECHECK_DAYS}) AS days
         FROM chain c JOIN knowledge_bases k ON k.folder_id = c.id AND k.org_id = $2
         LEFT JOIN knowledge_base_settings s ON s.folder_id = k.folder_id
        ORDER BY c.depth LIMIT 1
     ),
     fr AS (
       SELECT c.depth, r.review_interval_days AS days FROM chain c
         JOIN governance_folder_rules r ON r.folder_id = c.id AND r.org_id = $2
        ORDER BY c.depth LIMIT 1
     )
     SELECT (SELECT folder_id FROM kb) AS kb_id, (SELECT depth FROM kb) AS kb_depth, (SELECT days FROM kb) AS kb_days,
            EXISTS (SELECT 1 FROM knowledge_base_type_rules kt WHERE kt.folder_id = (SELECT folder_id FROM kb)
                     AND kt.type_value = $3) AS kt_found,
            (SELECT kt.recheck_days FROM knowledge_base_type_rules kt WHERE kt.folder_id = (SELECT folder_id FROM kb)
                     AND kt.type_value = $3) AS kt_days,
            (SELECT depth FROM fr) AS fr_depth, (SELECT days FROM fr) AS fr_days`,
    [docId, orgId, t ?? null],
  );
  const c = chain[0];
  if (c?.kb_id && c.kt_found) return { source: "knowledge_base_type", mode: "approval", reviewIntervalDays: c.kt_days };
  if (t) {
    const { rows } = await db.query<{ mode: VerificationMode; review_interval_days: number | null }>(
      "SELECT mode, review_interval_days FROM governance_type_rules WHERE org_id = $1 AND type_value = $2",
      [orgId, t],
    );
    if (rows[0]) return { source: "type", mode: rows[0].mode, reviewIntervalDays: rows[0].review_interval_days };
  }
  if (c?.kb_id && (c.fr_depth === null || (c.kb_depth ?? 0) <= c.fr_depth)) {
    return { source: "knowledge_base", mode: "approval", reviewIntervalDays: c.kb_days };
  }
  if (c && c.fr_depth !== null) {
    const d = c.fr_days;
    return { source: "folder", mode: d === null ? "off" : "recurring", reviewIntervalDays: d };
  }
  const { rows: pol } = await db.query<{ review_interval_days: number | null }>(
    "SELECT review_interval_days FROM governance_policies WHERE org_id = $1",
    [orgId],
  );
  const d = pol[0]?.review_interval_days ?? null;
  return { source: "vault", mode: d === null ? null : "recurring", reviewIntervalDays: d };
}

/**
 * Why a non-admin may not set `rule` on a page, or null when they may. A
 * non-admin (the note's creator) can only make verification STRICTER than
 * what the page inherits: never off, never away from approval steps, never a
 * longer interval, and never their own verifier list (an empty list inherits).
 */
export function nonAdminRuleRefusal(
  rule: VerificationRule,
  inherited: { mode: VerificationMode | null; reviewIntervalDays: number | null },
): string | null {
  if (rule.mode === "off") return "Only a workspace owner or admin can turn verification off";
  if (rule.verifiers.length > 0) return "Only a workspace owner or admin can name a page's verifiers";
  if (inherited.mode === "approval" && rule.mode !== "approval") {
    return "This page needs approval steps; only a workspace owner or admin can change that";
  }
  if (
    inherited.reviewIntervalDays !== null &&
    (rule.reviewIntervalDays === null || rule.reviewIntervalDays > inherited.reviewIntervalDays)
  ) {
    return `Only a workspace owner or admin can make the check less often than every ${inherited.reviewIntervalDays} days`;
  }
  return null;
}
