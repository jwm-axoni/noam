import { pool } from "../db/pool.js";
import { managedDocsInVault, mcpRecordListed } from "../egress/policy.js";
import { hiddenStaleDocs } from "../governance/ai.js";
import { McpToolError, fileNoteUnderType, type McpContext } from "../mcp/service.js";
import { mcpDocPermission, mcpReadableDocsInVault, mcpScopeIsVaultWide } from "../permissions/mcp-access.js";
import { vaultOrg } from "../permissions/lookup.js";
import { setDismissed, toSortList } from "./to-sort.js";

/**
 * The MCP side of the Inbox (src/inbox/): list_inbox and file_page. They make
 * the changes the web's Inbox makes ("File it", "Change", "Leave it without a
 * type"), through the same list and the same frontmatter edit.
 *
 * Whose Inbox: the token's person. "To sort" is that person's own new pages
 * across everything they read, so only a credential that stands for all of
 * their reach may list it: their own token or OAuth session, or an agent token
 * they minted whose scope is the whole vault (the rule saved filters use). A
 * service identity has no person behind it and gets nothing; neither does the
 * web Ask.
 *
 * What is listed is decided for the TOKEN, off the pages it reads, minus the
 * pages an AI read would not be served as they are (`hiddenStaleDocs`) and
 * managed pages: the suggested type is read off a page's frontmatter, which is
 * managed content there, and a listing must not hand it out untainted. No page
 * text is returned, only each page's path, who made it and what it looks like.
 *
 * Filing is a write to the page (`type:` in its frontmatter) behind
 * `edit_note`'s gates, for any credential that can edit the page. Leaving a
 * page without a type changes no page: it is the person's own "not this one".
 */

function personOnly(ctx: McpContext): void {
  if (ctx.auth.kind === "service" || ctx.auth.channel === "ask") {
    throw new McpToolError("The Inbox belongs to a person; this credential has no person behind it", { code: "forbidden" });
  }
}

export async function listInboxTool(ctx: McpContext, vaultId: string) {
  const orgId = await vaultOrg(vaultId);
  if (!orgId || orgId !== ctx.auth.organizationId) throw new McpToolError(`Unknown vault: ${vaultId}`, { code: "not_found" });
  personOnly(ctx);
  if (!(await mcpScopeIsVaultWide(ctx.auth, vaultId))) {
    throw new McpToolError("The Inbox covers a person's whole workspace; this token reaches only part of it", { code: "forbidden" });
  }
  const ids = new Set(await mcpReadableDocsInVault(ctx.auth, vaultId));
  for (const id of await hiddenStaleDocs(orgId, vaultId)) ids.delete(id);
  for (const id of (await managedDocsInVault(vaultId)).keys()) ids.delete(id);
  const list = await toSortList({ vaultId, userId: ctx.auth.userId, ids: [...ids], withExcerpts: false });
  await mcpRecordListed(ctx.auth, list.items.map((i) => i.docId), "list_inbox");
  return {
    toSort: list.items.map((i) => ({
      docId: i.docId,
      path: i.relPath,
      createdAt: i.createdAt,
      madeBy: i.by.kind === "agent" ? i.by.name : "you",
      looksLike: i.suggestion?.type ?? null,
    })),
    total: list.total,
    truncated: list.truncated,
    // What file_page can file a page under. Any other name starts a new type.
    types: list.types,
  };
}

export async function filePageTool(ctx: McpContext, docId: string, type: unknown) {
  if (type !== null) return fileNoteUnderType(ctx, docId, type);
  // "Leave it without a type": out of the person's own list, the page untouched.
  personOnly(ctx);
  const { rows } = await pool.query<{ vault_id: string }>("SELECT vault_id FROM notes WHERE id = $1 AND deleted_at IS NULL", [docId]);
  // A page of another workspace is unknown to this credential, as it is to every other tool.
  const inOrg = rows.length > 0 && (await vaultOrg(rows[0].vault_id)) === ctx.auth.organizationId;
  if (!inOrg || (await mcpDocPermission(ctx.auth, docId)) === "none") {
    throw new McpToolError(`Unknown note: ${docId}`, { code: "not_found" });
  }
  // The person's list is theirs to change through the same credentials that may read it.
  if (!(await mcpScopeIsVaultWide(ctx.auth, rows[0].vault_id))) {
    throw new McpToolError("The Inbox covers a person's whole workspace; this token reaches only part of it", { code: "forbidden" });
  }
  await setDismissed(ctx.auth.userId, docId, true);
  return { docId, type: null, leftUnfiled: true };
}
