import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { checkVerifierRefs, parseTypeRules, readTypeRules, writeTypeRules, type TypeRule } from "./verification.js";

/**
 * Freshness governance policy (migration 035): one row per org in
 * `governance_policies` (the vault default + the org's stale criteria) plus
 * per-folder overrides in `governance_folder_rules`.
 *
 * Semantics the sweep (`sweep.ts`) implements:
 *   - The CLOSEST folder rule up the `parent_id` chain wins over the vault
 *     default, for both the interval and the reviewer.
 *   - A vault default with `reviewIntervalDays: null` means "no periodic
 *     review"; the org-level stale criteria still apply.
 *   - A FOLDER rule with `reviewIntervalDays: null` exempts that subtree from
 *     every freshness criterion (its notes are always `fresh`).
 *   - A note is "managed" (for `flagUnapprovedInManagedAfterDays`) when its
 *     effective interval is not null.
 *   - Feed recipients of a note = its effective reviewer, plus every class
 *     named in `feedRecipients`.
 */

type Queryable = Pick<pg.Pool, "query">;

export type ReviewerKind = "owner" | "group" | "admins";
export type Reviewer = { kind: "owner" } | { kind: "admins" } | { kind: "group"; groupId: string };
export type AiStaleMode = "normal" | "approved_text_flag" | "hidden";
export type FeedRecipient = "note_owner" | "admins";

export interface ReviewRule {
  reviewIntervalDays: number | null;
  reviewer: Reviewer;
}

export interface FolderRule extends ReviewRule {
  folderId: string;
}

export interface GovernancePolicy {
  default: ReviewRule;
  folders: FolderRule[];
  stale: {
    afterNoEditDays: number | null;
    approvalDriftDays: number | null;
    reviewDueCounts: boolean;
    flagUnapprovedInManagedAfterDays: number | null;
  };
  feedRecipients: FeedRecipient[];
  aiStaleMode: AiStaleMode;
  /**
   * Per note type verification rules (migration 043, `verification.ts`). On a
   * PUT, leaving it out keeps the stored type rules; a read always fills it.
   */
  types?: TypeRule[];
}

export const MAX_FOLDER_RULES = 1000;
const MAX_DAYS = 3650;
const AI_MODES: readonly AiStaleMode[] = ["normal", "approved_text_flag", "hidden"];
const RECIPIENTS: readonly FeedRecipient[] = ["note_owner", "admins"];

/** The policy an org has before an admin writes one: nothing governed. */
export function emptyPolicy(): GovernancePolicy {
  return {
    default: { reviewIntervalDays: null, reviewer: { kind: "owner" } },
    folders: [],
    stale: {
      afterNoEditDays: null,
      approvalDriftDays: null,
      reviewDueCounts: false,
      flagUnapprovedInManagedAfterDays: null,
    },
    feedRecipients: ["note_owner"],
    aiStaleMode: "normal",
  };
}

export class PolicyValidationError extends Error {
  constructor(
    message: string,
    readonly code = "invalid_policy",
  ) {
    super(message);
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function days(v: unknown, field: string, min: number): number | null {
  if (v === null) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > MAX_DAYS) {
    throw new PolicyValidationError(`${field} must be null or an integer from ${min} to ${MAX_DAYS}`);
  }
  return v;
}

function has(o: Record<string, unknown>, key: string, field: string): unknown {
  if (!(key in o)) throw new PolicyValidationError(`${field}.${key} is required (PUT replaces the policy in full)`);
  return o[key];
}

function reviewer(v: unknown, field: string): Reviewer {
  if (!isObject(v)) throw new PolicyValidationError(`${field} must be an object`);
  if (v.kind === "owner" || v.kind === "admins") return { kind: v.kind };
  if (v.kind === "group") {
    if (typeof v.groupId !== "string" || v.groupId.length === 0) {
      throw new PolicyValidationError(`${field}.groupId is required for a group reviewer`);
    }
    return { kind: "group", groupId: v.groupId };
  }
  throw new PolicyValidationError(`${field}.kind must be owner, group or admins`);
}

function rule(v: unknown, field: string): ReviewRule {
  if (!isObject(v)) throw new PolicyValidationError(`${field} must be an object`);
  return {
    reviewIntervalDays: days(has(v, "reviewIntervalDays", field), `${field}.reviewIntervalDays`, 1),
    reviewer: reviewer(has(v, "reviewer", field), `${field}.reviewer`),
  };
}

/** Shape validation only; `checkReferences` resolves folder and group ids. */
export function parsePolicy(body: unknown): GovernancePolicy {
  if (!isObject(body)) throw new PolicyValidationError("Body must be a JSON object");
  const def = rule(has(body, "default", "policy"), "default");

  const foldersRaw = has(body, "folders", "policy");
  if (!Array.isArray(foldersRaw)) throw new PolicyValidationError("folders must be an array");
  if (foldersRaw.length > MAX_FOLDER_RULES) {
    throw new PolicyValidationError(`At most ${MAX_FOLDER_RULES} folder rules`);
  }
  const seen = new Set<string>();
  const folders = foldersRaw.map((f, i) => {
    const field = `folders[${i}]`;
    if (!isObject(f) || typeof f.folderId !== "string" || f.folderId.length === 0) {
      throw new PolicyValidationError(`${field}.folderId is required`);
    }
    if (seen.has(f.folderId)) throw new PolicyValidationError(`${field}: folder ${f.folderId} has two rules`);
    seen.add(f.folderId);
    return { folderId: f.folderId, ...rule(f, field) };
  });

  const s = has(body, "stale", "policy");
  if (!isObject(s)) throw new PolicyValidationError("stale must be an object");
  const reviewDueCounts = has(s, "reviewDueCounts", "stale");
  if (typeof reviewDueCounts !== "boolean") throw new PolicyValidationError("stale.reviewDueCounts must be a boolean");
  const stale = {
    afterNoEditDays: days(has(s, "afterNoEditDays", "stale"), "stale.afterNoEditDays", 1),
    approvalDriftDays: days(has(s, "approvalDriftDays", "stale"), "stale.approvalDriftDays", 0),
    reviewDueCounts,
    flagUnapprovedInManagedAfterDays: days(
      has(s, "flagUnapprovedInManagedAfterDays", "stale"),
      "stale.flagUnapprovedInManagedAfterDays",
      0,
    ),
  };

  const recips = has(body, "feedRecipients", "policy");
  if (!Array.isArray(recips)) throw new PolicyValidationError("feedRecipients must be an array");
  for (const r of recips) {
    if (r === "stewards") {
      // Folders have no owning department on this server yet, so there is no
      // steward to resolve. Refused rather than silently ignored.
      throw new PolicyValidationError("feedRecipients: stewards is not supported yet", "unsupported_recipient");
    }
    if (!RECIPIENTS.includes(r as FeedRecipient)) {
      throw new PolicyValidationError("feedRecipients may contain only note_owner and admins");
    }
  }
  const feedRecipients = [...new Set(recips as FeedRecipient[])];

  const mode = has(body, "aiStaleMode", "policy");
  if (!AI_MODES.includes(mode as AiStaleMode)) {
    throw new PolicyValidationError("aiStaleMode must be normal, approved_text_flag or hidden");
  }
  const types = parseTypeRules(body.types);
  return {
    default: def,
    folders,
    stale,
    feedRecipients,
    aiStaleMode: mode as AiStaleMode,
    ...(types !== undefined ? { types } : {}),
  };
}

/** Every folder must be in one of the org's vaults, every group live in the org. */
export async function checkReferences(orgId: string, p: GovernancePolicy, db: Queryable = defaultPool) {
  const folderIds = p.folders.map((f) => f.folderId);
  if (folderIds.length > 0) {
    const { rows } = await db.query<{ id: string }>(
      `SELECT f.id FROM folders f JOIN vaults v ON v.id = f.vault_id
        WHERE v.organization_id = $1 AND f.id = ANY($2::text[])`,
      [orgId, folderIds],
    );
    const found = new Set(rows.map((r) => r.id));
    const missing = folderIds.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new PolicyValidationError(`Unknown folder(s) in this workspace: ${missing.join(", ")}`, "unknown_folder");
    }
  }
  const groupIds = [p.default, ...p.folders]
    .map((r) => (r.reviewer.kind === "group" ? r.reviewer.groupId : null))
    .filter((g): g is string => g !== null);
  if (groupIds.length > 0) {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM groups WHERE org_id = $1 AND deleted_at IS NULL AND id = ANY($2::text[])`,
      [orgId, groupIds],
    );
    const found = new Set(rows.map((r) => r.id));
    const missing = [...new Set(groupIds.filter((id) => !found.has(id)))];
    if (missing.length > 0) {
      throw new PolicyValidationError(`Unknown group(s) in this workspace: ${missing.join(", ")}`, "unknown_group");
    }
  }
  if (p.types) await checkVerifierRefs(orgId, p.types.flatMap((t) => t.verifiers), db);
}

function groupOf(r: Reviewer): string | null {
  return r.kind === "group" ? r.groupId : null;
}

function toReviewer(kind: string, groupId: string | null): Reviewer {
  if (kind === "group" && groupId) return { kind: "group", groupId };
  return { kind: kind === "admins" ? "admins" : "owner" };
}

/** Replace the org's policy in full, in one transaction. */
export async function writePolicy(
  orgId: string,
  p: GovernancePolicy,
  updatedBy: string,
  db: pg.Pool = defaultPool,
): Promise<void> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO governance_policies (
         org_id, review_interval_days, reviewer_kind, reviewer_group_id,
         stale_after_no_edit_days, approval_drift_days, review_due_counts,
         flag_unapproved_in_managed_after_days, feed_recipients, ai_stale_mode,
         updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10, $11, now())
       ON CONFLICT (org_id) DO UPDATE SET
         review_interval_days = EXCLUDED.review_interval_days,
         reviewer_kind = EXCLUDED.reviewer_kind,
         reviewer_group_id = EXCLUDED.reviewer_group_id,
         stale_after_no_edit_days = EXCLUDED.stale_after_no_edit_days,
         approval_drift_days = EXCLUDED.approval_drift_days,
         review_due_counts = EXCLUDED.review_due_counts,
         flag_unapproved_in_managed_after_days = EXCLUDED.flag_unapproved_in_managed_after_days,
         feed_recipients = EXCLUDED.feed_recipients,
         ai_stale_mode = EXCLUDED.ai_stale_mode,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()`,
      [
        orgId,
        p.default.reviewIntervalDays,
        p.default.reviewer.kind,
        groupOf(p.default.reviewer),
        p.stale.afterNoEditDays,
        p.stale.approvalDriftDays,
        p.stale.reviewDueCounts,
        p.stale.flagUnapprovedInManagedAfterDays,
        p.feedRecipients,
        p.aiStaleMode,
        updatedBy,
      ],
    );
    await client.query("DELETE FROM governance_folder_rules WHERE org_id = $1", [orgId]);
    if (p.folders.length > 0) {
      await client.query(
        `INSERT INTO governance_folder_rules (folder_id, org_id, review_interval_days, reviewer_kind, reviewer_group_id)
         SELECT f, $1, i, k, g
           FROM unnest($2::text[], $3::int[], $4::text[], $5::text[]) AS t(f, i, k, g)`,
        [
          orgId,
          p.folders.map((f) => f.folderId),
          p.folders.map((f) => f.reviewIntervalDays),
          p.folders.map((f) => f.reviewer.kind),
          p.folders.map((f) => groupOf(f.reviewer)),
        ],
      );
    }
    if (p.types !== undefined) await writeTypeRules(orgId, p.types, client);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export interface StoredPolicy {
  configured: boolean;
  policy: GovernancePolicy;
  updatedBy: string | null;
  updatedAt: string | null;
}

export async function readPolicy(orgId: string, db: Queryable = defaultPool): Promise<StoredPolicy> {
  const { rows } = await db.query<{
    review_interval_days: number | null;
    reviewer_kind: string;
    reviewer_group_id: string | null;
    stale_after_no_edit_days: number | null;
    approval_drift_days: number | null;
    review_due_counts: boolean;
    flag_unapproved_in_managed_after_days: number | null;
    feed_recipients: string[];
    ai_stale_mode: AiStaleMode;
    updated_by: string | null;
    updated_at: Date;
  }>("SELECT * FROM governance_policies WHERE org_id = $1", [orgId]);
  const r = rows[0];
  if (!r) return { configured: false, policy: { ...emptyPolicy(), types: [] }, updatedBy: null, updatedAt: null };
  const { rows: folderRows } = await db.query<{
    folder_id: string;
    review_interval_days: number | null;
    reviewer_kind: string;
    reviewer_group_id: string | null;
  }>(
    `SELECT folder_id, review_interval_days, reviewer_kind, reviewer_group_id
       FROM governance_folder_rules WHERE org_id = $1 ORDER BY folder_id`,
    [orgId],
  );
  return {
    configured: true,
    policy: {
      default: {
        reviewIntervalDays: r.review_interval_days,
        reviewer: toReviewer(r.reviewer_kind, r.reviewer_group_id),
      },
      folders: folderRows.map((f) => ({
        folderId: f.folder_id,
        reviewIntervalDays: f.review_interval_days,
        reviewer: toReviewer(f.reviewer_kind, f.reviewer_group_id),
      })),
      stale: {
        afterNoEditDays: r.stale_after_no_edit_days,
        approvalDriftDays: r.approval_drift_days,
        reviewDueCounts: r.review_due_counts,
        flagUnapprovedInManagedAfterDays: r.flag_unapproved_in_managed_after_days,
      },
      feedRecipients: r.feed_recipients as FeedRecipient[],
      aiStaleMode: r.ai_stale_mode,
      types: await readTypeRules(orgId, db),
    },
    updatedBy: r.updated_by,
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}
