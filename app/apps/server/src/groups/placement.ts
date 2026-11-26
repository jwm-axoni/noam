import { pool } from "../db/pool.js";
import { loadTeamTree, wouldLoop } from "./tree.js";

/**
 * An owner/admin's fix to a team's place in the team tree (migration 048),
 * shared by HTTP (`PUT /api/orgs/:orgId/groups/:groupId/placement`) and MCP
 * (`set_team_placement`) so the two cannot drift. "directory" hands the team
 * back to the directory; an id is the admin's answer; `null` = top level / no
 * lead. Moves no access: a team space is a filter, so nobody is kicked.
 */

export interface PlacementChange {
  /** undefined = unchanged; `set: false` = back to the directory. */
  parent?: { set: boolean; id: string | null };
  lead?: { set: boolean; id: string | null };
}

const ID_MAX = 256;

function one(v: unknown, key: "groupId" | "userId"): { set: boolean; id: string | null } | null | undefined {
  if (v === undefined) return undefined;
  if (v === "directory") return { set: false, id: null };
  if (v && typeof v === "object" && key in v) {
    const id = (v as Record<string, unknown>)[key];
    if (id === null) return { set: true, id: null };
    if (typeof id === "string" && id.length > 0 && id.length <= ID_MAX) return { set: true, id };
  }
  return null;
}

/** `{ parent?: "directory" | { groupId: string | null }, lead?: "directory" | { userId: string | null } }`. */
export function parsePlacement(b: unknown): PlacementChange | { error: string } {
  if (!b || typeof b !== "object") return { error: "parent or lead required" };
  const o = b as { parent?: unknown; lead?: unknown };
  if (o.parent === undefined && o.lead === undefined) return { error: "parent or lead required" };
  const parent = one(o.parent, "groupId");
  const lead = one(o.lead, "userId");
  if (parent === null || lead === null) return { error: "Invalid parent or lead" };
  return { parent, lead };
}

export interface PlacementView {
  groupId: string;
  name: string;
  parent: { current: { groupId: string; name: string | null } | null; source: string | null; directory: { groupId: string; name: string | null } | null };
  lead: { current: { userId: string; name: string | null } | null; source: string | null; directory: { userId: string; name: string | null } | null };
}

export async function placementView(orgId: string, groupId: string): Promise<PlacementView | null> {
  const tree = await loadTeamTree(orgId);
  const node = tree.nodes.get(groupId);
  if (!node) return null;
  // The directory's own answer, as if no fix were stored for this team.
  const raw =
    node.parentSource === "admin" || node.leadSource === "admin"
      ? (await loadTeamTree(orgId, pool, { ignoreFixesOf: groupId })).nodes.get(groupId)!
      : node;
  const ids = [node.leadUserId, raw.leadUserId].filter((u): u is string => !!u);
  const { rows } = ids.length
    ? await pool.query<{ id: string; name: string }>(`SELECT id, name FROM "user" WHERE id = ANY($1::text[])`, [ids])
    : { rows: [] };
  const names = new Map(rows.map((r) => [r.id, r.name]));
  const team = (id: string | null) => (id ? { groupId: id, name: tree.nodes.get(id)?.name ?? null } : null);
  const person = (id: string | null) => (id ? { userId: id, name: names.get(id) ?? null } : null);
  return {
    groupId,
    name: node.name,
    parent: { current: team(node.parentId), source: node.parentSource, directory: team(raw.parentId) },
    lead: { current: person(node.leadUserId), source: node.leadSource, directory: person(raw.leadUserId) },
  };
}

export type PlacementResult =
  | { ok: true; view: PlacementView }
  | { ok: false; status: 400 | 404 | 409; code: string; error: string };

export async function setPlacement(orgId: string, groupId: string, change: PlacementChange): Promise<PlacementResult> {
  const fail = (status: 400 | 404 | 409, code: string, error: string): PlacementResult => ({ ok: false, status, code, error });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // One writer of an org's tree at a time, so two fixes cannot close a loop between them.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`noam-team-tree:${orgId}`]);
    const live = async (id: string) =>
      (await client.query("SELECT 1 FROM groups WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL", [id, orgId])).rows.length > 0;
    if (!(await live(groupId))) {
      await client.query("ROLLBACK");
      return fail(404, "unknown_team", "Unknown team");
    }
    const { parent, lead } = change;
    if (parent?.set && parent.id) {
      if (!(await live(parent.id))) {
        await client.query("ROLLBACK");
        return fail(400, "unknown_parent", "Unknown parent team");
      }
      if (parent.id === groupId || wouldLoop(await loadTeamTree(orgId, client), groupId, parent.id)) {
        await client.query("ROLLBACK");
        return fail(409, "team_loop", "That team is already inside this one");
      }
    }
    if (lead?.set && lead.id) {
      const { rows } = await client.query(`SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [orgId, lead.id]);
      if (!rows[0]) {
        await client.query("ROLLBACK");
        return fail(400, "not_a_member", "The lead must be a workspace member");
      }
    }
    if (parent) {
      await client.query("UPDATE groups SET parent_override = $2, parent_group_id = $3, updated_at = now() WHERE id = $1", [
        groupId,
        parent.set,
        parent.set ? parent.id : null,
      ]);
    }
    if (lead) {
      await client.query("UPDATE groups SET lead_override = $2, lead_user_id = $3, updated_at = now() WHERE id = $1", [
        groupId,
        lead.set,
        lead.set ? lead.id : null,
      ]);
    }
    // A loop the directory later closes through its own links is cut on read (`deriveTeamTree`).
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { ok: true, view: (await placementView(orgId, groupId))! };
}
