import { pool } from "../db/pool.js";
import { managedDocsInVault } from "../egress/policy.js";
import { hiddenStaleDocs } from "../governance/ai.js";
import { McpToolError, type McpContext } from "../mcp/service.js";
import { mcpFolderScope, mcpReadableDocsInVault, mcpScopeIsVaultWide } from "../permissions/mcp-access.js";
import { vaultOrg } from "../permissions/lookup.js";
import { hiddenNotesAmong } from "../registry/note-kinds.js";
import { checkFilterRules, filterOptions, ruleLabels, type FilterContext, type FilterOptions } from "./apply.js";
import {
  FILTER_STATUSES,
  FILTER_WINDOWS,
  FilterValidationError,
  OWNER_ME,
  describeRule,
  parseFilterName,
  parseFilterRules,
  type FilterRule,
} from "./rules.js";
import { createFilter, deleteFilter, listFilters, readFilter, updateFilter, type SavedFilter } from "./store.js";

/**
 * The MCP side of saved filters (migration 052): list_filters, save_filter,
 * delete_filter, and `list_notes`' optional `filterId`. They make exactly the
 * changes the web's Filters group makes, through the same validation and the
 * same store.
 *
 * Whose filters: the token's person. A filter's name and rules are that
 * person's own words about the WHOLE workspace ("Tag is benefits"), so only a
 * credential that stands for all of that person's reach here may use them: a
 * person's own token or OAuth session, or an agent token they minted whose
 * scope is the whole vault ({@link mcpScopeIsVaultWide}). An agent token scoped
 * to some folders or notes is refused, or a filter would tell it tags, types
 * and names from outside its scope. Changing or deleting one also needs the
 * token to be allowed to change things at all (vault-wide `edit`). A service
 * identity has no person behind it and gets nothing; neither does the web Ask.
 *
 * What a rule may name is decided for the TOKEN, off the pages this token can
 * read (`mcpReadableDocsInVault`). Types and tags are a page's own text, so
 * they leave out the pages an AI read would not be served as they are
 * (`hiddenStaleDocs`) and managed pages, whose frontmatter is managed content:
 * a listing must not hand it out untainted. Teams and owners are not a page's
 * text (which team a page belongs to, who made it), so they are read off every
 * page the token reads, and a team whose pages are all managed can still be
 * named, saved and shown by name. A stored rule's team or person is named only
 * while those pages show the name.
 */

async function person(ctx: McpContext, vaultId: string): Promise<void> {
  const { auth } = ctx;
  if (auth.kind === "service" || auth.channel === "ask") {
    throw new McpToolError("Filters belong to a person; this credential has no person behind it", { code: "forbidden" });
  }
  if (!(await mcpScopeIsVaultWide(auth, vaultId))) {
    throw new McpToolError("Filters cover a person's whole workspace; this token reaches only part of it", { code: "forbidden" });
  }
}

/** The person's filter context in a vault of the token's workspace. */
export async function filterContext(ctx: McpContext, vaultId: string): Promise<FilterContext> {
  const orgId = await vaultOrg(vaultId);
  if (!orgId || orgId !== ctx.auth.organizationId) throw new McpToolError(`Unknown vault: ${vaultId}`, { code: "not_found" });
  await person(ctx, vaultId);
  return { vaultId, orgId, userId: ctx.auth.userId };
}

/** A read-only token changes nothing, a person's saved filters included. */
async function mayChange(ctx: McpContext): Promise<void> {
  if ((await mcpFolderScope(ctx.auth, null)) !== "edit") {
    throw new McpToolError("This token is read-only; it cannot change saved filters", { code: "forbidden" });
  }
}

/**
 * The pages a token's filter options are read off: `names` for teams and
 * owners (everything it reads, minus hidden kinds), `text` for types and tags
 * (also minus hidden-stale and managed pages).
 */
async function optionPages(ctx: McpContext, f: FilterContext): Promise<{ names: string[]; text: string[] }> {
  const ids = new Set(await mcpReadableDocsInVault(ctx.auth, f.vaultId));
  if (ids.size === 0) return { names: [], text: [] };
  for (const id of await hiddenNotesAmong([...ids], f.vaultId)) ids.delete(id);
  const names = [...ids];
  for (const id of await hiddenStaleDocs(f.orgId, f.vaultId)) ids.delete(id);
  for (const id of (await managedDocsInVault(f.vaultId)).keys()) ids.delete(id);
  return { names, text: [...ids] };
}

async function shown(f: FilterContext, filters: SavedFilter[], pages: readonly string[]) {
  const names = await ruleLabels(f, filters.flatMap((x) => x.rules), pages);
  return filters.map((x) => {
    const rules = x.rules.map((r) => ({ ...r, text: describeRule(r, names.get(`${r.field}:${r.value}`) ?? null) }));
    return { filterId: x.id, name: x.name, rules, summary: rules.map((r) => r.text).join(" and "), updatedAt: x.updatedAt };
  });
}

function toolError(err: unknown): never {
  if (err instanceof FilterValidationError) throw new McpToolError(err.message, { code: "invalid", data: { code: err.code } });
  throw err;
}

export async function listFiltersTool(ctx: McpContext, vaultId: string) {
  const f = await filterContext(ctx, vaultId);
  const pages = await optionPages(ctx, f);
  const options = await filterOptions(f, pages.text, pool, pages.names);
  return {
    filters: await shown(f, await listFilters(f.vaultId, f.userId), pages.names),
    // What a rule can be about, for save_filter.
    options: {
      type: options.types,
      tag: options.tags,
      team: options.teams.map((t) => t.name),
      owner: [OWNER_ME, ...options.owners.map((o) => o.name)],
      status: [...FILTER_STATUSES],
      updated: [...FILTER_WINDOWS],
    },
  };
}

/** A team or owner given by name (any case) becomes its id; anything else passes through for the checks to refuse. */
function byName(raw: unknown, options: FilterOptions): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map((item) => {
    if (!item || typeof item !== "object" || typeof (item as { value?: unknown }).value !== "string") return item;
    const r = item as { field?: unknown; value: string };
    const v = r.value.trim().toLowerCase();
    if (r.field === "team") {
      const hit = options.teams.find((t) => t.id === r.value) ?? options.teams.find((t) => t.name.toLowerCase() === v);
      return hit ? { ...r, value: hit.id } : r;
    }
    if (r.field === "owner" && v !== OWNER_ME) {
      const hit = options.owners.find((o) => o.id === r.value) ?? options.owners.find((o) => o.name.toLowerCase() === v);
      return hit ? { ...r, value: hit.id } : r;
    }
    return r.field === "owner" ? { ...r, value: OWNER_ME } : r;
  });
}

export async function saveFilterTool(
  ctx: McpContext,
  vaultId: string,
  args: { filterId?: string; name: string; rules: unknown },
) {
  const f = await filterContext(ctx, vaultId);
  await mayChange(ctx);
  const pages = await optionPages(ctx, f);
  const options = await filterOptions(f, pages.text, pool, pages.names);
  const stored = args.filterId ? await readFilter(f.vaultId, f.userId, args.filterId) : null;
  if (args.filterId && !stored) throw new McpToolError(`Unknown filter: ${args.filterId}`, { code: "not_found" });
  let saved: SavedFilter | null;
  try {
    const name = parseFilterName(args.name);
    const rules: FilterRule[] = parseFilterRules(byName(args.rules, options));
    checkFilterRules(rules, options, stored?.rules ?? []);
    saved = stored
      ? await updateFilter(f.vaultId, f.userId, stored.id, name, rules)
      : await createFilter(f.vaultId, f.userId, name, rules);
  } catch (err) {
    toolError(err);
  }
  if (!saved) throw new McpToolError(`Unknown filter: ${args.filterId}`, { code: "not_found" });
  return (await shown(f, [saved], pages.names))[0];
}

export async function deleteFilterTool(ctx: McpContext, vaultId: string, filterId: string) {
  const f = await filterContext(ctx, vaultId);
  await mayChange(ctx);
  if (!(await deleteFilter(f.vaultId, f.userId, filterId))) {
    throw new McpToolError(`Unknown filter: ${filterId}`, { code: "not_found" });
  }
  return { deleted: filterId };
}
