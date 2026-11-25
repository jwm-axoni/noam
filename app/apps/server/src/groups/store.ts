import { randomUUID } from "node:crypto";
import type pg from "pg";
import { pool } from "../db/pool.js";
import { docsForResource, docsForResources } from "../permissions/lookup.js";
import { effectivePermission, type Permission } from "../permissions/resolver.js";

/**
 * Groups and departments (migration 030). Every write that can change what a
 * user may read goes through {@link withAccessChange}, which is the group
 * counterpart of the share routes' narrowing-only kick:
 *
 *   1. before the write, resolve each affected user's permission on every doc
 *      a group of theirs is granted (the only docs a membership change can
 *      take away — a group grant only ever adds);
 *   2. apply the write in one transaction;
 *   3. resolve again, and close THAT user's live sockets on every doc whose
 *      rank dropped (edit→view, or →none). A widening kicks nobody;
 *   4. broadcast `acl-changed` for every collection of the org, so the vault
 *      channel re-resolves each subscriber's readable set (and a widening
 *      arrives as well as a narrowing).
 *
 * Nothing is cached: the resolver re-reads `group_members` on every call, so
 * the next sync-token mint, MCP call, blob read or graph fetch already sees
 * the new answer once step 2 commits.
 */

type Queryable = Pick<pg.Pool, "query">;

export type GroupKind = "group" | "department";

export interface GroupRow {
  id: string;
  org_id: string;
  name: string;
  kind: GroupKind;
  external_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface AccessChangeDeps {
  /** Close every live socket on a doc (the share routes' instant kill). */
  disconnectDoc: (vaultId: string, docId: string) => void;
  /**
   * Close only ONE user's sockets on a doc. Preferred when wired: a teammate
   * who keeps access has no reason to reconnect. Falls back to
   * `disconnectDoc` (their client simply reconnects and re-mints).
   */
  disconnectUserDoc?: (vaultId: string, docId: string, userId: string) => void;
  onAclChanged?: (vaultId: string) => void;
}

const RANK: Record<Permission, number> = { none: 0, view: 1, edit: 2 };

/**
 * Above this many (user, doc) resolutions the exact before/after comparison
 * is skipped and every candidate doc is kicked for the affected users instead:
 * an over-kick costs a reconnect, an under-kick leaks access, and a SCIM
 * request must not run tens of thousands of resolver queries.
 */
export const EXACT_KICK_BUDGET = 2000;

/** Docs any of these groups is granted (view/edit, any resource type). */
async function docsGrantedToGroups(
  orgId: string,
  groupIds: string[],
  db: Queryable,
): Promise<Array<{ docId: string; vaultId: string }>> {
  if (groupIds.length === 0) return [];
  const { rows } = await db.query<{ resource_type: "folder" | "file" | "vault"; resource_id: string }>(
    `SELECT DISTINCT resource_type, resource_id FROM shares
      WHERE principal_type = 'group' AND principal_id = ANY($1::text[])
        AND org_id = $2 AND permission IN ('view', 'edit')`,
    [groupIds, orgId],
  );
  if (rows.some((r) => r.resource_type === "vault")) return docsForResource("vault", orgId, db);
  return docsForResources(
    rows.map((r) => ({ resourceType: r.resource_type as "folder" | "file", resourceId: r.resource_id })),
    db,
  );
}

async function groupsOfUsers(orgId: string, userIds: string[], db: Queryable): Promise<string[]> {
  if (userIds.length === 0) return [];
  const { rows } = await db.query<{ group_id: string }>(
    `SELECT DISTINCT gm.group_id FROM group_members gm
      WHERE gm.org_id = $1 AND gm.user_id = ANY($2::text[])`,
    [orgId, userIds],
  );
  return rows.map((r) => r.group_id);
}

/**
 * Lock group rows for the rest of the transaction. Every membership write and
 * every group delete takes this lock FIRST and reads the group's members only
 * after it, so a delete can never miss a member that a concurrent PATCH added
 * between its snapshot and its delete (the delete waits, then sees them).
 * Ordered by id so two writers locking several groups cannot deadlock.
 */
export async function lockGroups(client: Queryable, groupIds: string[]): Promise<void> {
  if (groupIds.length === 0) return;
  await client.query("SELECT id FROM groups WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE", [groupIds]);
}

export interface AccessChangePlan<T> {
  /** Users whose access the write can change (over-including is harmless). */
  users: string[];
  /** Groups the write touches that the users may not be in yet. */
  extraGroupIds?: string[];
  apply: (client: pg.PoolClient) => Promise<T>;
}

/**
 * Run a membership write with the narrowing-only kick (see the module
 * comment). Inside one transaction: lock `lockGroupIds`, let `plan` read the
 * current state UNDER the lock and decide who is affected, resolve those users'
 * prior permissions, apply, commit; then kick and broadcast.
 */
export async function withAccessChange<T>(
  deps: AccessChangeDeps,
  orgId: string,
  lockGroupIds: string[],
  plan: (client: pg.PoolClient) => Promise<AccessChangePlan<T>>,
): Promise<T> {
  const client = await pool.connect();
  let result: T;
  let users: string[] = [];
  let candidates: Array<{ docId: string; vaultId: string }> = [];
  let exact = true;
  const prior = new Map<string, Permission>();
  try {
    await client.query("BEGIN");
    await lockGroups(client, lockGroupIds);
    const p = await plan(client);
    users = [...new Set(p.users)];
    const before = [...new Set([...(await groupsOfUsers(orgId, users, client)), ...(p.extraGroupIds ?? [])])];
    candidates = await docsGrantedToGroups(orgId, before, client);
    exact = users.length * candidates.length <= EXACT_KICK_BUDGET;
    if (exact) {
      // Nothing is written yet, so the transaction still sees the committed
      // state; resolving on the pool keeps the resolver's own queries simple.
      for (const u of users) {
        for (const d of candidates) prior.set(`${u}\u0000${d.docId}`, await effectivePermission(u, d.docId));
      }
    }
    result = await p.apply(client);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const kick = (vaultId: string, docId: string, userId: string) => {
    if (deps.disconnectUserDoc) deps.disconnectUserDoc(vaultId, docId, userId);
    else deps.disconnectDoc(vaultId, docId);
  };
  for (const u of users) {
    for (const d of candidates) {
      if (!exact) {
        kick(d.vaultId, d.docId, u);
        continue;
      }
      const was = prior.get(`${u}\u0000${d.docId}`) ?? "none";
      if (was === "none") continue;
      const now = await effectivePermission(u, d.docId);
      if (RANK[now] < RANK[was]) kick(d.vaultId, d.docId, u);
    }
  }

  if (deps.onAclChanged) {
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM vaults WHERE organization_id = $1",
      [orgId],
    );
    for (const v of rows) deps.onAclChanged(v.id);
  }
  return result;
}

// ── reads ────────────────────────────────────────────────────────────────────

const GROUP_COLS = "id, org_id, name, kind, external_id, created_at, updated_at";

export async function getGroup(orgId: string, groupId: string, db: Queryable = pool): Promise<GroupRow | null> {
  const { rows } = await db.query<GroupRow>(
    `SELECT ${GROUP_COLS} FROM groups WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL`,
    [groupId, orgId],
  );
  return rows[0] ?? null;
}

export async function listGroups(
  orgId: string,
  filter: { name?: string; externalId?: string } = {},
  db: Queryable = pool,
): Promise<GroupRow[]> {
  const { rows } = await db.query<GroupRow>(
    `SELECT ${GROUP_COLS} FROM groups
      WHERE org_id = $1 AND deleted_at IS NULL
        AND ($2::text IS NULL OR lower(name) = lower($2))
        AND ($3::text IS NULL OR external_id = $3)
      ORDER BY created_at, id`,
    [orgId, filter.name ?? null, filter.externalId ?? null],
  );
  return rows;
}

export async function groupMembers(
  groupId: string,
  db: Queryable = pool,
): Promise<Array<{ user_id: string; name: string | null; email: string }>> {
  const { rows } = await db.query<{ user_id: string; name: string | null; email: string }>(
    `SELECT gm.user_id, u.name, u.email FROM group_members gm
       JOIN "user" u ON u.id = gm.user_id
      WHERE gm.group_id = $1 ORDER BY u.email`,
    [groupId],
  );
  return rows;
}

export async function groupStewards(groupId: string, db: Queryable = pool): Promise<string[]> {
  const { rows } = await db.query<{ user_id: string }>(
    "SELECT user_id FROM group_stewards WHERE group_id = $1 ORDER BY user_id",
    [groupId],
  );
  return rows.map((r) => r.user_id);
}

/**
 * Of `userIds`, the ones that may be put in a group of this org: current
 * members, or users the org's SCIM client provisioned (an inactive SCIM user
 * keeps their groups for when they come back; the grants stay inert while the
 * `member` row is gone, because group grants are membership-gated).
 */
export async function unknownUsers(orgId: string, userIds: string[], db: Queryable = pool): Promise<string[]> {
  if (userIds.length === 0) return [];
  const { rows } = await db.query<{ u: string }>(
    `SELECT t.u FROM unnest($2::text[]) AS t(u)
      WHERE NOT EXISTS (SELECT 1 FROM member m WHERE m."organizationId" = $1 AND m."userId" = t.u)
        AND NOT EXISTS (SELECT 1 FROM scim_users s WHERE s.org_id = $1 AND s.user_id = t.u)`,
    [orgId, userIds],
  );
  return rows.map((r) => r.u);
}

// ── writes (each takes the transaction client from withAccessChange) ─────────

export async function insertGroup(
  client: Queryable,
  orgId: string,
  input: { name: string; kind: GroupKind; externalId?: string | null },
): Promise<GroupRow> {
  const { rows } = await client.query<GroupRow>(
    `INSERT INTO groups (id, org_id, name, kind, external_id)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING ${GROUP_COLS}`,
    [randomUUID(), orgId, input.name, input.kind, input.externalId ?? null],
  );
  return rows[0];
}

export async function updateGroupFields(
  client: Queryable,
  group: GroupRow,
  fields: { name?: string; externalId?: string | null },
): Promise<void> {
  await client.query(
    `UPDATE groups SET name = COALESCE($2, name),
            external_id = CASE WHEN $4 THEN $3 ELSE external_id END,
            updated_at = now()
      WHERE id = $1`,
    [group.id, fields.name ?? null, fields.externalId ?? null, fields.externalId !== undefined],
  );
}

/**
 * Add users to a group. Joining a department LEAVES the user's previous
 * department in the same transaction: the one-department rule is enforced by
 * a unique index, and an IdP sends "add to HR" and "remove from Sales" as two
 * independent requests in no guaranteed order — refusing the add would wedge
 * provisioning, while moving is what the IdP meant.
 */
export async function addMembers(client: Queryable, group: GroupRow, userIds: string[]): Promise<void> {
  for (const u of new Set(userIds)) {
    if (group.kind === "department") {
      await client.query(
        `DELETE FROM group_members
          WHERE org_id = $1 AND user_id = $2 AND kind = 'department' AND group_id <> $3`,
        [group.org_id, u, group.id],
      );
    }
    await client.query(
      `INSERT INTO group_members (group_id, org_id, kind, user_id) VALUES ($1, $2, $3, $4)
       ON CONFLICT (group_id, user_id) DO NOTHING`,
      [group.id, group.org_id, group.kind, u],
    );
  }
  await client.query("UPDATE groups SET updated_at = now() WHERE id = $1", [group.id]);
}

export async function removeMembers(client: Queryable, group: GroupRow, userIds: string[]): Promise<void> {
  await client.query("DELETE FROM group_members WHERE group_id = $1 AND user_id = ANY($2::text[])", [
    group.id,
    userIds,
  ]);
  await client.query("UPDATE groups SET updated_at = now() WHERE id = $1", [group.id]);
}

export async function replaceMembers(client: Queryable, group: GroupRow, userIds: string[]): Promise<void> {
  await client.query("DELETE FROM group_members WHERE group_id = $1 AND NOT (user_id = ANY($2::text[]))", [
    group.id,
    userIds,
  ]);
  await addMembers(client, group, userIds);
}

/**
 * Soft-delete a group: memberships, stewards and every share naming it go in
 * the same transaction, so no grant can outlive it.
 */
export async function deleteGroupRows(client: Queryable, group: GroupRow): Promise<void> {
  await client.query("DELETE FROM group_members WHERE group_id = $1", [group.id]);
  await client.query("DELETE FROM group_stewards WHERE group_id = $1", [group.id]);
  await client.query("DELETE FROM shares WHERE principal_type = 'group' AND principal_id = $1", [group.id]);
  await client.query(
    "UPDATE groups SET deleted_at = now(), updated_at = now(), external_id = NULL WHERE id = $1",
    [group.id],
  );
}

export async function setStewards(client: Queryable, group: GroupRow, userIds: string[]): Promise<void> {
  await client.query("DELETE FROM group_stewards WHERE group_id = $1", [group.id]);
  for (const u of new Set(userIds)) {
    await client.query(
      `INSERT INTO group_stewards (group_id, org_id, user_id) VALUES ($1, $2, $3)`,
      [group.id, group.org_id, u],
    );
  }
}

/**
 * The steward rule. `userId` may manage shares on a folder/file only as a
 * steward of a live department that holds a view/edit grant on it — the
 * resource itself or any ancestor folder — and only up to that grant: the
 * return value is the highest such department permission (`none` = not a
 * steward here). Never the vault-wide posture.
 *
 * The steward must still be a member of the org: a deactivated steward
 * manages nothing.
 */
export async function stewardCapFor(
  userId: string,
  organizationId: string,
  docId: string | null,
  folderIds: string[],
  db: Queryable = pool,
): Promise<Permission> {
  const { rows } = await db.query<{ permission: string }>(
    `SELECT s.permission FROM group_stewards st
       JOIN groups g ON g.id = st.group_id AND g.deleted_at IS NULL AND g.kind = 'department'
       JOIN shares s ON s.principal_type = 'group' AND s.principal_id = g.id
                    AND s.permission IN ('view', 'edit')
      WHERE st.user_id = $1 AND g.org_id = $2
        AND EXISTS (SELECT 1 FROM member m WHERE m."organizationId" = $2 AND m."userId" = $1)
        AND (
          ($3::text IS NOT NULL AND s.resource_type = 'file' AND s.resource_id = $3)
          OR (s.resource_type = 'folder' AND s.resource_id = ANY($4::text[]))
        )`,
    [userId, organizationId, docId, folderIds],
  );
  return rows.some((r) => r.permission === "edit") ? "edit" : rows.length ? "view" : "none";
}

export async function isStewardFor(
  userId: string,
  organizationId: string,
  docId: string | null,
  folderIds: string[],
  db: Queryable = pool,
): Promise<boolean> {
  return (await stewardCapFor(userId, organizationId, docId, folderIds, db)) !== "none";
}
