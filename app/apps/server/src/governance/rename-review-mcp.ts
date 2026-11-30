import { McpToolError, type McpContext } from "../mcp/service.js";
import { mcpFolderScope } from "../permissions/mcp-access.js";
import { vaultOrg } from "../permissions/lookup.js";
import {
  SpaceRefError,
  canManageSpace,
  resolveSpace,
  spaceRenameReviewView,
  writeSpaceRenameReview,
  auditRenameReview,
} from "./rename-review.js";

/**
 * MCP: `get_rename_review` and `set_rename_review`, the same read and write as
 * the web's Space settings › Verified pages (`http/routes/rename-review.ts`):
 * whether renaming a verified page in a space sends it back to review.
 *
 * Who: a person's own token or OAuth acts as them, an agent token as its
 * minter. Reading is any of them; changing it needs what the web needs
 * (workspace owner or admin; for a team's space also its space admins) and a
 * token that can edit across the whole vault (a team space is a filter over
 * the vault, not a folder the token could be scoped to). A service identity
 * and the web Ask have no person behind them and are refused.
 */

async function context(ctx: McpContext, vaultId: string, teamGroupId: string | undefined) {
  const { auth } = ctx;
  if (auth.kind === "service" || auth.channel === "ask") {
    throw new McpToolError("Space settings are read and changed by people and their agents; this credential has no person behind it", {
      code: "forbidden",
    });
  }
  const orgId = await vaultOrg(vaultId);
  if (!orgId || orgId !== auth.organizationId) throw new McpToolError(`Unknown vault: ${vaultId}`, { code: "not_found" });
  try {
    return { orgId, userId: auth.userId, resolved: await resolveSpace(orgId, vaultId, teamGroupId) };
  } catch (err) {
    if (err instanceof SpaceRefError) {
      throw new McpToolError(err.message, { code: err.status === 404 ? "not_found" : "invalid", data: { code: err.code } });
    }
    throw err;
  }
}

export async function getRenameReviewTool(ctx: McpContext, vaultId: string, teamGroupId: string | undefined) {
  const { orgId, userId, resolved } = await context(ctx, vaultId, teamGroupId);
  return spaceRenameReviewView(orgId, resolved, userId);
}

export async function setRenameReviewTool(
  ctx: McpContext,
  vaultId: string,
  teamGroupId: string | undefined,
  renamesNeedReview: unknown,
) {
  if (typeof renamesNeedReview !== "boolean") throw new McpToolError("Argument renamesNeedReview must be a boolean");
  const { orgId, userId, resolved } = await context(ctx, vaultId, teamGroupId);
  if (!(await canManageSpace(userId, orgId, resolved.space.groupId))) {
    throw new McpToolError(
      resolved.kind === "team"
        ? "Only workspace owners and admins, or this space's admins, can change this"
        : "Only workspace owners and admins can change this",
      { code: "forbidden", data: { code: "not_space_admin" } },
    );
  }
  if ((await mcpFolderScope(ctx.auth, null)) !== "edit") {
    throw new McpToolError("This token cannot change things across the whole vault, so it cannot change space settings", {
      code: "forbidden",
    });
  }
  await writeSpaceRenameReview(orgId, resolved.space, renamesNeedReview, userId);
  await auditRenameReview(userId, orgId, resolved, renamesNeedReview);
  return spaceRenameReviewView(orgId, resolved, userId);
}
