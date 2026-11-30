import { McpToolError, type McpContext } from "../mcp/service.js";
import { addSpaceAdminAs, gateSpace, removeSpaceAdminAs, spaceAdminsView, type SpaceAdminWrite } from "./admins-api.js";

/**
 * MCP over Space settings › Admins (`admins-api.ts`), the same read and writes
 * as the web. `list_space_admins` answers for a person or an agent token
 * acting as its minter, when that person runs the space. Adding or removing an
 * admin hands out the right to run a space, so it is for a PERSON acting as
 * themselves (a user token or OAuth), like `set_team_placement`: an agent
 * token or a service identity never changes who runs a space.
 */

async function gate(ctx: McpContext, spaceId: string, write: boolean) {
  if (ctx.auth.kind === "service") {
    throw new McpToolError("Space admins are managed by people, not service identities", { code: "forbidden" });
  }
  if (write && ctx.auth.kind !== "user") {
    throw new McpToolError("Only a person acting as themselves can change who runs a space", { code: "forbidden" });
  }
  const g = await gateSpace(ctx.auth.userId, ctx.auth.organizationId, spaceId);
  if (!g.ok) throw new McpToolError(g.error, { code: g.status === 404 ? "not_found" : "forbidden" });
  return g;
}

function agentView(v: Awaited<ReturnType<typeof spaceAdminsView>>) {
  return {
    spaceId: v.groupId,
    space: v.groupName,
    builtIn: v.builtIn.map((b) => ({ userId: b.userId, name: b.name, email: b.email, why: b.why })),
    added: v.added.map((a) => ({ userId: a.userId, name: a.name, email: a.email, addedBy: a.addedBy?.name ?? null, addedAt: a.addedAt })),
    workspaceAdmins: v.workspaceAdmins.map((w) => w.name),
  };
}

function done(r: SpaceAdminWrite) {
  if (!r.ok) throw new McpToolError(r.error, { code: r.status === 404 ? "not_found" : "invalid", data: { code: r.code } });
  return { changed: r.changed, ...agentView(r.view) };
}

export async function listSpaceAdminsTool(ctx: McpContext, spaceId: string) {
  const g = await gate(ctx, spaceId, false);
  return agentView(await spaceAdminsView(ctx.auth.organizationId, g.group));
}

export async function addSpaceAdminTool(ctx: McpContext, spaceId: string, who: string) {
  const g = await gate(ctx, spaceId, true);
  return done(await addSpaceAdminAs(ctx.auth.userId, ctx.auth.organizationId, g.group, who));
}

export async function removeSpaceAdminTool(ctx: McpContext, spaceId: string, who: string) {
  const g = await gate(ctx, spaceId, true);
  return done(await removeSpaceAdminAs(ctx.auth.userId, ctx.auth.organizationId, g.group, who));
}
