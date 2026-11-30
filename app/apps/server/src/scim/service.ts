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
  replaceMembers,
  unknownUsers,
  updateGroupFields,
  withAccessChange,
  type AccessChangeDeps,
  type GroupKind,
  type GroupRow,
  lockUsers,
} from "../groups/store.js";
import { DIRECTORY_ACTOR, personName, recordAdminAudit } from "../system/audit.js";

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
/** RFC 7643 §4.3: the enterprise User extension, whose `manager` builds the team tree. */
export const SCIM_ENTERPRISE_USER = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User";
/** Longest manager reference kept (an id, externalId or userName). */
const MANAGER_REF_MAX = 256;

/**
 * A `manager` value as IdPs send it: `{ value }` (RFC 7643), a bare string
 * (Entra's PATCH), or empty to clear. `undefined` = not stated.
 */
function managerRefOf(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (Array.isArray(v) || (typeof v !== "string" && typeof v !== "object")) {
    throw new ScimError(400, "manager must be an object with a value, or a string", "invalidValue");
  }
  if (typeof v === "object" && !("value" in (v as Json)) && Object.keys(v as Json).length > 0) {
    throw new ScimError(400, "manager must carry a value", "invalidValue");
  }
  const raw = typeof v === "string" ? v : (v as Json).value;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new ScimError(400, "manager.value must be a string", "invalidValue");
  const s = raw.trim();
  if (!s) return null;
  if (s.length > MANAGER_REF_MAX || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(s)) {
    throw new ScimError(400, "manager.value is not a valid reference", "invalidValue");
  }
  return s;
}

/** The enterprise extension's manager in a full User body. */
function managerOfBody(body: Json): string | null | undefined {
  const ext = body[SCIM_ENTERPRISE_USER];
  if (!ext || typeof ext !== "object") return undefined;
  const e = ext as Json;
  return "manager" in e ? managerRefOf(e.manager) : undefined;
}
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
  manager_ref: string | null;
  created_at: Date;
  updated_at: Date;
}

// `active` is DERIVED from membership, never read from `scim_users.active`:
// an admin can remove a member by hand, and a stored flag would then report an
// active user with no access — and turn the IdP's `active: true` into a no-op.
const USER_SELECT = `SELECT s.user_id, s.user_name, s.external_id,
                            EXISTS (SELECT 1 FROM member m
                                     WHERE m."organizationId" = s.org_id AND m."userId" = s.user_id) AS active,
                            u.name, u.email, s.manager_ref,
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
    schemas: row.manager_ref ? [SCIM_USER_SCHEMA, SCIM_ENTERPRISE_USER] : [SCIM_USER_SCHEMA],
    id: row.user_id,
    externalId: row.external_id ?? undefined,
    userName: row.user_name,
    displayName: row.name ?? undefined,
    emails: [{ value: row.email, primary: true }],
    active: row.active,
    groups: groups.map((g) => ({ value: g.id, display: g.name })),
    ...(row.manager_ref ? { [SCIM_ENTERPRISE_USER]: { manager: { value: row.manager_ref } } } : {}),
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

async function addMemberRow(
  orgId: string,
  userId: string,
  client: Pick<pg.Pool, "query">,
  role: "admin" | "member" = "member",
): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`,
    [orgId, userId],
  );
  if (rows[0]) return false;
  // On the caller's client: inside a transaction, a pool query here would
  // need a second connection while the first is held.
  const seat = await canAddMember(orgId, client);
  if (!seat.allowed) throw new ScimError(403, `member_limit_reached (limit ${seat.limit})`);
  await client.query(
    `INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
     VALUES ($1, $2, $3, $4, now())`,
    [randomUUID(), orgId, userId, role],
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
    if (existing[0]) {
      // An org's SCIM token may adopt an existing account only when that
      // account is already ITS member or belongs to no org at all. Anyone
      // else is another org's person: linking them would let this org's IdP
      // rename them and sign them out everywhere.
      const { rows: memberships } = await client.query<{ organizationId: string; role: string }>(
        `SELECT "organizationId", role FROM member WHERE "userId" = $1`,
        [userId],
      );
      if (memberships.some((m) => m.organizationId !== orgId) && !memberships.some((m) => m.organizationId === orgId)) {
        throw new ScimError(409, "User already exists", "uniqueness");
      }
      if (!active && memberships.some((m) => m.organizationId === orgId && m.role === "owner")) {
        throw new ScimError(400, "The workspace owner cannot be deactivated through SCIM", "mutability");
      }
    }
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
    // `created_account` records that THIS org's SCIM client made the account
    // (it did not exist before): only then may a deactivation here sign out a
    // person who belongs to no org (see `deactivate`).
    await client.query(
      `INSERT INTO scim_users (org_id, user_id, user_name, external_id, active, created_account, manager_ref)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [orgId, userId, userName, externalId, active, !existing[0], managerOfBody(body) ?? null],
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
  if (active) {
    await recordAdminAudit({
      orgId,
      actor: DIRECTORY_ACTOR,
      area: "members",
      action: "scim.add",
      summary: `Directory sync added ${await personName(userId)}`,
      target: { type: "user", id: userId },
    });
    await broadcastOrg(deps, orgId);
  }
  // Linking an existing member as inactive is a deactivation, and takes the
  // same path a later `active: false` would (membership, sessions, tokens).
  else await setActive(deps, orgId, userId, false);
  return getUser(orgId, userId);
}

/**
 * Flip `active`. Both directions are idempotent and are run on EVERY request
 * that states the value (POST, PUT, PATCH, DELETE), never only on a change:
 * `active` is derived from the member row, so a person an admin removed by
 * hand already reads `active: false`, and an IdP's `active: false` must still
 * sweep up what that removal left (sessions, MCP tokens).
 */
async function setActive(deps: ScimDeps, orgId: string, userId: string, active: boolean): Promise<void> {
  if (!active) return deactivate(deps, orgId, userId);
  return reactivate(deps, orgId, userId);
}

/**
 * Deactivation is the security-relevant direction and is written to fail
 * closed: membership goes first (which alone makes every gate refuse), then
 * tokens and sessions. Every step is safe to repeat, so a retry after a
 * partial failure, or a second `active: false`, finishes the job.
 *
 * The member's role and the other orgs they belong to are remembered on the
 * `scim_users` row: the role is restored on reactivation, and the org list is
 * what lets reactivation tell "came back" from "is someone else's now".
 */
async function deactivate(deps: ScimDeps, orgId: string, userId: string): Promise<void> {
  const { rows } = await pool.query<{ role: string }>(
    `SELECT role FROM member WHERE "organizationId" = $1 AND "userId" = $2`,
    [orgId, userId],
  );
  const role = rows[0]?.role ?? null;
  if (role === "owner") {
    throw new ScimError(400, "The workspace owner cannot be deactivated through SCIM", "mutability");
  }
  if (role) {
    // Recorded BEFORE the member row goes, so a failure after this point
    // still leaves the role to restore.
    await pool.query(
      `UPDATE scim_users SET deactivated_role = $3,
              orgs_at_deactivation = ARRAY(SELECT "organizationId" FROM member
                                            WHERE "userId" = $2 AND "organizationId" <> $1),
              updated_at = now()
        WHERE org_id = $1 AND user_id = $2`,
      [orgId, userId, role === "admin" ? "admin" : "member"],
    );
    // Group MEMBERSHIPS are kept (the IdP owns them and may not re-send them
    // on reactivation; inert while the member row is gone); stewardships go.
    await revokeMembership(deps, orgId, userId, { keepGroupMemberships: true });
    await recordAdminAudit({
      orgId,
      actor: DIRECTORY_ACTOR,
      area: "members",
      action: "scim.deactivate",
      summary: `Directory sync deactivated ${await personName(userId)}`,
      target: { type: "user", id: userId },
      details: { role },
    });
  } else {
    // Not a member (already deactivated, or removed by hand): redo the
    // database half of `revokeMembership` — its socket kick has nothing left
    // to kick for someone the sync server already refuses at connect.
    await pool.query(`DELETE FROM shares WHERE org_id = $1 AND principal_type = 'user' AND principal_id = $2`, [
      orgId,
      userId,
    ]);
    await pool.query(
      `UPDATE session SET "activeOrganizationId" = NULL WHERE "userId" = $1 AND "activeOrganizationId" = $2`,
      [userId, orgId],
    );
    await pool.query("DELETE FROM group_stewards WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
    await pool.query("DELETE FROM space_admins WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
  }
  await pool.query("DELETE FROM mcp_tokens WHERE user_id = $1 AND organization_id = $2", [userId, orgId]);
  // Sign the person out only when no org membership remains AND this org's
  // SCIM client CREATED the account. Holding the membership is not enough: a
  // POST /Users that links an existing account (in no org, or already this
  // org's member) makes it a member without the person's say, and the
  // account — its password, its sessions — stays the person's own whatever
  // `active` said at link time. Removing the member row already cuts every
  // route into this org.
  await pool.query(
    `DELETE FROM session WHERE "userId" = $1
        AND NOT EXISTS (SELECT 1 FROM member WHERE "userId" = $1)
        AND EXISTS (SELECT 1 FROM scim_users s
                     WHERE s.org_id = $2 AND s.user_id = $1 AND s.created_account)`,
    [userId, orgId],
  );
  await pool.query("UPDATE scim_users SET active = false, updated_at = now() WHERE org_id = $1 AND user_id = $2", [
    orgId,
    userId,
  ]);
}

/**
 * Re-add the member row, with the role they had when deactivated. Allowed
 * only for a person who is in no other org, or who was this org's member when
 * deactivated and has joined no NEW org since (the orgs they belong to now are
 * a subset of the ones they belonged to then). Anyone else is now another
 * org's person, and this org's IdP does not get to pull them in: 409.
 */
async function reactivate(deps: ScimDeps, orgId: string, userId: string): Promise<void> {
  const client = await pool.connect();
  let added = false;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ deactivated_role: "admin" | "member" | null; orgs: string[] | null }>(
      `SELECT deactivated_role, orgs_at_deactivation AS orgs FROM scim_users
        WHERE org_id = $1 AND user_id = $2 FOR UPDATE`,
      [orgId, userId],
    );
    // A concurrent DELETE removed this person's SCIM record while we waited
    // for its lock: there is nothing left to reactivate.
    if (!rows[0]) throw new ScimError(404, "User not found");
    const { rows: mine } = await client.query(
      `SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`,
      [orgId, userId],
    );
    if (!mine[0]) {
      const { rows: others } = await client.query<{ organizationId: string }>(
        `SELECT "organizationId" FROM member WHERE "userId" = $1 AND "organizationId" <> $2`,
        [userId, orgId],
      );
      const known = new Set(rows[0]?.deactivated_role ? (rows[0].orgs ?? []) : []);
      if (others.some((o) => !known.has(o.organizationId))) {
        throw new ScimError(409, "User belongs to another organization", "uniqueness");
      }
      added = await addMemberRow(orgId, userId, client, rows[0]?.deactivated_role ?? "member");
    }
    await client.query(
      `UPDATE scim_users SET active = true, deactivated_role = NULL, orgs_at_deactivation = NULL, updated_at = now()
        WHERE org_id = $1 AND user_id = $2`,
      [orgId, userId],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  if (added) {
    await recordAdminAudit({
      orgId,
      actor: DIRECTORY_ACTOR,
      area: "members",
      action: "scim.reactivate",
      summary: `Directory sync reactivated ${await personName(userId)}`,
      target: { type: "user", id: userId },
    });
    await broadcastOrg(deps, orgId);
  }
}

interface UserPatch {
  userName?: string;
  externalId?: string | null;
  displayName?: string;
  active?: boolean;
  /** The enterprise extension's manager reference; `null` clears it. */
  managerRef?: string | null;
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
  if (p.managerRef !== undefined) {
    // Read by the team tree only (`groups/tree.ts`); it moves no access.
    await pool.query("UPDATE scim_users SET manager_ref = $3, updated_at = now() WHERE org_id = $1 AND user_id = $2", [
      orgId,
      row.user_id,
      p.managerRef,
    ]);
  }
  if (p.displayName !== undefined) {
    // `"user".name` is global. Only an account no OTHER org has a say in is
    // renamed from here; for anyone else the name is silently left alone.
    await pool.query(
      `UPDATE "user" SET name = $2, "updatedAt" = now()
        WHERE id = $1
          AND NOT EXISTS (SELECT 1 FROM member WHERE "userId" = $1 AND "organizationId" <> $3)`,
      [row.user_id, p.displayName, orgId],
    );
  }
  // Not `p.active !== row.active`: both directions are idempotent, and a
  // repeated `active: false` is exactly what has to finish a cleanup a hand
  // removal or an earlier failure left behind.
  if (p.active !== undefined) await setActive(deps, orgId, row.user_id, p.active);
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
    // PUT replaces the resource: no manager stated means none.
    managerRef: managerOfBody(body) ?? null,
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
    } else if (key === `${SCIM_ENTERPRISE_USER}:manager`.toLowerCase()) {
      out.managerRef = op === "remove" ? null : (managerRefOf(v) ?? null);
    } else if (key === `${SCIM_ENTERPRISE_USER}:manager.value`.toLowerCase()) {
      out.managerRef = op === "remove" ? null : (managerRefOf(v === undefined ? null : { value: v }) ?? null);
    } else if (key === SCIM_ENTERPRISE_USER.toLowerCase() && op === "remove" && v === undefined) {
      // Removing the whole extension clears the manager with it.
      out.managerRef = null;
    } else if (key === SCIM_ENTERPRISE_USER.toLowerCase() && v && typeof v === "object") {
      const e = v as Json;
      const mk = Object.keys(e).find((x) => x.toLowerCase() === "manager");
      if (mk) out.managerRef = op === "remove" ? null : (managerRefOf(e[mk]) ?? null);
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
  // Deactivate, then forget the record under its row lock, which is the lock
  // `reactivate` holds while it re-adds the member. If an `active: true`
  // landed in between, the member row is back: deactivate again rather than
  // leave a member the IdP can no longer reach.
  for (let attempt = 0; attempt < 3; attempt++) {
    await setActive(deps, orgId, userId, false);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT 1 FROM scim_users WHERE org_id = $1 AND user_id = $2 FOR UPDATE", [orgId, userId]);
      const { rows: back } = await client.query(
        `SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`,
        [orgId, userId],
      );
      if (back[0]) {
        await client.query("ROLLBACK");
        continue;
      }
      await lockUsers(client, orgId, [userId]);
      await client.query("DELETE FROM group_members WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
      await client.query("DELETE FROM group_stewards WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
      await client.query("DELETE FROM scim_users WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
      await client.query("COMMIT");
      await recordAdminAudit({
        orgId,
        actor: DIRECTORY_ACTOR,
        area: "members",
        action: "scim.delete",
        summary: `Directory sync removed ${await personName(userId)}`,
        target: { type: "user", id: userId },
      });
      return;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  throw new ScimError(409, "User was reactivated during deletion; retry", "uniqueness");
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

async function requireKnownUsers(orgId: string, ids: string[], db: Pick<pg.Pool, "query"> = pool): Promise<void> {
  const unknown = await unknownUsers(orgId, ids, db);
  if (unknown.length) throw new ScimError(400, `Unknown member(s): ${unknown.join(", ")}`, "invalidValue");
}

export async function createGroup(deps: ScimDeps, orgId: string, body: Json): Promise<Json> {
  const name = str(body.displayName);
  if (!name) throw new ScimError(400, "displayName is required", "invalidValue");
  const members = memberIds(body.members);
  await requireKnownUsers(orgId, members);
  try {
    const g = await withAccessChange(deps, orgId, [], async () => ({
      users: members,
      apply: async (client) => {
        const created = await insertGroup(client, orgId, {
          name,
          kind: kindOf(body) ?? "group",
          externalId: str(body.externalId) ?? null,
        });
        await addMembers(client, created, members);
        return created;
      },
    }));
    return groupResource(g);
  } catch (err) {
    if (uniqueViolation(err)) throw new ScimError(409, "A group with that name or externalId exists", "uniqueness");
    throw err;
  }
}

/** The group and its members, read inside the locking transaction. */
async function lockedGroup(
  client: pg.PoolClient,
  orgId: string,
  groupId: string,
): Promise<{ g: GroupRow; current: string[] }> {
  const g = await getGroup(orgId, groupId, client);
  if (!g) throw new ScimError(404, "Group not found");
  return { g, current: (await groupMembers(g.id, client)).map((m) => m.user_id) };
}

/** Users whose membership differs between two sets. */
function changed(a: Iterable<string>, b: Iterable<string>): string[] {
  const A = new Set(a);
  const B = new Set(b);
  return [...[...A].filter((u) => !B.has(u)), ...[...B].filter((u) => !A.has(u))];
}

export async function replaceGroup(deps: ScimDeps, orgId: string, groupId: string, body: Json): Promise<Json> {
  const name = str(body.displayName);
  if (!name) throw new ScimError(400, "displayName is required", "invalidValue");
  const members = memberIds(body.members);
  await requireKnownUsers(orgId, members);
  try {
    await withAccessChange(deps, orgId, [groupId], async (client) => {
      const { g, current } = await lockedGroup(client, orgId, groupId);
      const kind = kindOf(body);
      if (kind && kind !== g.kind) throw new ScimError(400, "A group's kind cannot change", "mutability");
      const users = changed(current, members);
      return {
        users,
        extraGroupIds: [g.id],
        apply: async (c) => {
          await updateGroupFields(c, g, { name, externalId: str(body.externalId) ?? null });
          await replaceMembers(c, g, members, users);
        },
      };
    });
  } catch (err) {
    if (uniqueViolation(err)) throw new ScimError(409, "A group with that name or externalId exists", "uniqueness");
    throw err;
  }
  return getGroupResource(orgId, groupId);
}

/**
 * PATCH on a Group. Supported (the RFC 7644 §3.5.2 forms IdPs send):
 *   add     members                  value: [{ value }]
 *   remove  members[value eq "<id>"] (no value)
 *   remove  members                  value: [{ value }]  — or no value: all
 *   replace members                  value: [{ value }]
 *   replace displayName | externalId, or no path with { displayName, externalId }
 *
 * The operations are folded, in order, over the membership read under the
 * group lock — so `add` then a valueless `remove members` empties the group,
 * the added user included — and the result is written once, in one
 * transaction, with one kick pass over the users whose membership changed.
 */
export async function patchGroup(deps: ScimDeps, orgId: string, groupId: string, body: Json): Promise<Json> {
  const ops = Array.isArray(body.Operations) ? (body.Operations as Json[]) : null;
  if (!ops) throw new ScimError(400, "Operations is required", "invalidSyntax");
  try {
    await withAccessChange(deps, orgId, [groupId], async (client) => {
      const { g, current } = await lockedGroup(client, orgId, groupId);
      const working = new Set(current);
      const fields: { name?: string; externalId?: string | null } = {};
      const takeFields = (v: Json) => {
        const kind = kindOf(v);
        if (kind && kind !== g.kind) throw new ScimError(400, "A group's kind cannot change", "mutability");
        for (const [k, val] of Object.entries(v)) {
          if (k.toLowerCase() === "displayname" && str(val)) fields.name = str(val);
          if (k.toLowerCase() === "externalid") fields.externalId = str(val) ?? null;
        }
      };
      const putMembers = async (op: string, value: unknown) => {
        const ids = memberIds(value);
        // The transaction's client: see `withAccessChange` on pool re-entry.
        await requireKnownUsers(orgId, ids, client);
        if (op === "replace") working.clear();
        ids.forEach((u) => working.add(u));
      };

      for (const o of ops) {
        const op = String(o.op ?? "").toLowerCase();
        const path = str(o.path);
        const filtered = path ? /^members\s*\[\s*value\s+eq\s+"([^"]+)"\s*\]$/i.exec(path) : null;
        if (op === "add" || op === "replace") {
          if (path && path.toLowerCase() === "members") {
            await putMembers(op, o.value);
          } else if (path) {
            takeFields({ [path]: o.value });
          } else if (o.value && typeof o.value === "object") {
            const v = o.value as Json;
            const membersKey = Object.keys(v).find((k) => k.toLowerCase() === "members");
            if (membersKey) await putMembers(op, v[membersKey]);
            takeFields(v);
          } else {
            throw new ScimError(400, "a PATCH operation without a path needs an object value", "invalidSyntax");
          }
        } else if (op === "remove") {
          if (filtered) working.delete(filtered[1]);
          else if (path && path.toLowerCase() === "members") {
            if (o.value === undefined) working.clear();
            else memberIds(o.value).forEach((u) => working.delete(u));
          } else if (path && path.toLowerCase() === "externalid") fields.externalId = null;
          else throw new ScimError(400, `Unsupported remove path: ${String(o.path)}`, "invalidPath");
        } else {
          throw new ScimError(400, `Unsupported op: ${String(o.op)}`, "invalidSyntax");
        }
      }

      const users = changed(current, working);
      return {
        users,
        extraGroupIds: [g.id],
        apply: async (c) => {
          if (fields.name !== undefined || fields.externalId !== undefined) await updateGroupFields(c, g, fields);
          if (users.length) await replaceMembers(c, g, [...working], users);
        },
      };
    });
  } catch (err) {
    if (uniqueViolation(err)) throw new ScimError(409, "A group with that name or externalId exists", "uniqueness");
    throw err;
  }
  return getGroupResource(orgId, groupId);
}

/** DELETE: the members are read under the group lock, so none is missed. */
export async function deleteGroup(deps: ScimDeps, orgId: string, groupId: string): Promise<void> {
  await withAccessChange(deps, orgId, [groupId], async (client) => {
    const { g, current } = await lockedGroup(client, orgId, groupId);
    return { users: current, extraGroupIds: [g.id], apply: (c) => deleteGroupRows(c, g) };
  });
}
