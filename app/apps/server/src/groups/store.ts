import { randomUUID } from "node:crypto";
import type pg from "pg";
import { pool } from "../db/pool.js";
import { docsForResource, docsForResources } from "../permissions/lookup.js";
import { effectivePermission, isDenied, isLocked, type Permission } from "../permissions/resolver.js";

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

/**
 * Serialize membership writes per (org, user), for the rest of the
 * transaction. The group lock alone is not enough: two moves of the SAME
 * person into two DIFFERENT departments (A→B and A→C) lock different groups,
 * both read "in A" as the prior state, and the second commit deletes the B
 * membership the first had just written — without ever having counted B's
 * docs as candidates, so the person keeps their sockets there. Taking this
 * lock BEFORE the prior read makes the second writer read B. Keys are taken
 * in sorted order, after any group lock and never before one, so two writers
 * cannot wait on each other in a cycle.
 */
export async function lockUsers(client: Queryable, orgId: string, userIds: string[]): Promise<void> {
  for (const u of [...new Set(userIds)].sort()) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`noam-group-user:${orgId}:${u}`]);
  }
}

/**
 * True when the org's identity provider has deactivated this person (SCIM
 * `active:false`). A join code or an invitation must not bring them back: the
 * IdP is the authority on whether they belong, and their kept department
 * memberships would otherwise grant access again the moment a member row
 * exists.
 */
export async function scimDeactivated(orgId: string, userId: string, client: Queryable = pool): Promise<boolean> {
  const { rows } = await client.query<{ active: boolean }>(
    "SELECT active FROM scim_users WHERE org_id = $1 AND user_id = $2",
    [orgId, userId],
  );
  return rows.length > 0 && !rows[0].active;
}

/**
 * A manual rejoin (join code or invitation) starts with no group grants: any
 * group row for this person was written while they were not a member (an IdP
 * resync after an admin removed them), and the admin's removal wins over it
 * until the IdP sends the assignment again. Takes the per-user lock so it
 * serializes with department moves, and deletes in the same table order as
 * `addMembers` (members, then stewards).
 */
export async function clearGroupRowsForRejoin(client: Queryable, orgId: string, userId: string): Promise<void> {
  await lockUsers(client, orgId, [userId]);
  await client.query("DELETE FROM group_members WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
  await client.query("DELETE FROM group_stewards WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
  // An added space admin row written while they were out does not come back with them.
  await client.query("DELETE FROM space_admins WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
}

export interface AccessChangePlan<T> {
  /** Users whose access the write can change (over-including is harmless). */
  users: string[];
  /** Groups the write touches that the users may not be in yet. */
  extraGroupIds?: string[];
  apply: (client: pg.PoolClient) => Promise<T>;
}

/** Attempts for an access change that Postgres picked as a deadlock victim. */
const DEADLOCK_RETRIES = 3;
/** Restarts allowed when the affected users' groups grow past the locked set. */
const LOCK_SET_RESTARTS = 5;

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
  let result!: T;
  let users: string[] = [];
  let candidates: Array<{ docId: string; vaultId: string }> = [];
  let exact = true;
  const prior = new Map<string, Permission>();
  // Groups to lock up front. Every group lock is taken in ONE sorted statement
  // before any user lock, like every other writer, so no writer ever waits for
  // a group row while holding a user lock (which is how two crossing moves, or
  // a move and a group share, used to deadlock).
  let hint: string[] = [];
  let deadlocks = 0;
  for (let restarts = 0; ; ) {
    users = [];
    candidates = [];
    exact = true;
    prior.clear();
    const client = await pool.connect();
    let grow: string[] | null = null;
    try {
      await client.query("BEGIN");
      const locked = new Set([...lockGroupIds, ...hint]);
      await lockGroups(client, [...locked]);
      const p = await plan(client);
      users = [...new Set(p.users)];
      // Every group these users are in (e.g. the department a move LEAVES)
      // must be locked too: a share POST to it takes the same row lock, so it
      // either committed before the snapshot below (its docs are candidates)
      // or waits until this write commits. Read under the user lock, so the
      // set cannot change after; if it reaches a group not locked above,
      // start over with it in the up-front set.
      await lockUsers(client, orgId, users);
      const before = [...new Set([...(await groupsOfUsers(orgId, users, client)), ...(p.extraGroupIds ?? [])])];
      const missing = before.filter((g) => !locked.has(g));
      if (missing.length > 0) {
        await client.query("ROLLBACK");
        grow = missing;
      } else {
        candidates = await docsGrantedToGroups(orgId, before, client);
        exact = users.length * candidates.length <= EXACT_KICK_BUDGET;
        if (exact) {
          // Nothing is written yet, so the transaction still sees the committed
          // state. The resolver MUST run on this transaction's client: on the pool
          // it would need a second connection while this one is held, and enough
          // concurrent writes (more than PG_POOL_MAX) would each hold one and wait
          // forever for another — every SCIM request timing out together.
          for (const u of users) {
            for (const d of candidates) prior.set(`${u}\u0000${d.docId}`, await effectivePermission(u, d.docId, client));
          }
        }
        result = await p.apply(client);
        await client.query("COMMIT");
      }
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      // Nothing committed, so a deadlock victim is safe to run again. With
      // the lock order above it should not happen; this is a backstop.
      if ((err as { code?: string }).code === "40P01" && ++deadlocks < DEADLOCK_RETRIES) {
        console.warn("[groups] access change was a deadlock victim; retrying");
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
    if (!grow) break;
    if (++restarts >= LOCK_SET_RESTARTS) {
      throw new Error("[groups] membership kept changing while locking; giving up");
    }
    hint = [...new Set([...hint, ...grow])];
  }

  const kick = (vaultId: string, docId: string, userId: string) => {
    try {
      if (deps.disconnectUserDoc) deps.disconnectUserDoc(vaultId, docId, userId);
      else deps.disconnectDoc(vaultId, docId);
    } catch (err) {
      console.error("[groups] socket kick failed", { vaultId, docId, userId, err });
    }
  };
  // The write is COMMITTED: from here nothing may skip the kick or the
  // broadcast, because a retry would see no change and never kick again. If
  // the exact comparison fails part-way (the resolver throws, the pool is
  // gone), fail closed — kick every affected user off every candidate doc
  // (an over-kick costs a reconnect, which re-mints against the new state).
  try {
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
  } catch (err) {
    console.error("[groups] post-commit permission check failed; kicking every candidate", err);
    for (const u of users) for (const d of candidates) kick(d.vaultId, d.docId, u);
  }

  if (deps.onAclChanged) {
    // The candidates' vaults first (known without a query), then every
    // collection of the org; a failure of the lookup still leaves those told.
    const told = new Set<string>();
    const tell = (v: string) => {
      if (told.has(v)) return;
      told.add(v);
      try {
        deps.onAclChanged!(v);
      } catch (err) {
        console.error("[groups] acl-changed broadcast failed", { vaultId: v, err });
      }
    };
    for (const d of candidates) tell(d.vaultId);
    try {
      const { rows } = await pool.query<{ id: string }>("SELECT id FROM vaults WHERE organization_id = $1", [orgId]);
      for (const v of rows) tell(v.id);
    } catch (err) {
      console.error("[groups] listing the org's vaults for acl-changed failed", err);
    }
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
      // Stewardship belongs to the department, not the person: leaving it
      // (here, by moving) ends it in the same transaction.
      await client.query(
        "DELETE FROM group_stewards WHERE org_id = $1 AND user_id = $2 AND group_id <> $3",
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
  await client.query("DELETE FROM group_stewards WHERE group_id = $1 AND user_id = ANY($2::text[])", [
    group.id,
    userIds,
  ]);
  await client.query("UPDATE groups SET updated_at = now() WHERE id = $1", [group.id]);
}

/**
 * Make `userIds` the group's members. Only `toAdd` (the users this write
 * changes, which the caller locked and compares) are inserted: a member kept
 * from the caller's snapshot who has since left (a concurrent move into another
 * department committed meanwhile) is NOT put back, because re-adding them
 * would pull them out of that department without locking or kicking them.
 */
export async function replaceMembers(
  client: Queryable,
  group: GroupRow,
  userIds: string[],
  toAdd: string[] = userIds,
): Promise<void> {
  await client.query("DELETE FROM group_members WHERE group_id = $1 AND NOT (user_id = ANY($2::text[]))", [
    group.id,
    userIds,
  ]);
  await client.query("DELETE FROM group_stewards WHERE group_id = $1 AND NOT (user_id = ANY($2::text[]))", [
    group.id,
    userIds,
  ]);
  const keep = new Set(userIds);
  await addMembers(client, group, toAdd.filter((u) => keep.has(u)));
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

/**
 * Replace a department's stewards. Every steward must be a current member of
 * THAT department (checked under the caller's transaction): stewardship is a
 * department role, and {@link stewardCapFor} re-checks the membership on
 * every use as well. Returns the ids that are not members (nothing written).
 */
export async function setStewards(client: Queryable, group: GroupRow, userIds: string[]): Promise<string[]> {
  const ids = [...new Set(userIds)];
  // FOR SHARE holds each membership row until commit, so a concurrent move
  // out of this department (which deletes the row, and this department's
  // steward rows with it) either finishes first and is seen here, or waits
  // and then removes the steward row this call writes.
  const { rows } = await client.query<{ user_id: string }>(
    "SELECT user_id FROM group_members WHERE group_id = $1 AND user_id = ANY($2::text[]) FOR SHARE",
    [group.id, ids],
  );
  const inGroup = new Set(rows.map((r) => r.user_id));
  const outsiders = ids.filter((u) => !inGroup.has(u));
  if (outsiders.length) return outsiders;
  await client.query("DELETE FROM group_stewards WHERE group_id = $1", [group.id]);
  for (const u of new Set(userIds)) {
    await client.query(
      `INSERT INTO group_stewards (group_id, org_id, user_id) VALUES ($1, $2, $3)`,
      [group.id, group.org_id, u],
    );
  }
  return [];
}

/**
 * The steward rule. `userId` may manage shares on a folder/file only as a
 * steward of a live department they are STILL A MEMBER OF, which holds a
 * view/edit grant on it — the resource itself or any ancestor folder — and
 * only up to what that grant is actually worth there. The return value is the
 * cap (`none` = not a steward here). Never the vault-wide posture.
 *
 * "Actually worth" follows the resolver's treatment of a group grant:
 *   - an item set Private (org `denied` on it or an ancestor) drops every
 *     group grant, so a steward manages nothing there — an admin's Private
 *     is not something a steward can share around;
 *   - a per-user deny on the steward is the same `none`;
 *   - a lock (org-wide, or on the steward) caps the grant at view.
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
       JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = st.user_id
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
  const raw: Permission = rows.some((r) => r.permission === "edit") ? "edit" : rows.length ? "view" : "none";
  if (raw === "none") return "none";
  if (await isDenied(db, "org", organizationId, docId, folderIds)) return "none";
  if (await isDenied(db, "user", userId, docId, folderIds)) return "none";
  if (await isLocked(db, userId, docId, folderIds)) return "view";
  return raw;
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
