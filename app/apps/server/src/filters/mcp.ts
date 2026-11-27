import { McpToolError, type McpContext } from "../mcp/service.js";
import { mcpReadableDocsInVault } from "../permissions/mcp-access.js";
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
 * Whose filters: the token's person. A person's own token or OAuth session
 * reads and changes that person's filters, and so does an agent token they
 * minted (it works for them). A service identity has no person behind it and
 * gets nothing; neither does the web Ask.
 *
 * What a rule may name is decided for the TOKEN: the types, tags, teams and
 * owners in `options` are read off the pages this token can read
 * (`mcpReadableDocsInVault`, so an agent scoped to one folder learns only that
 * folder's), and an agent token sees a stored rule's team or person by name
 * only when its own pages show that name too.
 */

function person(ctx: McpContext): void {
  const { auth } = ctx;
  if (auth.kind === "service" || auth.channel === "ask") {
    throw new McpToolError("Filters belong to a person; this credential has no person behind it", { code: "forbidden" });
  }
}

/** The person's filter context in a vault of the token's workspace. */
export async function filterContext(ctx: McpContext, vaultId: string): Promise<FilterContext> {
  person(ctx);
  const orgId = await vaultOrg(vaultId);
  if (!orgId || orgId !== ctx.auth.organizationId) throw new McpToolError(`Unknown vault: ${vaultId}`, { code: "not_found" });
  return { vaultId, orgId, userId: ctx.auth.userId };
}

async function optionsFor(ctx: McpContext, f: FilterContext): Promise<FilterOptions> {
  const ids = [...(await mcpReadableDocsInVault(ctx.auth, f.vaultId))];
  const hidden = ids.length > 0 ? await hiddenNotesAmong(ids, f.vaultId) : new Set<string>();
  return filterOptions(f, hidden.size > 0 ? ids.filter((id) => !hidden.has(id)) : ids);
}

async function shown(ctx: McpContext, f: FilterContext, filters: SavedFilter[], options: FilterOptions) {
  // A person's own token reads the names as the web does; an agent only the ones its own pages show.
  const names =
    ctx.auth.kind === "user"
      ? await ruleLabels(f, filters.flatMap((x) => x.rules))
      : new Map<string, string>([
          ...options.teams.map((t) => [`team:${t.id}`, t.name] as const),
          ...options.owners.map((o) => [`owner:${o.id}`, o.name] as const),
        ]);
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
  const options = await optionsFor(ctx, f);
  return {
    filters: await shown(ctx, f, await listFilters(f.vaultId, f.userId), options),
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
  const options = await optionsFor(ctx, f);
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
  return (await shown(ctx, f, [saved], options))[0];
}

export async function deleteFilterTool(ctx: McpContext, vaultId: string, filterId: string) {
  const f = await filterContext(ctx, vaultId);
  if (!(await deleteFilter(f.vaultId, f.userId, filterId))) {
    throw new McpToolError(`Unknown filter: ${filterId}`, { code: "not_found" });
  }
  return { deleted: filterId };
}
