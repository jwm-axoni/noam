import { mcpWriteCheck } from "../egress/policy.js";
import { McpToolError, egressGate, type McpContext } from "../mcp/service.js";
import { mcpFolderScope } from "../permissions/mcp-access.js";
import { PolicyValidationError } from "../governance/policy.js";
import { applyKbSettings, kbSettingsView } from "./base-settings-api.js";
import {
  canManageKnowledgeBase,
  checkKbRefs,
  parseKbSettings,
  readKbSettings,
  readKnowledgeBase,
  type KnowledgeBaseRow,
} from "./base-settings.js";

/**
 * MCP: `get_knowledge_base_settings` and `update_knowledge_base_settings`, the
 * same read and write as the web's Space settings › Knowledge base tab
 * (`base-settings-api.ts`), so an agent can do what a person does there.
 *
 * Who: the caller must be able to manage the knowledge base (workspace owner
 * or admin, or the team's leads), exactly as on the web. A person's own token
 * or OAuth session acts as them; an agent token acts as its minter and also
 * needs edit scope on the knowledge base's folder (view for the read). A
 * service identity has no person behind it and is refused.
 */

async function gate(
  ctx: McpContext,
  folderId: string,
  need: "view" | "edit",
): Promise<{ kb: KnowledgeBaseRow; manage: "admin" | "lead" }> {
  if (ctx.auth.kind === "service") {
    throw new McpToolError("Knowledge base settings are changed by people or their agents, not service identities", {
      code: "forbidden",
    });
  }
  const kb = await readKnowledgeBase(folderId);
  if (!kb || kb.orgId !== ctx.auth.organizationId) {
    throw new McpToolError(`Unknown knowledge base: ${folderId}`, { code: "not_found" });
  }
  const scope = await mcpFolderScope(ctx.auth, kb.folderId);
  if (scope === "none" || (need === "edit" && scope !== "edit")) {
    throw new McpToolError("This token's scope does not cover that knowledge base", { code: "forbidden" });
  }
  const manage = await canManageKnowledgeBase(ctx.auth.userId, kb);
  if (!manage) {
    throw new McpToolError(
      "Only a workspace owner or admin, or the team's leads, can see or change this knowledge base's settings",
      { code: "forbidden" },
    );
  }
  return { kb, manage };
}

/** The agent-facing shape: the web's view without the people directory unless asked. */
function forAgents<T extends { directory: unknown }>(view: T, includeDirectory: boolean) {
  if (includeDirectory) return view;
  const { directory: _directory, ...rest } = view;
  return rest;
}

export async function getKnowledgeBaseSettingsTool(ctx: McpContext, folderId: string, includeDirectory: boolean) {
  const { kb, manage } = await gate(ctx, folderId, "view");
  return forAgents(
    await kbSettingsView(kb, ctx.auth.userId, manage, { livePaths: ctx.auth.kind !== "agent" }),
    includeDirectory,
  );
}

/**
 * `changes` holds only the fields to change; the rest keep their stored
 * values. `reviewers: null` goes back to the default (the team's leads),
 * `typeRules` replaces the whole list.
 */
export async function updateKnowledgeBaseSettingsTool(
  ctx: McpContext,
  folderId: string,
  changes: Record<string, unknown>,
) {
  const { kb, manage } = await gate(ctx, folderId, "edit");
  // A settings write is a write into the knowledge base's folder: run taint
  // from managed content read elsewhere refuses it like an edit there.
  await egressGate(() => mcpWriteCheck(ctx.auth, kb.folderId, [], "update_knowledge_base_settings"));
  const before = await readKbSettings(kb.folderId);
  const { updatedBy: _by, updatedAt: _at, ...stored } = before;
  let next;
  try {
    next = await checkKbRefs(kb.orgId, parseKbSettings({ ...stored, ...changes }), before.reviewers);
  } catch (err) {
    if (err instanceof PolicyValidationError) {
      throw new McpToolError(err.message, { code: "invalid", data: { code: err.code } });
    }
    throw err;
  }
  const view = await applyKbSettings(
    kb,
    before,
    next,
    ctx.auth.userId,
    { disconnectDoc: ctx.disconnectDoc, onAclChanged: ctx.onAclChanged },
    manage,
    { livePaths: ctx.auth.kind !== "agent" },
  );
  return forAgents(view, false);
}
