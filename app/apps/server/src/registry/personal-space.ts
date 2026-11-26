import { randomUUID } from "node:crypto";
import { pool } from "../db/pool.js";
import { canCreateIn } from "../permissions/http-gates.js";

/**
 * Personal space ("My notes", migration 037 `personal_spaces`): one private
 * folder per (vault, member), made on first request.
 *
 * Private BY CONSTRUCTION, with the existing ACL and nothing new:
 *   - an ORG `denied` row on the folder — the Access panel's item set to
 *     Private. The resolver then drops the vault-wide team grant, folder/group
 *     team grants, the owner/admin shortcut AND authorship for everything
 *     inside (`resolver.ts isDenied` + `effectivePermission`), and the set
 *     dual (`vault-docs.ts`) agrees;
 *   - a per-USER `edit` row for the owner, the one thing that survives it.
 * So other members, owners and admins included, resolve to `none` on every
 * note in it, whatever the vault posture. The owner can share a NOTE they wrote by
 * name (`shares.ts canManage` lets a note's creator), and moving a note out
 * with the ordinary move route is how it reaches a team. Sharing the FOLDER
 * itself needs an owner/admin who is also the space's owner (`canManage` has
 * no folder creator rule, and refuses everyone else inside a space).
 *
 * Nobody but the space's owner MANAGES anything inside it: `shares.ts
 * canManage` refuses owners, admins, stewards and a note's creator alike on a
 * resource whose chain holds someone else's space ({@link personalSpaceOwner}),
 * so nobody can grant themselves in or delete the deny, and the managed-folders
 * PUT refuses a folder that is, or is inside, a space.
 *
 * Known limits, all from the existing ACL rather than this module:
 *   - a per-USER vault-scoped grant survives item-Private in the resolver, so
 *     someone given one by name reads personal spaces too;
 *   - an org-denied folder is left out of everyone's folder tree
 *     (`vault-docs.ts listVisibleFolders`), its owner's included, until a note
 *     in it is listed; the client places it from the `path` returned here.
 *   - `PUT /orgs/:orgId/team-access` leaves these deny rows alone
 *     (`shares.ts itemOverrides`), but the per-item Access control can still
 *     clear one like any other item row.
 */

export type PersonalSpaceResult =
  | {
      ok: true;
      created: boolean;
      folderId: string;
      path: string;
      /**
       * True when an existing space's org deny was missing and was put back.
       * Teammates may hold live sockets on its notes from before (Hocuspocus
       * checks access at connect only), so the caller must disconnect them.
       */
      denyRestored: boolean;
    }
  | { ok: false; status: 403; code: "no_write_access" | "root_frozen"; error: string };

const UNSAFE = /[\u0000-\u001f\u007f-\u009f/\\:*?"<>|]/g;

/** A folder name from a display name: no path or reserved characters. */
export function personalFolderName(displayName: string | null): string {
  const cleaned = (displayName ?? "").replace(UNSAFE, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  const short = Array.from(cleaned).slice(0, 48).join("").trim();
  return `My notes - ${short || "member"}`;
}

/**
 * The caller's existing personal space in this vault, or null. Read-only: the
 * same `personal_spaces JOIN folders` lookup {@link ensurePersonalSpace} starts
 * with, without its lock, its privacy re-assert or its create.
 */
export async function findPersonalSpace(
  vaultId: string,
  userId: string,
): Promise<{ folderId: string; path: string } | null> {
  const { rows } = await pool.query<{ id: string; path: string }>(
    `SELECT f.id, f.path FROM personal_spaces p JOIN folders f ON f.id = p.folder_id
      WHERE p.vault_id = $1 AND p.user_id = $2`,
    [vaultId, userId],
  );
  return rows[0] ? { folderId: rows[0].id, path: rows[0].path } : null;
}

/**
 * The user whose personal space holds a folder chain (a folder or a note's
 * folder, then every ancestor, as `resolver.ts ancestorFolderIds` returns it),
 * or null when no folder on it is a personal space. Spaces sit at the vault
 * root, so a chain holds at most one.
 */
export async function personalSpaceOwner(
  folderIds: string[],
  db: { query: typeof pool.query } = pool,
): Promise<string | null> {
  if (folderIds.length === 0) return null;
  const { rows } = await db.query<{ user_id: string }>(
    "SELECT user_id FROM personal_spaces WHERE folder_id = ANY($1::text[]) LIMIT 1",
    [folderIds],
  );
  return rows[0]?.user_id ?? null;
}

export async function ensurePersonalSpace(
  vaultId: string,
  organizationId: string,
  userId: string,
): Promise<PersonalSpaceResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // One creator per VAULT at a time: the same person's concurrent requests
    // (the second finds the first one's row) and two people whose names give
    // the same path (the second sees it taken and takes the next suffix).
    await client.query("SELECT pg_advisory_xact_lock(hashtext('personal:' || $1))", [vaultId]);
    const existing = await client.query<{ id: string; path: string }>(
      `SELECT f.id, f.path FROM personal_spaces p JOIN folders f ON f.id = p.folder_id
        WHERE p.vault_id = $1 AND p.user_id = $2`,
      [vaultId, userId],
    );
    if (existing.rows[0]) {
      // Re-assert both rows, idempotently. Leaving the org removes a person's
      // per-user shares (`orgs.ts revokeMembership`), so someone who left and
      // came back would otherwise find their own notes locked away. Neither
      // insert overwrites an existing row: an org row the owner turned into a
      // team share, or a per-member deny an admin set, stays as it is.
      const { denyRestored } = await assertPrivacyRows(client, organizationId, existing.rows[0].id, userId);
      await client.query("COMMIT");
      return {
        ok: true,
        created: false,
        folderId: existing.rows[0].id,
        path: existing.rows[0].path,
        denyRestored,
      };
    }

    // Created at the vault root, so the root's normal create rules apply: a
    // Read-only or sealed vault refuses it like any root folder, and so does a
    // frozen root. The space is a folder, not an exemption.
    if (!(await canCreateIn(userId, vaultId, null, client))) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        status: 403,
        code: "no_write_access",
        error: "You do not have permission to create a folder at this vault's root.",
      };
    }
    const frozen = await client.query<{ root_frozen: boolean }>(
      "SELECT root_frozen FROM vaults WHERE id = $1",
      [vaultId],
    );
    if (frozen.rows[0]?.root_frozen === true) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        status: 403,
        code: "root_frozen",
        error: "This vault's root is frozen, so a personal space cannot be added.",
      };
    }

    const user = await client.query<{ name: string | null }>('SELECT name FROM "user" WHERE id = $1', [userId]);
    const base = personalFolderName(user.rows[0]?.name ?? null);
    // Never adopt someone else's folder: a taken path gets a suffix instead.
    const candidates = [base, `${base} (${userId.slice(0, 8)})`, `${base} (${randomUUID().slice(0, 8)})`];
    let path: string | null = null;
    for (const c of candidates) {
      const taken = await client.query("SELECT 1 FROM folders WHERE vault_id = $1 AND lower(path) = lower($2)", [
        vaultId,
        c,
      ]);
      if (taken.rowCount === 0) {
        path = c;
        break;
      }
    }
    if (!path) throw new Error("no free personal space path");

    const folderId = randomUUID();
    await client.query(
      `INSERT INTO folders (id, vault_id, parent_id, name, path, sort, created_by)
       VALUES ($1, $2, NULL, $3, $3, 0, $4)`,
      [folderId, vaultId, path, userId],
    );
    // Deny first, grant second, both before the folder can hold a note.
    await assertPrivacyRows(client, organizationId, folderId, userId);
    await client.query("INSERT INTO personal_spaces (vault_id, user_id, folder_id) VALUES ($1, $2, $3)", [
      vaultId,
      userId,
      folderId,
    ]);
    await client.query("COMMIT");
    return { ok: true, created: true, folderId, path, denyRestored: false };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function assertPrivacyRows(
  client: { query: (sql: string, params: unknown[]) => Promise<{ rowCount: number | null }> },
  organizationId: string,
  folderId: string,
  userId: string,
): Promise<{ denyRestored: boolean }> {
  const deny = await client.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by)
     VALUES ($1, $2, 'folder', $3, 'org', $2, 'denied', $4)
     ON CONFLICT (resource_type, resource_id, principal_type, principal_id) DO NOTHING`,
    [randomUUID(), organizationId, folderId, userId],
  );
  await client.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by)
     VALUES ($1, $2, 'folder', $3, 'user', $4, 'edit', $4)
     ON CONFLICT (resource_type, resource_id, principal_type, principal_id) DO NOTHING`,
    [randomUUID(), organizationId, folderId, userId],
  );
  return { denyRestored: (deny.rowCount ?? 0) > 0 };
}
