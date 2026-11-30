import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { MAX_TYPE_CHARS, MAX_VERIFIERS, normalizeType, type Verifier } from "../governance/verification.js";
import { PolicyValidationError } from "../governance/policy.js";
import { KB_DEFAULT_RECHECK_DAYS } from "./base-defaults.js";
import type { KnowledgeBase } from "./base.js";
import { spaceRole, type TreeLoader } from "../spaces/admins.js";

/**
 * A knowledge base's settings (migration 047; spec: the picked "Plain
 * settings" option B, plus its closed Advanced section).
 *
 * The four plain settings, each with its default filled in so a new team sets
 * up nothing: reviewers (the team's leads), who can read published pages
 * (everyone at the company), who can write drafts (everyone on the team) and
 * how often pages are re-checked (6 months). Advanced: reviewers needed to
 * publish, what happens to a page overdue for its re-check, and rules per kind
 * of page. Rules for a single page are the page's own verification rule
 * (`page_verification`), set from the page; this module only counts them.
 *
 * Where each one takes effect:
 *   reviewers, recheck, type rules   the sweep (`governance/sweep.ts`), so
 *                                    Needs review, the byline and approvals
 *                                    (`isNamedVerifier`) follow them
 *   draft writers                    `permissions/kb-drafts.ts`, an edit cap
 *   overdue mode                     `governance/ai.ts` (search, Ask, agents)
 *   reviewers required               stored here; enforced by the publish step
 *
 * Nothing here checks who is asking; the route does.
 */

type Queryable = Pick<pg.Pool, "query">;

export type DraftWriters = "team" | "reviewers" | "company";
export type OverdueMode = "label" | "hide";
export type ReadScope = "company";

export interface KbTypeRule {
  type: string;
  /** null = never re-checked. */
  recheckDays: number | null;
  /** null = as the knowledge base says. */
  reviewersRequired: 1 | 2 | null;
}

/**
 * Reviewers for one section of a knowledge base (migration 061). A section is
 * a folder right under the knowledge base; the knowledge base's own folder
 * stands for "General", the pages right under it. A section with no entry
 * uses the knowledge base's reviewers.
 */
export interface KbSectionReviewers {
  folderId: string;
  reviewers: Verifier[];
}

export interface KbSettings {
  /** null = the default (the team's leads, else owners and admins). */
  reviewers: Verifier[] | null;
  /** Sections whose pages go to their own reviewers instead. */
  sectionReviewers: KbSectionReviewers[];
  /** People and groups also told when a page needs a check. They cannot publish. */
  alsoNotify: Verifier[];
  /** Who can read published pages. Only the whole company for now. */
  readScope: ReadScope;
  draftWriters: DraftWriters;
  recheckDays: number;
  reviewersRequired: 1 | 2;
  overdueMode: OverdueMode;
  typeRules: KbTypeRule[];
}

/** A knowledge base (`base.ts`) with its folder's name and path, for the settings page. */
export interface KnowledgeBaseRow extends KnowledgeBase {
  folderName: string;
  folderPath: string;
}

export const MAX_KB_TYPE_RULES = 50;
export const MAX_KB_SECTIONS = 200;
const MAX_DAYS = 3650;
const WRITERS: readonly DraftWriters[] = ["team", "reviewers", "company"];
const OVERDUE: readonly OverdueMode[] = ["label", "hide"];

export function defaultKbSettings(): KbSettings {
  return {
    reviewers: null,
    sectionReviewers: [],
    alsoNotify: [],
    readScope: "company",
    draftWriters: "team",
    recheckDays: KB_DEFAULT_RECHECK_DAYS,
    reviewersRequired: 1,
    overdueMode: "label",
    typeRules: [],
  };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function days(v: unknown, field: string, nullable: boolean): number | null {
  if (v === null && nullable) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_DAYS) {
    throw new PolicyValidationError(`${field} must be ${nullable ? "null or " : ""}a whole number of days from 1 to ${MAX_DAYS}`);
  }
  return v;
}

function required(v: unknown, field: string, nullable: boolean): 1 | 2 | null {
  if (v === null && nullable) return null;
  if (v !== 1 && v !== 2) throw new PolicyValidationError(`${field} must be ${nullable ? "null, " : ""}1 or 2`);
  return v;
}

/** A list of `{ kind: user | group, id }`, de-duplicated; `empty` says whether [] is allowed. */
function verifierList(v: unknown, field: string, empty: boolean): Verifier[] {
  if (!Array.isArray(v)) throw new PolicyValidationError(`${field} must be an array`);
  if (!empty && v.length === 0) throw new PolicyValidationError(`${field} needs at least one reviewer`, "no_reviewers");
  if (v.length > MAX_VERIFIERS) throw new PolicyValidationError(`At most ${MAX_VERIFIERS} in ${field}`);
  const seen = new Set<string>();
  const out: Verifier[] = [];
  v.forEach((x, i) => {
    if (!isObject(x) || (x.kind !== "user" && x.kind !== "group") || typeof x.id !== "string" || x.id.length === 0) {
      throw new PolicyValidationError(`${field}[${i}] must be { kind: user | group, id }`);
    }
    const key = `${x.kind}:${x.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ kind: x.kind, id: x.id });
  });
  return out;
}

/** Shape validation of a full settings body (ids are checked by `checkKbRefs`). */
export function parseKbSettings(body: unknown): KbSettings {
  if (!isObject(body)) throw new PolicyValidationError("Settings must be an object");
  const d = defaultKbSettings();
  let reviewers: Verifier[] | null = d.reviewers;
  if (body.reviewers !== undefined && body.reviewers !== null) {
    if (!Array.isArray(body.reviewers)) throw new PolicyValidationError("reviewers must be null or an array");
    if (body.reviewers.length === 0) throw new PolicyValidationError("A knowledge base needs at least one reviewer", "no_reviewers");
    if (body.reviewers.length > MAX_VERIFIERS) throw new PolicyValidationError(`At most ${MAX_VERIFIERS} reviewers`);
    const seen = new Set<string>();
    reviewers = [];
    body.reviewers.forEach((x, i) => {
      if (!isObject(x) || (x.kind !== "user" && x.kind !== "group") || typeof x.id !== "string" || x.id.length === 0) {
        throw new PolicyValidationError(`reviewers[${i}] must be { kind: user | group, id }`);
      }
      const key = `${x.kind}:${x.id}`;
      if (seen.has(key)) return;
      seen.add(key);
      reviewers!.push({ kind: x.kind, id: x.id });
    });
  }
  const readScope = body.readScope ?? d.readScope;
  if (readScope !== "company") throw new PolicyValidationError("readScope must be company", "unsupported_read_scope");
  const draftWriters = body.draftWriters ?? d.draftWriters;
  if (!WRITERS.includes(draftWriters as DraftWriters)) {
    throw new PolicyValidationError("draftWriters must be team, reviewers or company");
  }
  const overdueMode = body.overdueMode ?? d.overdueMode;
  if (!OVERDUE.includes(overdueMode as OverdueMode)) throw new PolicyValidationError("overdueMode must be label or hide");
  const recheckDays = days(body.recheckDays ?? d.recheckDays, "recheckDays", false) as number;
  const reviewersRequired = required(body.reviewersRequired ?? d.reviewersRequired, "reviewersRequired", false) as 1 | 2;

  const rawRules = body.typeRules ?? [];
  if (!Array.isArray(rawRules)) throw new PolicyValidationError("typeRules must be an array");
  if (rawRules.length > MAX_KB_TYPE_RULES) throw new PolicyValidationError(`At most ${MAX_KB_TYPE_RULES} page type rules`);
  const seenTypes = new Set<string>();
  const typeRules = rawRules.map((t, i): KbTypeRule => {
    const field = `typeRules[${i}]`;
    if (!isObject(t) || typeof t.type !== "string") throw new PolicyValidationError(`${field}.type is required`);
    const type = normalizeType(t.type);
    if (type.length === 0 || type.length > MAX_TYPE_CHARS || /[\u0000-\u001f\u007f]/.test(type)) {
      throw new PolicyValidationError(`${field}.type must be 1 to ${MAX_TYPE_CHARS} printable characters`);
    }
    if (seenTypes.has(type)) throw new PolicyValidationError(`Page type "${type}" has two rules`, "duplicate_type");
    seenTypes.add(type);
    return {
      type,
      recheckDays: days(t.recheckDays === undefined ? null : t.recheckDays, `${field}.recheckDays`, true),
      reviewersRequired: required(t.reviewersRequired === undefined ? null : t.reviewersRequired, `${field}.reviewersRequired`, true),
    };
  });
  typeRules.sort((a, b) => a.type.localeCompare(b.type));

  const rawSections = body.sectionReviewers ?? [];
  if (!Array.isArray(rawSections)) throw new PolicyValidationError("sectionReviewers must be an array");
  if (rawSections.length > MAX_KB_SECTIONS) throw new PolicyValidationError(`At most ${MAX_KB_SECTIONS} sections`);
  const seenSections = new Set<string>();
  const sectionReviewers: KbSectionReviewers[] = [];
  rawSections.forEach((x, i) => {
    const field = `sectionReviewers[${i}]`;
    if (!isObject(x) || typeof x.folderId !== "string" || x.folderId.length === 0) {
      throw new PolicyValidationError(`${field}.folderId is required`);
    }
    if (seenSections.has(x.folderId)) throw new PolicyValidationError("A section is listed twice", "duplicate_section");
    seenSections.add(x.folderId);
    const list = verifierList(x.reviewers ?? [], `${field}.reviewers`, true);
    // An empty list is the same as no entry: the section uses the knowledge base's reviewers.
    if (list.length > 0) sectionReviewers.push({ folderId: x.folderId, reviewers: list });
  });
  sectionReviewers.sort((a, b) => (a.folderId < b.folderId ? -1 : a.folderId > b.folderId ? 1 : 0));
  const alsoNotify = verifierList(body.alsoNotify ?? [], "alsoNotify", true);

  return {
    reviewers,
    sectionReviewers,
    alsoNotify,
    readScope: "company",
    draftWriters: draftWriters as DraftWriters,
    recheckDays,
    reviewersRequired,
    overdueMode: overdueMode as OverdueMode,
    typeRules,
  };
}

/**
 * Checks every reviewer (the knowledge base's, each section's and "Also tell")
 * names a person or live group of the workspace, and that each section is a
 * folder right under the knowledge base (or the knowledge base's own folder,
 * "General"). Returns the settings to store. Someone ALREADY stored who has
 * since left (or a group deleted, a section moved or deleted) is dropped
 * quietly, so their leaving never blocks saving the rest; a reviewer list
 * left empty falls back to its default. Only something newly named that isn't
 * there is refused.
 */
export async function checkKbRefs(
  kb: Pick<KnowledgeBase, "orgId" | "folderId">,
  s: KbSettings,
  stored: Pick<KbSettings, "reviewers" | "sectionReviewers" | "alsoNotify"> = defaultKbSettings(),
  db: Queryable = defaultPool,
): Promise<KbSettings> {
  const all = [...(s.reviewers ?? []), ...s.sectionReviewers.flatMap((x) => x.reviewers), ...s.alsoNotify];
  const users = all.filter((v) => v.kind === "user").map((v) => v.id);
  const groups = all.filter((v) => v.kind === "group").map((v) => v.id);
  const { rows: u } = await db.query<{ id: string }>(
    `SELECT "userId" AS id FROM member WHERE "organizationId" = $1 AND "userId" = ANY($2::text[])`,
    [kb.orgId, users],
  );
  const { rows: g } = await db.query<{ id: string }>(
    "SELECT id FROM groups WHERE org_id = $1 AND deleted_at IS NULL AND id = ANY($2::text[])",
    [kb.orgId, groups],
  );
  const live = new Set([...u.map((r) => `user:${r.id}`), ...g.map((r) => `group:${r.id}`)]);
  const was = new Set(
    [...(stored.reviewers ?? []), ...stored.sectionReviewers.flatMap((x) => x.reviewers), ...stored.alsoNotify].map(
      (v) => `${v.kind}:${v.id}`,
    ),
  );
  let unknown = 0;
  const keep = (list: Verifier[]): Verifier[] =>
    list.filter((v) => {
      const k = `${v.kind}:${v.id}`;
      if (live.has(k)) return true;
      if (!was.has(k)) unknown++;
      return false;
    });
  const reviewers = s.reviewers ? keep(s.reviewers) : null;
  const sectionsNamed = s.sectionReviewers.map((x) => ({ folderId: x.folderId, reviewers: keep(x.reviewers) }));
  const alsoNotify = keep(s.alsoNotify);
  if (unknown > 0) {
    throw new PolicyValidationError(
      unknown === 1 ? "One of the people named isn't in this workspace" : `${unknown} of the people named aren't in this workspace`,
      "unknown_reviewer",
    );
  }
  const { rows: secs } = await db.query<{ id: string }>(
    "SELECT id FROM folders WHERE (parent_id = $1 OR id = $1) AND id = ANY($2::text[])",
    [kb.folderId, sectionsNamed.map((x) => x.folderId)],
  );
  const isSection = new Set(secs.map((r) => r.id));
  const wasSection = new Set(stored.sectionReviewers.map((x) => x.folderId));
  const strange = sectionsNamed.filter((x) => !isSection.has(x.folderId) && !wasSection.has(x.folderId));
  if (strange.length > 0) {
    throw new PolicyValidationError("A section isn't a folder right under this knowledge base", "unknown_section");
  }
  return {
    ...s,
    reviewers: reviewers && reviewers.length > 0 ? reviewers : null,
    sectionReviewers: sectionsNamed.filter((x) => isSection.has(x.folderId) && x.reviewers.length > 0),
    alsoNotify,
  };
}

export async function readKnowledgeBase(folderId: string, db: Queryable = defaultPool): Promise<KnowledgeBaseRow | null> {
  const { rows } = await db.query<{
    folder_id: string;
    org_id: string;
    vault_id: string;
    group_id: string | null;
    name: string;
    path: string;
  }>(
    `SELECT kb.folder_id, kb.org_id, kb.vault_id, kb.group_id, f.name, f.path
       FROM knowledge_bases kb JOIN folders f ON f.id = kb.folder_id
      WHERE kb.folder_id = $1`,
    [folderId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    folderId: r.folder_id,
    orgId: r.org_id,
    vaultId: r.vault_id,
    groupId: r.group_id,
    folderName: r.name,
    folderPath: r.path,
  };
}

export interface StoredKbSettings extends KbSettings {
  updatedBy: string | null;
  updatedAt: string | null;
}

export async function readKbSettings(folderId: string, db: Queryable = defaultPool): Promise<StoredKbSettings> {
  const { rows } = await db.query<{
    reviewers: Verifier[] | null;
    also_notify: Verifier[];
    draft_writers: DraftWriters;
    recheck_days: number;
    reviewers_required: 1 | 2;
    overdue_mode: OverdueMode;
    updated_by: string | null;
    updated_at: Date;
  }>(
    `SELECT reviewers, also_notify, draft_writers, recheck_days, reviewers_required, overdue_mode, updated_by, updated_at
       FROM knowledge_base_settings WHERE folder_id = $1`,
    [folderId],
  );
  const { rows: tr } = await db.query<{ type_value: string; recheck_days: number | null; reviewers_required: 1 | 2 | null }>(
    `SELECT type_value, recheck_days, reviewers_required FROM knowledge_base_type_rules
      WHERE folder_id = $1 ORDER BY type_value`,
    [folderId],
  );
  const typeRules = tr.map((r) => ({ type: r.type_value, recheckDays: r.recheck_days, reviewersRequired: r.reviewers_required }));
  const { rows: sr } = await db.query<{ section_folder_id: string; reviewers: Verifier[] }>(
    `SELECT section_folder_id, reviewers FROM knowledge_base_section_reviewers
      WHERE kb_folder_id = $1 ORDER BY section_folder_id`,
    [folderId],
  );
  const sectionReviewers = sr.map((x) => ({
    folderId: x.section_folder_id,
    reviewers: x.reviewers.map((v) => ({ kind: v.kind, id: v.id })),
  }));
  const r = rows[0];
  if (!r) return { ...defaultKbSettings(), typeRules, sectionReviewers, updatedBy: null, updatedAt: null };
  return {
    reviewers: r.reviewers,
    sectionReviewers,
    alsoNotify: (r.also_notify ?? []).map((v) => ({ kind: v.kind, id: v.id })),
    readScope: "company",
    draftWriters: r.draft_writers,
    recheckDays: r.recheck_days,
    reviewersRequired: r.reviewers_required,
    overdueMode: r.overdue_mode,
    typeRules,
    updatedBy: r.updated_by,
    updatedAt: r.updated_at.toISOString(),
  };
}

/**
 * Replace a knowledge base's settings and type rules in one transaction, and
 * answer the settings it REPLACED. Saves are serialized on the knowledge base
 * row, so that answer is the true prior state even when two saves overlap:
 * a caller's own earlier read can be stale, and deciding who to disconnect
 * from it could miss a narrowing the other save undid.
 */
export async function writeKbSettings(
  kb: KnowledgeBaseRow,
  s: KbSettings,
  userId: string,
  db: pg.Pool = defaultPool,
): Promise<StoredKbSettings> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT 1 FROM knowledge_bases WHERE folder_id = $1 FOR UPDATE", [kb.folderId]);
    const replaced = await readKbSettings(kb.folderId, client);
    await client.query(
      `INSERT INTO knowledge_base_settings
         (folder_id, org_id, reviewers, draft_writers, recheck_days, reviewers_required, overdue_mode, updated_by, updated_at,
          also_notify)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, now(), $9::jsonb)
       ON CONFLICT (folder_id) DO UPDATE SET
         reviewers = EXCLUDED.reviewers, also_notify = EXCLUDED.also_notify, draft_writers = EXCLUDED.draft_writers,
         recheck_days = EXCLUDED.recheck_days, reviewers_required = EXCLUDED.reviewers_required,
         overdue_mode = EXCLUDED.overdue_mode, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [
        kb.folderId,
        kb.orgId,
        s.reviewers === null ? null : JSON.stringify(s.reviewers),
        s.draftWriters,
        s.recheckDays,
        s.reviewersRequired,
        s.overdueMode,
        userId,
        JSON.stringify(s.alsoNotify),
      ],
    );
    await client.query("DELETE FROM knowledge_base_section_reviewers WHERE kb_folder_id = $1", [kb.folderId]);
    for (const x of s.sectionReviewers) {
      await client.query(
        `INSERT INTO knowledge_base_section_reviewers (section_folder_id, kb_folder_id, org_id, reviewers)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [x.folderId, kb.folderId, kb.orgId, JSON.stringify(x.reviewers)],
      );
    }
    await client.query("DELETE FROM knowledge_base_type_rules WHERE folder_id = $1", [kb.folderId]);
    for (const t of s.typeRules) {
      await client.query(
        `INSERT INTO knowledge_base_type_rules (folder_id, org_id, type_value, recheck_days, reviewers_required)
         VALUES ($1, $2, $3, $4, $5)`,
        [kb.folderId, kb.orgId, t.type, t.recheckDays, t.reviewersRequired],
      );
    }
    await client.query("COMMIT");
    return replaced;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * May `userId` change this knowledge base's settings? Workspace owners and
 * admins, and for a team's knowledge base the team's space admins
 * (`spaces/admins.ts`: its lead, its stewards and the admins they added).
 * The company knowledge base is owners' and admins' only.
 */
export async function canManageKnowledgeBase(
  userId: string,
  kb: Pick<KnowledgeBase, "orgId" | "groupId">,
  db: Queryable = defaultPool,
  loadTree?: TreeLoader,
): Promise<"admin" | "lead" | null> {
  const role = await spaceRole(userId, kb.orgId, kb.groupId, db, loadTree);
  if (role === "admin") return "admin";
  return role === "space_admin" ? "lead" : null;
}

/** The team's leads: the department's current stewards (empty for a group or the company). */
export async function teamLeads(
  kb: KnowledgeBaseRow,
  db: Queryable = defaultPool,
): Promise<{ id: string; name: string }[]> {
  if (!kb.groupId) return [];
  const { rows } = await db.query<{ id: string; name: string }>(
    `SELECT u.id, u.name FROM group_stewards gs
       JOIN groups g ON g.id = gs.group_id AND g.deleted_at IS NULL
       JOIN "user" u ON u.id = gs.user_id
      WHERE gs.group_id = $1 AND gs.org_id = $2
      ORDER BY u.name, u.id`,
    [kb.groupId, kb.orgId],
  );
  return rows;
}
