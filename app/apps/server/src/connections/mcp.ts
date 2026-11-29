import { McpToolError, type McpContext } from "../mcp/service.js";
import { listMyConnections } from "./mine.js";

/**
 * MCP `list_my_connections`: what the web's Your settings › Connections page
 * shows, for the person a credential stands for. Only the person's own
 * credential (their token or a browser sign-in) may list it: an agent token, a
 * service identity or the web Ask acts for the company or for an agent, not as
 * the person. Read only; signing a tool out is left to the person on the page,
 * so no agent can cut off another tool's (or its own) access.
 */
export async function listMyConnectionsTool(ctx: McpContext) {
  if (ctx.auth.kind !== "user" || ctx.auth.channel === "ask") {
    throw new McpToolError("Connections belong to a person; only their own sign-in or token may list them", { code: "forbidden" });
  }
  const { mcpUrl, connections } = await listMyConnections(ctx.auth.userId, ctx.auth.organizationId);
  return {
    mcpUrl,
    connections: connections.map((c) =>
      c.kind === "signin"
        ? { kind: "signin" as const, name: c.name, connectedAt: c.connectedAt, lastRefreshedAt: c.refreshedAt }
        : { kind: "token" as const, name: c.name, connectedAt: c.connectedAt, lastUsedAt: c.lastUsedAt, expiresAt: c.expiresAt },
    ),
  };
}
