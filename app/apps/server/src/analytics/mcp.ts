import { pool } from "../db/pool.js";
import { mcpReadEgress, mcpWriteCheck } from "../egress/policy.js";
import { aiGovernance } from "../governance/ai.js";
import { McpToolError, egressGate, type McpContext } from "../mcp/service.js";
import { mcpDocPermission, mcpReadableDocsInVault, mcpScopeIsVaultWide } from "../permissions/mcp-access.js";
import { orgRole } from "../permissions/lookup.js";
import { orgUsage, pageActivity, parseFeedback, parseWindow, setPageFeedback, FeedbackError } from "./store.js";

/**
 * The MCP side of page and usage analytics (src/analytics/): the same numbers
 * the web's Activity tab and the Usage report show, and the same helpful vote.
 *
 * get_page_activity: any credential that can read the page. Names (who viewed,
 * the notes left with a "no") only when the credential's person is the page's
 * owner or a workspace owner/admin; a service identity has no person and never
 * gets names. No page text is returned.
 * get_usage_report: a person's own token/OAuth with the owner/admin role, or an
 * agent token such a person minted whose scope is every vault of the
 * workspace. Pages it names are only pages the TOKEN reads.
 * rate_page: votes as the credential's person (a person's own token, OAuth, or
 * an agent token they minted); a service identity and the Ask cannot vote.
 */

function personOnly(ctx: McpContext, what: string): void {
  if (ctx.auth.kind === "service" || ctx.auth.channel === "ask") {
    throw new McpToolError(`${what} belongs to a person; this credential has no person behind it`, { code: "forbidden" });
  }
}

async function locate(ctx: McpContext, docId: string) {
  const { rows } = await pool.query<{ vault_id: string; folder_id: string | null; created_by: string | null; organization_id: string }>(
    `SELECT n.vault_id, n.folder_id, n.created_by, v.organization_id FROM notes n JOIN vaults v ON v.id = n.vault_id
      WHERE n.id = $1 AND n.deleted_at IS NULL`,
    [docId],
  );
  const note = rows[0];
  if (!note || note.organization_id !== ctx.auth.organizationId || (await mcpDocPermission(ctx.auth, docId)) === "none") {
    throw new McpToolError(`Unknown note: ${docId}`, { code: "not_found" });
  }
  return note;
}

function windowArg(raw: unknown) {
  const days = parseWindow(raw);
  if (!days) throw new McpToolError("days must be 7, 30 or 90");
  return days;
}

export async function getPageActivityTool(ctx: McpContext, docId: string, rawDays: unknown) {
  const days = windowArg(rawDays);
  const note = await locate(ctx, docId);
  // Gated like every other MCP read of a page: a managed page needs an
  // approved model, and a stale page the AI policy hides stays hidden.
  await egressGate(() => mcpReadEgress(ctx.auth, [docId], "get_page_activity"));
  const gov = await aiGovernance(ctx.auth.organizationId, [docId]);
  if (gov?.isHidden(docId)) {
    throw new McpToolError(
      "stale_hidden: this note is stale and this vault's policy keeps stale notes from AI reads until it is reviewed",
      { code: "forbidden", data: { code: "stale_hidden", freshness: gov.freshness(docId) } },
    );
  }
  let showNames = false;
  if (ctx.auth.kind !== "service" && ctx.auth.channel !== "ask") {
    if (note.created_by === ctx.auth.userId) showNames = true;
    else {
      const role = await orgRole(ctx.auth.organizationId, ctx.auth.userId);
      showNames = role === "owner" || role === "admin";
    }
  }
  const a = await pageActivity({ docId, viewerId: ctx.auth.userId, days, showNames });
  return { docId, ...a };
}

export async function getUsageReportTool(ctx: McpContext, rawDays: unknown) {
  const days = windowArg(rawDays);
  personOnly(ctx, "The usage report");
  const role = await orgRole(ctx.auth.organizationId, ctx.auth.userId);
  if (role !== "owner" && role !== "admin") {
    throw new McpToolError("The usage report is for workspace owners and admins", { code: "forbidden" });
  }
  const { rows } = await pool.query<{ id: string; name: string }>("SELECT id, name FROM vaults WHERE organization_id = $1", [
    ctx.auth.organizationId,
  ]);
  const readable = new Set<string>();
  for (const v of rows) {
    // An agent token stands in for the admin only when it reaches all of the workspace.
    if (!(await mcpScopeIsVaultWide(ctx.auth, v.id))) {
      throw new McpToolError("The usage report covers the whole workspace; this token reaches only part of it", { code: "forbidden" });
    }
    for (const id of await mcpReadableDocsInVault(ctx.auth, v.id)) readable.add(id);
  }
  return orgUsage({ orgId: ctx.auth.organizationId, days, vaultNames: new Map(rows.map((r) => [r.id, r.name])), readable });
}

export async function ratePageTool(ctx: McpContext, docId: string, helpful: unknown, note: unknown) {
  personOnly(ctx, "A helpful vote");
  let parsed: ReturnType<typeof parseFeedback>;
  try {
    parsed = parseFeedback({ helpful, note });
  } catch (e) {
    if (e instanceof FeedbackError) throw new McpToolError(e.message);
    throw e;
  }
  const row = await locate(ctx, docId);
  await egressGate(() => mcpReadEgress(ctx.auth, [docId], "rate_page"));
  // A note is words an agent writes, so a run tainted by a managed read may
  // only leave one on a page inside that space.
  if (parsed.note) await egressGate(() => mcpWriteCheck(ctx.auth, row.folder_id, [docId], "rate_page"));
  const r = await setPageFeedback({ docId, userId: ctx.auth.userId, vaultId: row.vault_id, ...parsed });
  return { docId, helpful: r.helpful };
}
