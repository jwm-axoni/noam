import { McpToolError, type McpContext } from "../mcp/service.js";
import { mcpFolderScope } from "../permissions/mcp-access.js";
import { orgRole } from "../permissions/lookup.js";
import { readAiSettings, setPersonalTools, signOutPreview } from "./ai-settings.js";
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

/**
 * MCP `get_ai_settings` / `set_ai_policy`: the admin Connections page's "Whose
 * AI people can use" and the Ask's key status, for a workspace owner or admin
 * (their own credential, or an agent token one of them minted). The API key
 * itself is never read or set through MCP: it is typed on the page only.
 * `set_ai_policy` also needs the token's vault-wide `edit`, like other
 * workspace-wide changes. A service identity and the Ask are refused.
 */
async function aiAdminGate(ctx: McpContext, write: boolean): Promise<void> {
  const { auth } = ctx;
  if (auth.kind === "service" || auth.channel === "ask") {
    throw new McpToolError("AI settings belong to the workspace's owners and admins; this credential has no person behind it", {
      code: "forbidden",
    });
  }
  const role = await orgRole(auth.organizationId, auth.userId);
  if (role !== "owner" && role !== "admin") {
    throw new McpToolError("Only a workspace owner or admin, or an agent one of them set up, can see or change AI settings", {
      code: "forbidden",
    });
  }
  if (write && (await mcpFolderScope(auth, null)) !== "edit") {
    throw new McpToolError("This token cannot change things across the whole vault, so it cannot change AI settings", {
      code: "forbidden",
    });
  }
}

function aiView(s: Awaited<ReturnType<typeof readAiSettings>>, preview: { tools: number; people: number }) {
  return {
    personalTools: s.personalTools,
    meaning:
      s.personalTools === "allowed"
        ? "People may use the company's AI (the Ask) and their own AI tools signed in as themselves."
        : "People may use only the company's AI (the Ask). Their own AI tools are refused.",
    askKey: s.anthropicKey.source === "server" ? "set on the server" : s.anthropicKey.source === "workspace" ? "set for this workspace" : "not set",
    askModel: s.model,
    wouldSignOut: preview,
  };
}

export async function getAiSettingsTool(ctx: McpContext) {
  await aiAdminGate(ctx, false);
  const orgId = ctx.auth.organizationId;
  return aiView(await readAiSettings(orgId), await signOutPreview(orgId));
}

export async function setAiPolicyTool(ctx: McpContext, args: { personalTools?: unknown }) {
  await aiAdminGate(ctx, true);
  const value = args.personalTools;
  if (value !== "allowed" && value !== "company_only") {
    throw new McpToolError('personalTools must be "allowed" or "company_only"', { code: "invalid" });
  }
  const orgId = ctx.auth.organizationId;
  const { signedOut } = await setPersonalTools(orgId, value, ctx.auth.userId);
  return { ...aiView(await readAiSettings(orgId), await signOutPreview(orgId)), signedOut };
}
