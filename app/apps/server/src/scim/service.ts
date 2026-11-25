import { randomUUID } from "node:crypto";
import type pg from "pg";
import { pool } from "../db/pool.js";
import { canAddMember } from "../billing/entitlements.js";
import { revokeMembership } from "../http/routes/orgs.js";
import {
  addMembers,
  deleteGroupRows,
  getGroup,
  groupMembers,
  insertGroup,
  listGroups,
  removeMembers,
  replaceMembers,
  unknownUsers,
  updateGroupFields,
  withAccessChange,
  type AccessChangeDeps,
  type GroupKind,
  type GroupRow,
} from "../groups/store.js";

/** The SCIM Users collection path; kept as one constant so routes, `location` and `$ref` agree. */
export const USERS = "/Users";

/**
 * SCIM 2.0 resources (RFC 7643) over Noam's tables, for one org at a time.
 * The HTTP shell is `http/routes/scim.ts`; everything that changes access
 * lives here so it can be tested and reasoned about without HTTP.
 *
 * - A SCIM **User** is a Noam `user` row seen through this org's
 *   `scim_users` row. Its SCIM `id` is the Noam user id.
 * - A SCIM **Group** is a `groups` row. Whether it is a department is the
 *   Noam extension attribute `kind` under {@link NOAM_GROUP_EXT}
 *   (`"department"` | `"group"`, default `"group"`), fixed at creation.
 * - `active: false` (or DELETE) removes the `member` row through the same
 *   `revokeMembership` an admin removal uses (live doc sockets closed, vault
 *   channel re-resolved, per-user shares purged), then signs the user out
 *   everywhere (session rows deleted) and deletes their MCP tokens in this
 *   org, user and agent alike — a token whose user is no longer a member is
 *   already refused on its next call (`verifyMcpToken`), and deleting it means
 *   a reactivation cannot bring it back.
 */

export const SCIM_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
export const SCIM_GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
export const SCIM_LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
export const SCIM_PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
export const SCIM_ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";
/** Noam's Group extension: `{ kind: "department" | "group" }`. */
export const NOAM_GROUP_EXT = "urn:noam:params:scim:schemas:extension:2.0:Group";

export class ScimError extends Error {
  constructor(
    public status: number,
    detail: string,
    public scimType?: string,
  ) {
    super(detail);
  }
}

export interface ScimDeps extends AccessChangeDeps {
  onAclChanged: (vaultId: string) => void;
}

type Json = Record<string, unknown>;

// ── filters ───────────────────────────────────────────────────────────────────

/**
 * The filter subset IdPs actually send for lookups: `<attr> eq "<value>"`.
 * Anything else is a 400 `invalidFilter`, never an unfiltered list (an IdP
 * that thinks it asked "does this user exist?" must not get everyone back).
 */
export function parseEqFilter(filter: string | undefined, allowed: string[]): { attr: string; value: string } | null {
  if (filter === undefined || filter.trim() === "") return null;
  const m = /^\s*([A-Za-z][\w.]*)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(filter);
  const attr = m ? allowed.find((a) => a.toLowerCase() === m[1].toLowerCase()) : undefined;
  if (!m || !attr) throw new ScimError(400, `Unsupported filter: ${filter}`, "invalidFilter");
  return { attr, value: m[2].replace(/\\(.)/g, "$1") };
}

function bool(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  // Some IdPs send PATCH values as strings ("False").
  if (typeof v === "string" && /^(true|false)$/i.test(v)) return v.toLowerCase() === "true";
  return undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

// ── users ─────────────────────────────────────────────────────────────────────

interface ScimUserRow {
  user_id: string;
  user_name: string;
  external_id: string | null;
  active: boolean;
  name: string | null;
  email: string;
  created_at: Date;
  updated_at: Date;
}

const USER_SELECT = `SELECT s.user_id, s.user_name, s.external_id, s.active, u.name, u.email,
                            s.created_at, s.updated_at
                       FROM scim_users s JOIN "user" u ON u.id = s.user_id`;

async function readUser(orgId: string, userId: string, db: Pick<pg.Pool, "query"> = pool): Promise<ScimUserRow | null> {
  const { rows } = await db.query<ScimUserRow>(`${USER_SELECT} WHERE s.org_id = $1 AND s.user_id = $2`, [
    orgId,
    userId,
  ]);
  return rows[0] ?? null;
}

async function userResource(orgId: string, row: ScimUserRow): Promise<Json> {
  const { rows: groups } = await pool.query<{ id: string; name: string }>(
    `SELECT g.id, g.name FROM group_members gm JOIN groups g ON g.id = gm.group_id
      WHERE gm.org_id = $1 AND gm.user_id = $2 AND g.deleted_at IS NULL ORDER BY g.name`,
    [orgId, row.user_id],
  );
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: row.user_id,
    externalId: row.external_id ?? undefined,
    userName: row.user_name,
    displayName: row.name ?? undefined,
    emails: [{ value: row.email, primary: true }],
    active: row.active,
    groups: groups.map((g) => ({ value: g.id, display: g.name })),
    meta: {
      resourceType: "User",
      created: new Date(row.created_at).toISOString(),
      lastModified: new Date(row.updated_at).toISOString(),
      location: `/scim/v2${USERS}/${row.user_id}`,
    },
  };
}

export async function listUsers(
  orgId: string,
  filter: string | undefined,
  startIndex: number,
  count: number,
): Promise<Json> {
  const f = parseEqFilter(filter, ["userName", "externalId"]);
  const where =
    f?.attr === "userName"
      ? "AND lower(s.user_name) = lower($2)"
      : f?.attr === "externalId"
        ? "AND s.external_id = $2"
        : "AND $2::text IS NULL";
  const params = [orgId, f?.value ?? null];
  const { rows: total } = await pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM scim_users s WHERE s.org_id = $1 ${where}`,
    params,
  );
  const { rows } = await pool.query<ScimUserRow>(
    `${USER_SELECT} WHERE s.org_id = $1 ${where} ORDER BY s.created_at, s.user_id OFFSET $3 LIMIT $4`,
    [...params, startIndex - 1, count],
  );
  return {
    schemas: [SCIM_LIST_SCHEMA],
    totalResults: Number(total[0].n),
    startIndex,
    itemsPerPage: rows.length,
    Resources: await Promise.all(rows.map((r) => userResource(orgId, r))),
  };
}

export async function getUser(orgId: string, userId: string): Promise<Json> {
  const row = await readUser(orgId, userId);
  if (!row) throw new ScimError(404, "User not found");
  return userResource(orgId, row);
}

function displayNameOf(body: Json): string | undefined {
  const name = body.name as Json | undefined;
  return (
    str(body.displayName) ??
    str(name?.formatted) ??
    (str([name?.givenName, name?.familyName].filter((x) => typeof x === "string").join(" ")) || undefined)
  );
}

function emailOf(body: Json): string | undefined {
  const emails = Array.isArray(body.emails) ? (body.emails as Json[]) : [];
  const primary = emails.find((e) => e.primary === true) ?? emails[0];
  const candidate = str(primary?.value) ?? str(body.userName);
  return candidate && candidate.includes("@") ? candidate.toLowerCase() : undefined;
}

async function addMemberRow(orgId: string, userId: string, client: Pick<pg.Pool, "query">): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`,
    [orgId, userId],
  );
  if (rows[0]) return false;
  const seat = await canAddMember(orgId);
  if (!seat.allowed) throw new ScimError(403, `member_limit_reached (limit ${seat.limit})`);
  await client.query(
    `INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
     VALUES ($1, $2, $3, 'member', now())`,
    [randomUUID(), orgId, userId],
  );
  return true;
}

async function broadcastOrg(deps: ScimDeps, orgId: string): Promise<void> {
  const { rows } = await pool.query<{ id: string }>("SELECT id FROM vaults WHERE organization_id = $1", [orgId]);
  for (const v of rows) deps.onAclChanged(v.id);
}

function uniqueViolation(err: unknown): boolean {
  return (err as { code?: string }).code === "23505";
}

export async function createUser(deps: ScimDeps, orgId: string, body: Json): Promise<Json> {
  const userName = str(body.userName);
  if (!userName) throw new ScimError(400, "userName is required", "invalidValue");
  const email = emailOf(body);
  if (!email) throw new ScimError(400, "an email (emails[].value or an email userName) is required", "invalidValue");
  const active = bool(body.active) ?? true;
  const externalId = str(body.externalId) ?? null;

  const client = await pool.connect();
  let userId: string;
  try {
    await client.query("BEGIN");
    const { rows: existing } = await client.query<{ id: string }>(
      `SELECT id FROM "user" WHERE lower(email) = $1 LIMIT 1`,
      [email],
    );
    userId = existing[0]?.id ?? randomUUID();
    if (!existing[0]) {
      // No password and no account row: a provisioned person signs in through
      // the IdP (a later unit) or sets a password through the reset flow,
      // which proves control of this address.
      await client.query(
        `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, true, now(), now())`,
        [userId, displayNameOf(body) ?? email.split("@")[0], email],
      );
    }
    await client.query(
      `INSERT INTO scim_users (org_id, user_id, user_name, external_id, active) VALUES ($1, $2, $3, $4, $5)`,
      [orgId, userId, userName, externalId, active],
    );
    if (active) await addMemberRow(orgId, userId, client);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if (uniqueViolation(err)) throw new ScimError(409, "User already exists", "uniqueness");
    throw err;
  } finally {
    client.release();
  }
  if (active) await broadcastOrg(deps, orgId);
  return getUser(orgId, userId);
}

/**
 * Flip `active`. Deactivation is the security-relevant direction and is
 * written to fail closed: membership goes first (which alone makes every
 * gate refuse), then sessions and tokens.
 */
async function setActive(deps: ScimDeps, orgId: string, userId: string, active: boolean): Promise<void> {
  if (!active) {
    const { rows } = await pool.query<{ role: string }>(
      `SELECT role FROM member WHERE "organizationId" = $1 AND "userId" = $2`,
      [orgId, userId],
    );
    if (rows[0]?.role === "owner") {
      throw new ScimError(400, "The vault owner cannot be deactivated through SCIM", "mutability");
    }
    if (rows[0]) await revokeMembership(deps, orgId, userId);
    await pool.query(`DELETE FROM session WHERE "userId" = $1`, [userId]);
    await pool.query("DELETE FROM mcp_tokens WHERE user_id = $1 AND organization_id = $2", [userId, orgId]);
    await pool.query("UPDATE scim_users SET active = false, updated_at = now() WHERE org_id = $1 AND user_id = $2", [
      orgId,
      userId,
    ]);
    return;
  }
  const added = await addMemberRow(orgId, userId, pool);
  await pool.query("UPDATE scim_users SET active = true, updated_at = now() WHERE org_id = $1 AND user_id = $2", [
    orgId,
    userId,
  ]);
  if (added) await broadcastOrg(deps, orgId);
}

interface UserPatch {
  userName?: string;
  externalId?: string | null;
  displayName?: string;
  active?: boolean;
}

async function applyUserPatch(deps: ScimDeps, orgId: string, row: ScimUserRow, p: UserPatch): Promise<void> {
  try {
    if (p.userName !== undefined || p.externalId !== undefined) {
      await pool.query(
        `UPDATE scim_users SET user_name = COALESCE($3, user_name),
                external_id = CASE WHEN $5 THEN $4 ELSE external_id END, updated_at = now()
          WHERE org_id = $1 AND user_id = $2`,
        [orgId, row.user_id, p.userName ?? null, p.externalId ?? null, p.externalId !== undefined],
      );
    }
  } catch (err) {
    if (uniqueViolation(err)) throw new ScimError(409, "userName or externalId already in use", "uniqueness");
    throw err;
  }
  if (p.displayName !== undefined) {
    await pool.query(`UPDATE "user" SET name = $2, "updatedAt" = now() WHERE id = $1`, [row.user_id, p.displayName]);
  }
  if (p.active !== undefined && p.active !== row.active) await setActive(deps, orgId, row.user_id, p.active);
}

export async function replaceUser(deps: ScimDeps, orgId: string, userId: string, body: Json): Promise<Json> {
  const row = await readUser(orgId, userId);
  if (!row) throw new ScimError(404, "User not found");
  const userName = str(body.userName);
  if (!userName) throw new ScimError(400, "userName is required", "invalidValue");
  await applyUserPatch(deps, orgId, row, {
    userName,
    externalId: str(body.externalId) ?? null,
    displayName: displayNameOf(body),
    active: bool(body.active) ?? true,
  });
  return getUser(orgId, userId);
}

function readUserAttrs(target: Json, out: UserPatch, op: string): void {
  for (const [k, v] of Object.entries(target)) {
    const key = k.toLowerCase();
    if (key === "active") {
      const b = bool(v);
      if (b === undefined) throw new ScimError(400, "active must be a boolean", "invalidValue");
      out.active = b;
    } else if (key === "username") {
      const s = str(v);
      if (!s) throw new ScimError(400, "userName must be a non-empty string", "invalidValue");
      out.userName = s;
    } else if (key === "externalid") {
      out.externalId = op === "remove" ? null : (str(v) ?? null);
    } else if (key === "displayname") {
      const s = str(v);
      if (s) out.displayName = s;
    }
    // Other attributes (title, name.*, phoneNumbers, enterprise extension…)
    // are accepted and ignored: Noam stores none of them, and refusing them
    // would make every mainstream IdP's routine PATCH fail.
  }
}

export async function patchUser(deps: ScimDeps, orgId: string, userId: string, body: Json): Promise<Json> {
  const row = await readUser(orgId, userId);
  if (!row) throw new ScimError(404, "User not found");
  const ops = Array.isArray(body.Operations) ? (body.Operations as Json[]) : null;
  if (!ops) throw new ScimError(400, "Operations is required", "invalidSyntax");
  const patch: UserPatch = {};
  for (const o of ops) {
    const op = String(o.op ?? "").toLowerCase();
    if (op !== "add" && op !== "replace" && op !== "remove") {
      throw new ScimError(400, `Unsupported op: ${String(o.op)}`, "invalidSyntax");
    }
    const path = str(o.path);
    if (path) readUserAttrs({ [path]: o.value }, patch, op);
    else if (o.value && typeof o.value === "object") readUserAttrs(o.value as Json, patch, op);
    else throw new ScimError(400, "a PATCH operation without a path needs an object value", "invalidSyntax");
  }
  await applyUserPatch(deps, orgId, row, patch);
  return getUser(orgId, userId);
}

/**
 * DELETE: deactivate (exactly as `active: false`), then forget this org's
 * SCIM view of the user and their group memberships here. The Noam `user`
 * row stays — it may belong to other orgs and owns authored notes.
 */
export async function deleteUser(deps: ScimDeps, orgId: string, userId: string): Promise<void> {
  const row = await readUser(orgId, userId);
  if (!row) throw new ScimError(404, "User not found");
  await setActive(deps, orgId, userId, false);
  await pool.query("DELETE FROM group_members WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
  await pool.query("DELETE FROM scim_users WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
}

// ── groups ────────────────────────────────────────────────────────────────────

async function groupResource(g: GroupRow): Promise<Json> {
  const members = await groupMembers(g.id);
  return {
    schemas: [SCIM_GROUP_SCHEMA, NOAM_GROUP_EXT],
    id: g.id,
    externalId: g.external_id ?? undefined,
    displayName: g.name,
    members: members.map((m) => ({ value: m.user_id, display: m.email, $ref: `/scim/v2${USERS}/${m.user_id}` })),
    [NOAM_GROUP_EXT]: { kind: g.kind },
    meta: {
      resourceType: "Group",
      created: new Date(g.created_at).toISOString(),
      lastModified: new Date(g.updated_at).toISOString(),
      location: `/scim/v2/Groups/${g.id}`,
    },
  };
}

async function requireGroup(orgId: string, groupId: string): Promise<GroupRow> {
  const g = await getGroup(orgId, groupId);
  if (!g) throw new ScimError(404, "Group not found");
  return g;
}

export async function listGroupResources(
  orgId: string,
  filter: string | undefined,
  startIndex: number,
  count: number,
): Promise<Json> {
  const f = parseEqFilter(filter, ["displayName", "externalId"]);
  const all = await listGroups(orgId, {
    name: f?.attr === "displayName" ? f.value : undefined,
    externalId: f?.attr === "externalId" ? f.value : undefined,
  });
  const page = all.slice(startIndex - 1, startIndex - 1 + count);
  return {
    schemas: [SCIM_LIST_SCHEMA],
    totalResults: all.length,
    startIndex,
    itemsPerPage: page.length,
    Resources: await Promise.all(page.map(groupResource)),
  };
}

export async function getGroupResource(orgId: string, groupId: string): Promise<Json> {
  return groupResource(await requireGroup(orgId, groupId));
}

function kindOf(body: Json): GroupKind | undefined {
  const ext = body[NOAM_GROUP_EXT] as Json | undefined;
  const k = ext?.kind;
  if (k === undefined) return undefined;
  if (k !== "department" && k !== "group") {
    throw new ScimError(400, `${NOAM_GROUP_EXT}:kind must be "department" or "group"`, "invalidValue");
  }
  return k;
}

function memberIds(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map((m) => {
    const id = str((m as Json)?.value);
    if (!id) throw new ScimError(400, "each member needs a value", "invalidValue");
    return id;
  });
}

async function requireKnownUsers(orgId: string, ids: string[]): Promise<void> {
  const unknown = await unknownUsers(orgId, ids);
  if (unknown.length) throw new ScimError(400, `Unknown member(s): ${unknown.join(", ")}`, "invalidValue");
}

export async function createGroup(deps: ScimDeps, orgId: string, body: Json): Promise<Json> {
  const name = str(body.displayName);
  if (!name) throw new ScimError(400, "displayName is required", "invalidValue");
  const members = memberIds(body.members);
  await requireKnownUsers(orgId, members);
  try {
    const g = await withAccessChange(deps, orgId, members, async (client) => {
      const created = await insertGroup(client, orgId, {
        name,
        kind: kindOf(body) ?? "group",
        externalId: str(body.externalId) ?? null,
      });
      await addMembers(client, created, members);
      return created;
    });
    return groupResource(g);
  } catch (err) {
    if (uniqueViolation(err)) throw new ScimError(409, "A group with that name or externalId exists", "uniqueness");
    throw err;
  }
}

export async function replaceGroup(deps: ScimDeps, orgId: string, groupId: string, body: Json): Promise<Json> {
  const g = await requireGroup(orgId, groupId);
  const name = str(body.displayName);
  if (!name) throw new ScimError(400, "displayName is required", "invalidValue");
  const kind = kindOf(body);
  if (kind && kind !== g.kind) throw new ScimError(400, "A group's kind cannot change", "mutability");
  const members = memberIds(body.members);
  await requireKnownUsers(orgId, members);
  const current = (await groupMembers(g.id)).map((m) => m.user_id);
  try {
    await withAccessChange(
      deps,
      orgId,
      [...current, ...members],
      async (client) => {
        await updateGroupFields(client, g, { name, externalId: str(body.externalId) ?? null });
        await replaceMembers(client, g, members);
      },
      [g.id],
    );
  } catch (err) {
    if (uniqueViolation(err)) throw new ScimError(409, "A group with that name or externalId exists", "uniqueness");
    throw err;
  }
  return getGroupResource(orgId, groupId);
}

type GroupStep = (client: pg.PoolClient) => Promise<void>;

/**
 * PATCH on a Group. Supported (the RFC 7644 §3.5.2 forms IdPs send):
 *   add     members                  value: [{ value }]
 *   remove  members[value eq "<id>"] (no value)
 *   remove  members                  value: [{ value }]  — or no value: all
 *   replace members                  value: [{ value }]
 *   replace displayName | externalId, or no path with { displayName, externalId }
 * All operations of one request apply in one transaction, with one kick pass.
 */
export async function patchGroup(deps: ScimDeps, orgId: string, groupId: string, body: Json): Promise<Json> {
  const g = await requireGroup(orgId, groupId);
  const ops = Array.isArray(body.Operations) ? (body.Operations as Json[]) : null;
  if (!ops) throw new ScimError(400, "Operations is required", "invalidSyntax");
  const current = (await groupMembers(g.id)).map((m) => m.user_id);
  const touched = new Set<string>();
  const steps: GroupStep[] = [];

  const fieldsStep = (v: Json) => {
    const kind = kindOf(v);
    if (kind && kind !== g.kind) throw new ScimError(400, "A group's kind cannot change", "mutability");
    const fields: { name?: string; externalId?: string | null } = {};
    for (const [k, val] of Object.entries(v)) {
      if (k.toLowerCase() === "displayname") fields.name = str(val);
      if (k.toLowerCase() === "externalid") fields.externalId = str(val) ?? null;
    }
    if (fields.name !== undefined || fields.externalId !== undefined) {
      steps.push((c) => updateGroupFields(c, g, fields));
    }
  };

  for (const o of ops) {
    const op = String(o.op ?? "").toLowerCase();
    const path = str(o.path);
    const filtered = path ? /^members\s*\[\s*value\s+eq\s+"([^"]+)"\s*\]$/i.exec(path) : null;
    if (op === "add" || op === "replace") {
      if (path && path.toLowerCase() === "members") {
        const ids = memberIds(o.value);
        await requireKnownUsers(orgId, ids);
        if (op === "replace") current.forEach((u) => touched.add(u));
        ids.forEach((u) => touched.add(u));
        steps.push((c) => (op === "add" ? addMembers(c, g, ids) : replaceMembers(c, g, ids)));
      } else if (path) {
        fieldsStep({ [path]: o.value });
      } else if (o.value && typeof o.value === "object") {
        const v = o.value as Json;
        const membersKey = Object.keys(v).find((k) => k.toLowerCase() === "members");
        if (membersKey) {
          const ids = memberIds(v[membersKey]);
          await requireKnownUsers(orgId, ids);
          if (op === "replace") current.forEach((u) => touched.add(u));
          ids.forEach((u) => touched.add(u));
          steps.push((c) => (op === "add" ? addMembers(c, g, ids) : replaceMembers(c, g, ids)));
        }
        fieldsStep(v);
      } else {
        throw new ScimError(400, "a PATCH operation without a path needs an object value", "invalidSyntax");
      }
    } else if (op === "remove") {
      let ids: string[];
      if (filtered) ids = [filtered[1]];
      else if (path && path.toLowerCase() === "members") ids = o.value === undefined ? [...current] : memberIds(o.value);
      else if (path && path.toLowerCase() === "externalid") {
        steps.push((c) => updateGroupFields(c, g, { externalId: null }));
        continue;
      } else throw new ScimError(400, `Unsupported remove path: ${String(o.path)}`, "invalidPath");
      ids.forEach((u) => touched.add(u));
      steps.push((c) => removeMembers(c, g, ids));
    } else {
      throw new ScimError(400, `Unsupported op: ${String(o.op)}`, "invalidSyntax");
    }
  }

  try {
    await withAccessChange(
      deps,
      orgId,
      [...touched],
      async (client) => {
        for (const s of steps) await s(client);
      },
      [g.id],
    );
  } catch (err) {
    if (uniqueViolation(err)) throw new ScimError(409, "A group with that name or externalId exists", "uniqueness");
    throw err;
  }
  return getGroupResource(orgId, groupId);
}

export async function deleteGroup(deps: ScimDeps, orgId: string, groupId: string): Promise<void> {
  const g = await requireGroup(orgId, groupId);
  const members = (await groupMembers(g.id)).map((m) => m.user_id);
  await withAccessChange(deps, orgId, members, (client) => deleteGroupRows(client, g), [g.id]);
}
