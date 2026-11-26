import { pool } from "../db/pool.js";
import { McpToolError, type McpContext } from "../mcp/service.js";
import { orgRole } from "../permissions/lookup.js";
import { setPlacement, type PlacementChange } from "./placement.js";
import { loadTeamTree, subtree, visibleSpaces } from "./tree.js";

/**
 * MCP over the team tree (migration 048), so an agent can read and fix what
 * a person does on screen. Both answer exactly what the HTTP routes would:
 * `list_teams` is the caller's switcher (every team for an owner/admin), and
 * `set_team_placement` is `groups/placement.ts setPlacement`, owner/admin
 * only, acting as a PERSON (a user token or OAuth): an agent token or a
 * service identity never fixes the tree, like the managed-space move override.
 */

async function roleOf(ctx: McpContext): Promise<string | null> {
  if (ctx.auth.kind === "service") return null;
  return orgRole(ctx.auth.organizationId, ctx.auth.userId);
}

export async function listTeamsTool(ctx: McpContext) {
  const orgId = ctx.auth.organizationId;
  const role = await roleOf(ctx);
  if (!role) return { teams: [] };
  const admin = role === "owner" || role === "admin";
  const tree = await loadTeamTree(orgId);
  const vis = visibleSpaces(tree, ctx.auth.userId);
  const ids = admin ? [...tree.nodes.keys()] : [...vis.keys()];
  const leads = [...new Set(ids.map((id) => tree.nodes.get(id)!.leadUserId).filter((u): u is string => !!u))];
  const { rows } = leads.length
    ? await pool.query<{ id: string; name: string; email: string }>(`SELECT id, name, email FROM "user" WHERE id = ANY($1::text[])`, [leads])
    : { rows: [] };
  const people = new Map(rows.map((r) => [r.id, r]));
  const shown = new Set(ids);
  return {
    teams: ids
      .map((id) => tree.nodes.get(id)!)
      .sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1))
      .map((n) => {
        const lead = n.leadUserId ? people.get(n.leadUserId) : undefined;
        const parent = n.parentId && shown.has(n.parentId) ? tree.nodes.get(n.parentId)! : null;
        return {
          teamId: n.id,
          name: n.name,
          kind: n.kind,
          partOf: parent ? { teamId: parent.id, name: parent.name } : null,
          partOfSource: parent ? n.parentSource : null,
          lead: lead ? { name: lead.name, ...(admin && ctx.auth.kind === "user" ? { userId: lead.id, email: lead.email } : {}) } : null,
          leadSource: n.leadSource,
          memberCount: n.members.size,
          teamsUnder: subtree(tree, n.id).length - 1,
          yourSpace: vis.get(n.id)?.relation ?? null,
        };
      }),
  };
}

export async function setTeamPlacementTool(
  ctx: McpContext,
  a: { teamId: string; partOf?: string | null; lead?: string | null },
) {
  const orgId = ctx.auth.organizationId;
  const role = await roleOf(ctx);
  if (ctx.auth.kind !== "user" || (role !== "owner" && role !== "admin")) {
    throw new McpToolError("Only a workspace owner or admin, acting as themselves, can fix a team's place", { code: "forbidden" });
  }
  if (a.partOf === undefined && a.lead === undefined) throw new McpToolError("Pass partOf, lead or both");
  const change: PlacementChange = {};
  if (a.partOf !== undefined) {
    change.parent = a.partOf === "directory" ? { set: false, id: null } : { set: true, id: a.partOf };
  }
  if (a.lead !== undefined) {
    if (a.lead === "directory") change.lead = { set: false, id: null };
    else if (a.lead === null) change.lead = { set: true, id: null };
    else {
      // A member's email or user id, inside this workspace only.
      const { rows } = await pool.query<{ id: string }>(
        `SELECT u.id FROM "user" u JOIN member m ON m."userId" = u.id AND m."organizationId" = $1
          WHERE u.id = $2 OR lower(u.email) = lower($2)`,
        [orgId, a.lead],
      );
      if (rows.length !== 1) throw new McpToolError("lead must be a workspace member's email or user id", { code: "not_found" });
      change.lead = { set: true, id: rows[0].id };
    }
  }
  const r = await setPlacement(orgId, a.teamId, change);
  if (!r.ok) throw new McpToolError(r.error, { code: r.status === 404 ? "not_found" : "invalid", data: { code: r.code } });
  return r.view;
}
