import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { orgRole } from "../permissions/lookup.js";
import { canEditFolder } from "../permissions/http-gates.js";
import { buildAccessContext, resolveAccessForUser } from "../permissions/resolver.js";

type Queryable = Pick<pg.Pool, "query">;

/**
 * Who may do what with a factory. Deliberately plain roles:
 *
 *   manage:  org owner/admin: create factories (the creator becomes the
 *              factory OWNER; nobody can name someone else) and pause/resume.
 *   owner:   the factory's owner ONLY: publish recipe versions, pin and roll
 *              back. Those decide what the factory reads, and it reads with
 *              the owner's access, so an admin who could re-point another
 *              person's factory would be reading through that person.
 *   review:  the factory's owner plus org owners/admins: approve/reject a
 *              draft, save a rejected draft as an eval case, run eval cases.
 *   submit:  any member who can READ the factory's output folder (that is
 *              where the result lands, so it is who the result is for). The
 *              same people may read a request's status and trace.
 *
 * None of these is a content permission. What the factory READS is decided by
 * the resolver as the factory OWNER (src/factory/sources.ts). Anything derived
 * from those reads (a draft's content, an eval run's output) is shown only to
 * a viewer who can read EVERY source behind it (store.ts `requestTrace`,
 * eval.ts), and approving needs the same (review.ts); what gets PUBLISHED goes
 * through the normal create gate as the reviewer.
 */

export interface FactoryAccessRow {
  id: string;
  organization_id: string;
  vault_id: string;
  owner_user_id: string | null;
  output_folder_id: string | null;
  /** The agent participant the factory runs as (migration 041), or null. */
  run_as_participant_id?: string | null;
}

export async function isManager(
  userId: string,
  organizationId: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  const role = await orgRole(organizationId, userId, db);
  return role === "owner" || role === "admin";
}

export async function isReviewer(
  userId: string,
  factory: FactoryAccessRow,
  db: Queryable = defaultPool,
): Promise<boolean> {
  const role = await orgRole(factory.organization_id, userId, db);
  if (role === null) return false; // a removed owner reviews nothing
  if (role === "owner" || role === "admin") return true;
  return factory.owner_user_id === userId;
}

/** Can `userId` read folder `folderId` (the folder itself, as the resolver sees it)? */
export async function canReadFolder(
  userId: string,
  folderId: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  const ctx = await buildAccessContext("folder", folderId, db);
  if (!ctx) return false;
  const role = await orgRole(ctx.organizationId, userId, db);
  if (role === null) return false;
  // The folder creator rule lives in `canEditFolder` (the ACL context carries no
  // folder creator); edit implies read.
  if (await canEditFolder(userId, folderId, db)) return true;
  return (await resolveAccessForUser(ctx, userId, role, db)).permission !== "none";
}

export async function canSubmit(
  userId: string,
  factory: FactoryAccessRow,
  db: Queryable = defaultPool,
): Promise<boolean> {
  if (!factory.output_folder_id) return false;
  return canReadFolder(userId, factory.output_folder_id, db);
}

/** May `userId` see this factory's requests and traces? Submitters and reviewers. */
export async function canViewRequests(
  userId: string,
  factory: FactoryAccessRow,
  db: Queryable = defaultPool,
): Promise<boolean> {
  return (await isReviewer(userId, factory, db)) || (await canSubmit(userId, factory, db));
}
