import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { noteTeams } from "../groups/note-teams.js";
import { canManageKnowledgeBase } from "../knowledge/base-settings.js";
import { basename } from "../registry/tree-ops.js";
import { resweepNotes } from "./sweep.js";
import { setLifecycle, withLifecycleLock } from "./verification.js";
import { readVerifiedLock } from "./verified-lock.js";

/**
 * Renaming a verified page (migration 059). A new name breaks every [[link]]
 * to the page, so by default a rename of a LOCKED page (`verified-lock.ts
 * isVerifiedLocked`: verified, not in My notes, not in a knowledge base) sends
 * it back to review exactly like a text edit: `note_lifecycle` in_review,
 * origin `edited_after_verified`, plus `renamed_from`, the name it had. A
 * space's admins (workspace owners and admins; for a team's space also the
 * team's leads) can turn that off for their space (Space settings › Verified
 * pages, MCP `set_rename_review`): the rename then goes through and the page
 * stays verified.
 *
 * The rename itself is never refused over HTTP: the web asks first, and a Mac
 * that renamed the file on disk cannot be refused without losing it. MCP
 * `move_note` must say `editVerified: true`, as for a text edit.
 *
 * Which space's setting a page follows: its team's (the team a list row
 * names, `groups/note-teams.ts noteTeams`: the closest group grant), else the
 * company space's, else on.
 */

type Queryable = Pick<pg.Pool, "query">;

export const RENAMED_AFTER_VERIFIED_MESSAGE = "Renamed after it was verified";

/** A rename: the page's file name changes (a move to another folder keeps its name and every [[link]]). */
export function isRename(fromPath: string, toPath: string): boolean {
  return basename(fromPath) !== basename(toPath);
}

export interface SpaceRef {
  vaultId: string;
  /** The team whose space it is; null is the company space (the whole vault). */
  groupId: string | null;
}

export interface SpaceRenameReview {
  renamesNeedReview: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
}

/** A space's stored choice, or the default (on, never changed). */
export async function readSpaceRenameReview(space: SpaceRef, db: Queryable = defaultPool): Promise<SpaceRenameReview> {
  const { rows } = await db.query<{ renames_need_review: boolean; updated_at: Date; name: string | null; email: string | null }>(
    `SELECT s.renames_need_review, s.updated_at, u.name, u.email
       FROM space_rename_review s LEFT JOIN "user" u ON u.id = s.updated_by
      WHERE s.vault_id = $1 AND s.group_id IS NOT DISTINCT FROM $2`,
    [space.vaultId, space.groupId],
  );
  const r = rows[0];
  if (!r) return { renamesNeedReview: true, updatedAt: null, updatedBy: null };
  return {
    renamesNeedReview: r.renames_need_review,
    updatedAt: new Date(r.updated_at).toISOString(),
    updatedBy: r.name || r.email || null,
  };
}

export async function writeSpaceRenameReview(
  orgId: string,
  space: SpaceRef,
  renamesNeedReview: boolean,
  userId: string | null,
  db: Queryable = defaultPool,
): Promise<void> {
  const conflict = space.groupId === null ? "(vault_id) WHERE group_id IS NULL" : "(vault_id, group_id) WHERE group_id IS NOT NULL";
  await db.query(
    `INSERT INTO space_rename_review (org_id, vault_id, group_id, renames_need_review, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT ${conflict} DO UPDATE SET
       renames_need_review = EXCLUDED.renames_need_review, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [orgId, space.vaultId, space.groupId, renamesNeedReview, userId],
  );
}

/** Does a rename of this page go to review? Its team's choice, else the company space's, else yes. */
export async function renamesNeedReviewFor(
  doc: { docId: string; vaultId: string; orgId: string },
  db: Queryable = defaultPool,
): Promise<boolean> {
  const team = (await noteTeams(doc.orgId, [doc.docId], db)).get(doc.docId) ?? null;
  const { rows } = await db.query<{ group_id: string | null; renames_need_review: boolean }>(
    `SELECT group_id, renames_need_review FROM space_rename_review
      WHERE vault_id = $1 AND (group_id IS NULL OR group_id = $2)`,
    [doc.vaultId, team?.id ?? null],
  );
  const own = team ? rows.find((r) => r.group_id === team.id) : undefined;
  const company = rows.find((r) => r.group_id === null);
  return (own ?? company)?.renames_need_review ?? true;
}

/**
 * Who may change a space's choice: workspace owners and admins; for a team's
 * space also the team's leads (the people who manage its knowledge base).
 */
export async function canManageSpace(
  userId: string,
  orgId: string,
  groupId: string | null,
  db: Queryable = defaultPool,
): Promise<"admin" | "lead" | null> {
  return canManageKnowledgeBase(userId, { orgId, groupId }, db);
}

/**
 * Would renaming this page now send it to review? (The web's rename window
 * says so before it is sent; MCP refuses without `editVerified`.)
 */
export async function renameWouldSendBack(docId: string, db: Queryable = defaultPool): Promise<boolean> {
  const lock = await readVerifiedLock(docId, db);
  if (!lock?.locked) return false;
  return renamesNeedReviewFor({ docId, vaultId: lock.vaultId, orgId: lock.orgId }, db);
}

/**
 * After a rename landed (`fromPath` is the path it had): send the page back to
 * review when it is locked and its space wants renames reviewed. Under the
 * note's lifecycle lock, like a text edit's send-back. A page already in
 * review for an edit keeps that review and learns its old name (the FIRST one,
 * the name that was verified). Returns whether it sent the page back.
 */
export async function sendBackForRename(
  docId: string,
  actor: { userId: string | null },
  fromPath: string,
): Promise<boolean> {
  let orgId: string | null = null;
  const wrote = await withLifecycleLock(docId, async (current, db) => {
    if (current) {
      if (current.state === "in_review" && current.origin === "edited_after_verified" && current.renamedFrom === null) {
        await db.query("UPDATE note_lifecycle SET renamed_from = $2 WHERE doc_id = $1", [docId, fromPath]);
      }
      return false;
    }
    const lock = await readVerifiedLock(docId, db);
    if (!lock?.locked) return false;
    if (!(await renamesNeedReviewFor({ docId, vaultId: lock.vaultId, orgId: lock.orgId }, db))) return false;
    orgId = lock.orgId;
    const { rows } = await db.query<{ revision: string | null }>(
      "SELECT source_revision AS revision FROM note_knowledge_state WHERE doc_id = $1",
      [docId],
    );
    await setLifecycle(
      docId,
      lock.orgId,
      "in_review",
      {
        revision: rows[0]?.revision ?? null,
        message: RENAMED_AFTER_VERIFIED_MESSAGE,
        userId: actor.userId,
        origin: "edited_after_verified",
      },
      db,
    );
    await db.query("UPDATE note_lifecycle SET renamed_from = $2 WHERE doc_id = $1", [docId, fromPath]);
    return true;
  });
  if (wrote && orgId) await resweepNotes(orgId, [docId]);
  return wrote === true;
}

export class SpaceRefError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: 400 | 404,
  ) {
    super(message);
  }
}

/**
 * Check a space reference against the vault's org: `teamGroupId` must be a live
 * team of that org (anything else is 404 `unknown_team`, never a hint that a
 * group exists elsewhere). Returns the space's name for the page.
 */
export async function resolveSpace(
  orgId: string,
  vaultId: string,
  teamGroupId: unknown,
  db: Queryable = defaultPool,
): Promise<{ space: SpaceRef; kind: "company" | "team"; name: string }> {
  if (teamGroupId === undefined || teamGroupId === null || teamGroupId === "") {
    const { rows } = await db.query<{ name: string }>("SELECT name FROM organization WHERE id = $1", [orgId]);
    return { space: { vaultId, groupId: null }, kind: "company", name: rows[0]?.name ?? "Company" };
  }
  if (typeof teamGroupId !== "string" || teamGroupId.length > 128) {
    throw new SpaceRefError("teamGroupId must be a team id", "invalid_param", 400);
  }
  const { rows } = await db.query<{ id: string; name: string }>(
    "SELECT id, name FROM groups WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL",
    [teamGroupId, orgId],
  );
  if (!rows[0]) throw new SpaceRefError("Unknown team", "unknown_team", 404);
  return { space: { vaultId, groupId: rows[0].id }, kind: "team", name: rows[0].name };
}

/** What Space settings › Verified pages and MCP `get_rename_review` show. */
export async function spaceRenameReviewView(
  orgId: string,
  resolved: { space: SpaceRef; kind: "company" | "team"; name: string },
  userId: string,
  db: Queryable = defaultPool,
) {
  const [stored, manage] = await Promise.all([
    readSpaceRenameReview(resolved.space, db),
    canManageSpace(userId, orgId, resolved.space.groupId, db),
  ]);
  return {
    space: { kind: resolved.kind, groupId: resolved.space.groupId, name: resolved.name, vaultId: resolved.space.vaultId },
    renamesNeedReview: stored.renamesNeedReview,
    updatedAt: stored.updatedAt,
    updatedBy: stored.updatedBy,
    canManage: manage !== null,
  };
}
