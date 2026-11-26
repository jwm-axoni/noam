import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { ancestorFolderIds } from "./resolver.js";

type Queryable = Pick<pg.Pool, "query">;

/**
 * Personal spaces ("My notes", `registry/personal-space.ts`) as the ACL sees
 * them. A space is an item-Private folder that belongs to ONE person, so two
 * things hold for everyone else that do not hold for an ordinary item set
 * Private:
 *
 *   - nobody but its owner manages shares inside it (`shares.ts canManage`,
 *     the public-link gate), whatever their role;
 *   - a per-user grant ABOVE it — on the vault resource, or on a folder that
 *     holds the space — does not lift its deny (`resolver.ts`, and
 *     `vault-docs.ts` in lockstep). Only a grant on the space itself or on
 *     something inside it does, and only the owner can write one.
 */

/**
 * The user whose personal space holds a folder chain (a folder or a note's
 * folder, then every ancestor, as `resolver.ts ancestorFolderIds` returns it),
 * or null when no folder on it is a personal space.
 */
export async function personalSpaceOwner(
  folderIds: string[],
  db: Queryable = defaultPool,
): Promise<string | null> {
  return (await spaceOnChain(db, folderIds))?.userId ?? null;
}

async function spaceOnChain(
  db: Queryable,
  folderIds: string[],
): Promise<{ folderId: string; userId: string } | null> {
  if (folderIds.length === 0) return null;
  const { rows } = await db.query<{ folder_id: string; user_id: string }>(
    "SELECT folder_id, user_id FROM personal_spaces WHERE folder_id = ANY($1::text[]) LIMIT 1",
    [folderIds],
  );
  return rows[0] ? { folderId: rows[0].folder_id, userId: rows[0].user_id } : null;
}

/**
 * When `folderIds` (a resource's chain) runs through SOMEONE ELSE's personal
 * space: the folders strictly above that space, whose per-user grants (and the
 * per-user vault grant) must not reach `userId` inside it. Null when the chain
 * holds no space, or holds `userId`'s own.
 */
export async function foreignSpaceAbove(
  db: Queryable,
  userId: string,
  folderIds: string[],
): Promise<string[] | null> {
  const space = await spaceOnChain(db, folderIds);
  if (!space || space.userId === userId) return null;
  const { rows } = await db.query<{ parent_id: string | null }>(
    "SELECT parent_id FROM folders WHERE id = $1",
    [space.folderId],
  );
  return ancestorFolderIds(db, rows[0]?.parent_id ?? null);
}
