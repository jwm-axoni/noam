import { mcpWriteCheck } from "../egress/policy.js";
import { sweepOrg } from "../governance/sweep.js";
import { McpToolError, egressGate, type McpContext } from "../mcp/service.js";
import { mcpFolderScope } from "../permissions/mcp-access.js";
import { orgRole, vaultOrg } from "../permissions/lookup.js";
import { TypeValidationError, parseTypeName, parseTypeProperties, typeKey } from "./defs.js";
import { deleteTypeDef, listTypeDefs, readTypeDef, saveTypeDef, type StoredType } from "./store.js";

/**
 * The MCP side of page types (migration 053): list_types, save_type and
 * delete_type. They make exactly the changes the web's type window makes,
 * through the same validation and the same store.
 *
 * Reading the definitions is open to any credential of the workspace: they
 * are the workspace's structure (a type's name and the properties it asks
 * for), not any page's text, and an agent needs them to make a page that
 * files itself. Changing one is an owner/admin action on the web, so here it
 * is a person's own token (or OAuth) whose role is owner/admin, or an agent
 * token one of them minted, and the token must be allowed to change things
 * across the whole vault. A service identity has no person behind it and
 * changes nothing; neither does the web Ask.
 *
 * A type's name and property names are the agent's own words, shown to every
 * member (and to every other token through `list_types`). A run that has read
 * a managed space may not write outside it (`managed_taint`), and a type is
 * outside every space, so a tainted run cannot save one. Deleting one carries
 * no words and is not gated, like removing a News post.
 */

async function inWorkspace(ctx: McpContext, vaultId: string): Promise<string> {
  const orgId = await vaultOrg(vaultId);
  if (!orgId || orgId !== ctx.auth.organizationId) throw new McpToolError(`Unknown vault: ${vaultId}`, { code: "not_found" });
  return orgId;
}

async function adminGate(ctx: McpContext): Promise<void> {
  const { auth } = ctx;
  if (auth.kind === "service" || auth.channel === "ask") {
    throw new McpToolError("Types are changed by people and their agents; this credential has no person behind it", {
      code: "forbidden",
    });
  }
  const role = await orgRole(auth.organizationId, auth.userId);
  if (role !== "owner" && role !== "admin") {
    throw new McpToolError("Only a workspace owner or admin, or an agent one of them set up, can change types", {
      code: "forbidden",
    });
  }
  if ((await mcpFolderScope(auth, null)) !== "edit") {
    throw new McpToolError("This token cannot change things across the whole vault, so it cannot change types", {
      code: "forbidden",
    });
  }
}

function shown(t: StoredType) {
  const required = t.properties.filter((p) => p.required).map((p) => p.key);
  return {
    type: t.name,
    properties: t.properties,
    // How a page comes to be of this type, in words an agent can act on.
    filedWhen:
      required.length > 0
        ? `A page says "type: ${t.name}", or has no type and has a value for: ${required.join(", ")}`
        : `A page says "type: ${t.name}"`,
    updatedAt: t.updatedAt,
  };
}

function toolError(err: unknown): never {
  if (err instanceof TypeValidationError) throw new McpToolError(err.message, { code: "invalid", data: { code: err.code } });
  throw err;
}

export async function listTypesTool(ctx: McpContext, vaultId: string) {
  await inWorkspace(ctx, vaultId);
  return { types: (await listTypeDefs(vaultId)).map(shown) };
}

export async function saveTypeTool(ctx: McpContext, vaultId: string, args: { name: string; properties: unknown }) {
  const orgId = await inWorkspace(ctx, vaultId);
  await adminGate(ctx);
  await egressGate(() => mcpWriteCheck(ctx.auth, null, [], "save_type"));
  let saved: StoredType;
  try {
    const name = parseTypeName(args.name);
    saved = await saveTypeDef(vaultId, ctx.auth.userId, name, parseTypeProperties(args.properties ?? []));
  } catch (err) {
    toolError(err);
  }
  await sweepOrg(orgId);
  return shown(saved);
}

export async function deleteTypeTool(ctx: McpContext, vaultId: string, name: string) {
  const orgId = await inWorkspace(ctx, vaultId);
  await adminGate(ctx);
  const key = typeKey(name);
  if (!(await readTypeDef(vaultId, key)) || !(await deleteTypeDef(vaultId, key))) {
    throw new McpToolError(`Unknown type: ${name}`, { code: "not_found" });
  }
  await sweepOrg(orgId);
  return { deleted: name };
}
