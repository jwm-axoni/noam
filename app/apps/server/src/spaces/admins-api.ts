import { pool } from "../db/pool.js";
import { auditByUser, q } from "../system/audit.js";
import {
  addSpaceAdmin,
  listSpaceAdmins,
  readSpaceGroup,
  removeSpaceAdmin,
  resolveMember,
  spaceRole,
  type SpaceAdminChange,
  type SpaceAdmins,
} from "./admins.js";

/**
 * The one read and the two writes behind Space settings › Admins, shared by
 * the HTTP routes (`http/routes/space-admins.ts`) and the MCP tools
 * (`spaces/mcp.ts`), so the two surfaces cannot drift. Who may: whoever runs
 * the space (`spaceRole` not null). Anyone else in the workspace gets
 * `not_allowed`, someone outside it or an unknown space `not_found`.
 */

export type SpaceGate =
  | { ok: true; group: { id: string; name: string }; role: "admin" | "space_admin" }
  | { ok: false; status: 403 | 404; code: "not_allowed" | "not_found"; error: string };

export async function gateSpace(userId: string, orgId: string, groupId: string): Promise<SpaceGate> {
  const group = await readSpaceGroup(orgId, groupId);
  const role = await spaceRole(userId, orgId, group ? group.id : null);
  // A workspace member who runs nothing here learns the space exists (they can
  // see it in the switcher); an outsider learns nothing.
  if (!group || role === null) {
    const { rows } = await pool.query(`SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [orgId, userId]);
    if (!group || rows.length === 0) return { ok: false, status: 404, code: "not_found", error: "Space not found" };
    return {
      ok: false,
      status: 403,
      code: "not_allowed",
      error: "Only this space's admins, or a workspace owner or admin, can see or change who runs it",
    };
  }
  return { ok: true, group, role };
}

export interface SpaceAdminsView extends SpaceAdmins {
  /** The workspace's owners and admins, who can always run the space. */
  workspaceAdmins: { userId: string; name: string }[];
  /** Workspace members, for "+ Add an admin" (only when asked for). */
  directory?: { userId: string; name: string; email: string }[];
}

export async function spaceAdminsView(
  orgId: string,
  group: { id: string; name: string },
  opts: { directory?: boolean } = {},
): Promise<SpaceAdminsView> {
  const admins = await listSpaceAdmins(orgId, group);
  const { rows: wa } = await pool.query<{ id: string; name: string }>(
    `SELECT u.id, u.name FROM member m JOIN "user" u ON u.id = m."userId"
      WHERE m."organizationId" = $1 AND m.role IN ('owner', 'admin')
      ORDER BY (m.role = 'owner') DESC, u.name, u.id`,
    [orgId],
  );
  const view: SpaceAdminsView = { ...admins, workspaceAdmins: wa.map((r) => ({ userId: r.id, name: r.name })) };
  if (opts.directory) {
    const { rows } = await pool.query<{ id: string; name: string; email: string }>(
      `SELECT u.id, u.name, u.email FROM member m JOIN "user" u ON u.id = m."userId"
        WHERE m."organizationId" = $1 ORDER BY u.name, u.id LIMIT 5000`,
      [orgId],
    );
    view.directory = rows.map((r) => ({ userId: r.id, name: r.name, email: r.email }));
  }
  return view;
}

export type SpaceAdminWrite =
  | { ok: true; changed: boolean; view: SpaceAdminsView }
  | Extract<SpaceAdminChange, { ok: false }>;

/** Add someone (user id or email) as an admin of the space. */
export async function addSpaceAdminAs(
  actorId: string,
  orgId: string,
  group: { id: string; name: string },
  who: string,
): Promise<SpaceAdminWrite> {
  const userId = await resolveMember(orgId, who);
  if (!userId) return { ok: false, status: 400, code: "not_a_member", error: "That person isn't in this workspace" };
  const r = await addSpaceAdmin(orgId, group.id, userId, actorId);
  if (!r.ok) return r;
  if (r.changed) {
    const { rows } = await pool.query<{ name: string }>(`SELECT name FROM "user" WHERE id = $1`, [userId]);
    await auditByUser(actorId, {
      orgId,
      area: "groups",
      action: "space_admin.add",
      summary: `Made ${q(rows[0]?.name)} an admin of the ${q(group.name)} space`,
      target: { type: "group", id: group.id },
      details: { userId },
    });
  }
  return { ok: true, changed: r.changed, view: await spaceAdminsView(orgId, group) };
}

/** Remove an added admin (user id or email). Built-in admins are refused. */
export async function removeSpaceAdminAs(
  actorId: string,
  orgId: string,
  group: { id: string; name: string },
  who: string,
): Promise<SpaceAdminWrite> {
  const userId = (await resolveMember(orgId, who)) ?? who;
  const r = await removeSpaceAdmin(orgId, group, userId, actorId);
  if (!r.ok) return r;
  if (r.changed) {
    const { rows } = await pool.query<{ name: string }>(`SELECT name FROM "user" WHERE id = $1`, [userId]);
    await auditByUser(actorId, {
      orgId,
      area: "groups",
      action: "space_admin.remove",
      summary: `Removed ${q(rows[0]?.name)} as an admin of the ${q(group.name)} space`,
      target: { type: "group", id: group.id },
      details: { userId },
    });
  }
  return { ok: true, changed: r.changed, view: await spaceAdminsView(orgId, group) };
}
