import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { lockUsers } from "../groups/store.js";
import { loadTeamTree, type TeamTree } from "../groups/tree.js";

/**
 * Space admins (migration 060): who runs a team's space.
 *
 * A team space's admins are its BUILT-IN admins, the team's lead (the
 * directory's, or an admin's fix, `groups/tree.ts`) and its stewards
 * (Settings › Groups), plus the people a space admin ADDED (`space_admins`).
 * Workspace owners and admins can run every space and are never listed as rows.
 *
 * Running a space means changing its settings and its knowledge base
 * (`knowledge/base-settings.ts canManageKnowledgeBase`) and adding or removing
 * the added admins. It never grants reading: nothing under `src/permissions/`
 * reads this module, and the readable set is unchanged by any row here.
 *
 * The company space has no space admins: it is the workspace owners' and
 * admins' alone.
 */

type Queryable = Pick<pg.Pool, "query">;

/** Reads the org's team tree. A caller checking many spaces in one request passes one memoized loader. */
export type TreeLoader = () => Promise<TeamTree>;

/** A loader that reads the tree once, however many spaces ask. */
export function sharedTreeLoader(orgId: string, db: Queryable = defaultPool): TreeLoader {
  let tree: Promise<TeamTree> | null = null;
  return () => (tree ??= loadTeamTree(orgId, db as pg.Pool));
}

export const MAX_SPACE_ADMINS = 50;

export type BuiltInReason = "lead" | "steward";

export interface SpaceAdminPerson {
  userId: string;
  name: string;
  email: string;
}

export interface BuiltInAdmin extends SpaceAdminPerson {
  /** Why: the team's lead, a steward, or both. */
  why: BuiltInReason[];
}

export interface AddedAdmin extends SpaceAdminPerson {
  addedBy: { userId: string; name: string } | null;
  addedAt: string;
}

export interface SpaceAdmins {
  groupId: string;
  groupName: string;
  builtIn: BuiltInAdmin[];
  added: AddedAdmin[];
}

/** A live group of the org (deleted groups have no space), or null. */
export async function readSpaceGroup(
  orgId: string,
  groupId: string,
  db: Queryable = defaultPool,
): Promise<{ id: string; name: string } | null> {
  const { rows } = await db.query<{ id: string; name: string }>(
    "SELECT id, name FROM groups WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL",
    [groupId, orgId],
  );
  return rows[0] ?? null;
}

/** The team's lead per the team tree (directory or an admin's fix), if any and still a member. */
async function treeLead(orgId: string, groupId: string, db: Queryable, load?: TreeLoader): Promise<string | null> {
  const tree = await (load ? load() : loadTeamTree(orgId, db as pg.Pool));
  return tree.nodes.get(groupId)?.leadUserId ?? null;
}

/**
 * The space role of `userId` in group `groupId`'s space: `"admin"` for a
 * workspace owner or admin, `"space_admin"` for a built-in or added admin,
 * else null. A non-member of the workspace is always null.
 */
export async function spaceRole(
  userId: string,
  orgId: string,
  groupId: string | null,
  db: Queryable = defaultPool,
  loadTree?: TreeLoader,
): Promise<"admin" | "space_admin" | null> {
  const { rows } = await db.query<{ role: string | null; steward: boolean; added: boolean }>(
    `SELECT (SELECT role FROM member WHERE "organizationId" = $1 AND "userId" = $2 LIMIT 1) AS role,
            EXISTS (
              SELECT 1 FROM group_stewards gs
                JOIN groups g ON g.id = gs.group_id AND g.deleted_at IS NULL
                JOIN group_members gm ON gm.group_id = gs.group_id AND gm.user_id = gs.user_id
               WHERE gs.group_id = $3 AND gs.user_id = $2 AND gs.org_id = $1) AS steward,
            EXISTS (
              SELECT 1 FROM space_admins sa
                JOIN groups g ON g.id = sa.group_id AND g.deleted_at IS NULL
               WHERE sa.group_id = $3 AND sa.user_id = $2 AND sa.org_id = $1) AS added`,
    [orgId, userId, groupId],
  );
  const r = rows[0];
  if (!r || r.role === null) return null;
  if (r.role === "owner" || r.role === "admin") return "admin";
  if (groupId === null) return null;
  if (r.steward || r.added) return "space_admin";
  return (await treeLead(orgId, groupId, db, loadTree)) === userId ? "space_admin" : null;
}

/** Everyone who runs this space, built-in first. Assumes the group was checked live. */
export async function listSpaceAdmins(
  orgId: string,
  group: { id: string; name: string },
  db: Queryable = defaultPool,
): Promise<SpaceAdmins> {
  const lead = await treeLead(orgId, group.id, db);
  const { rows: stewards } = await db.query<{ id: string }>(
    `SELECT gs.user_id AS id FROM group_stewards gs
       JOIN group_members gm ON gm.group_id = gs.group_id AND gm.user_id = gs.user_id
       JOIN member m ON m."organizationId" = gs.org_id AND m."userId" = gs.user_id
      WHERE gs.group_id = $1 AND gs.org_id = $2`,
    [group.id, orgId],
  );
  const why = new Map<string, BuiltInReason[]>();
  if (lead) why.set(lead, ["lead"]);
  for (const s of stewards) why.set(s.id, [...(why.get(s.id) ?? []), "steward"]);
  const ids = [...why.keys()];
  const { rows: people } = ids.length
    ? await db.query<{ id: string; name: string; email: string }>(
        `SELECT u.id, u.name, u.email FROM "user" u
           JOIN member m ON m."userId" = u.id AND m."organizationId" = $2
          WHERE u.id = ANY($1::text[])`,
        [ids, orgId],
      )
    : { rows: [] };
  const builtIn = people
    .map((p) => ({ userId: p.id, name: p.name, email: p.email, why: why.get(p.id)! }))
    .sort((a, b) => Number(b.why.includes("lead")) - Number(a.why.includes("lead")) || a.name.localeCompare(b.name));
  const builtInIds = new Set(builtIn.map((b) => b.userId));

  const { rows: added } = await db.query<{
    id: string;
    name: string;
    email: string;
    by_id: string | null;
    by_name: string | null;
    added_at: Date;
  }>(
    `SELECT u.id, u.name, u.email, b.id AS by_id, b.name AS by_name, sa.added_at
       FROM space_admins sa
       JOIN "user" u ON u.id = sa.user_id
       JOIN member m ON m."organizationId" = sa.org_id AND m."userId" = sa.user_id
       LEFT JOIN "user" b ON b.id = sa.added_by
      WHERE sa.group_id = $1 AND sa.org_id = $2
      ORDER BY sa.added_at, u.name, u.id`,
    [group.id, orgId],
  );
  return {
    groupId: group.id,
    groupName: group.name,
    builtIn,
    // Someone who is also built-in is listed once, as built-in.
    added: added
      .filter((r) => !builtInIds.has(r.id))
      .map((r) => ({
        userId: r.id,
        name: r.name,
        email: r.email,
        addedBy: r.by_id ? { userId: r.by_id, name: r.by_name ?? "" } : null,
        addedAt: r.added_at.toISOString(),
      })),
  };
}

export type SpaceAdminChange =
  | { ok: true; changed: boolean }
  | { ok: false; status: 400 | 403 | 404 | 409; code: string; error: string };

/** Resolve a workspace member by user id or email, inside this workspace only. */
export async function resolveMember(orgId: string, who: string, db: Queryable = defaultPool): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT u.id FROM "user" u JOIN member m ON m."userId" = u.id AND m."organizationId" = $1
      WHERE u.id = $2 OR lower(u.email) = lower($2)`,
    [orgId, who],
  );
  return rows.length === 1 ? rows[0].id : null;
}

/**
 * Add `userId` as an admin of the space. Idempotent. Refuses someone not in
 * the workspace and a space already at `MAX_SPACE_ADMINS` added admins. The
 * cap is counted under the group's row lock, so two adds cannot both pass it.
 * The person is held by the per-user lock `revokeMembership` takes, so an add
 * cannot land a row for someone who left in the meantime, and the adder's own
 * right to run the space is checked again under the locks.
 */
export async function addSpaceAdmin(
  orgId: string,
  groupId: string,
  userId: string,
  addedBy: string,
  db: pg.Pool = defaultPool,
): Promise<SpaceAdminChange> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const g = await client.query("SELECT 1 FROM groups WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL FOR UPDATE", [
      groupId,
      orgId,
    ]);
    if (g.rowCount === 0) {
      await client.query("ROLLBACK");
      return { ok: false, status: 404, code: "not_found", error: "Space not found" };
    }
    await lockUsers(client, orgId, [...new Set([userId, addedBy])]);
    if ((await spaceRole(addedBy, orgId, groupId, client)) === null) {
      await client.query("ROLLBACK");
      return { ok: false, status: 403, code: "not_allowed", error: "Only this space's admins can add admins" };
    }
    const m = await client.query(`SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [orgId, userId]);
    if (m.rowCount === 0) {
      await client.query("ROLLBACK");
      return { ok: false, status: 400, code: "not_a_member", error: "That person isn't in this workspace" };
    }
    const { rows: n } = await client.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM space_admins WHERE group_id = $1 AND user_id <> $2",
      [groupId, userId],
    );
    if (Number(n[0].n) >= MAX_SPACE_ADMINS) {
      await client.query("ROLLBACK");
      return { ok: false, status: 409, code: "too_many_admins", error: `A space can have at most ${MAX_SPACE_ADMINS} added admins` };
    }
    const ins = await client.query(
      `INSERT INTO space_admins (group_id, org_id, user_id, added_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (group_id, user_id) DO NOTHING`,
      [groupId, orgId, userId, addedBy],
    );
    await client.query("COMMIT");
    return { ok: true, changed: (ins.rowCount ?? 0) > 0 };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Remove an ADDED admin. A built-in admin (the lead, a steward) has no row to
 * remove and is refused with `built_in_admin`, unless they also hold an added
 * row, which is then removed (they stay an admin through the directory).
 */
export async function removeSpaceAdmin(
  orgId: string,
  group: { id: string; name: string },
  userId: string,
  removedBy: string,
  db: pg.Pool = defaultPool,
): Promise<SpaceAdminChange> {
  // Under the same locks as an add, so a self-add racing this removal waits
  // for it and then finds its adder no longer runs the space.
  const client = await db.connect();
  let deleted = false;
  try {
    await client.query("BEGIN");
    const g = await client.query("SELECT 1 FROM groups WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL FOR UPDATE", [
      group.id,
      orgId,
    ]);
    if (g.rowCount === 0) {
      await client.query("ROLLBACK");
      return { ok: false, status: 404, code: "not_found", error: "Space not found" };
    }
    await lockUsers(client, orgId, [...new Set([userId, removedBy])]);
    if ((await spaceRole(removedBy, orgId, group.id, client)) === null) {
      await client.query("ROLLBACK");
      return { ok: false, status: 403, code: "not_allowed", error: "Only this space's admins can remove admins" };
    }
    const del = await client.query("DELETE FROM space_admins WHERE group_id = $1 AND org_id = $2 AND user_id = $3", [
      group.id,
      orgId,
      userId,
    ]);
    deleted = (del.rowCount ?? 0) > 0;
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  if (deleted) return { ok: true, changed: true };
  const admins = await listSpaceAdmins(orgId, group, db);
  if (admins.builtIn.some((b) => b.userId === userId)) {
    return {
      ok: false,
      status: 400,
      code: "built_in_admin",
      error: "The team's lead and stewards are admins through the directory and Settings › Groups, not here",
    };
  }
  return { ok: true, changed: false };
}
