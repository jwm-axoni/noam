import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  checkFilterRules,
  applyFilterRules,
  filterOptions,
  ruleLabels,
  rulesNeedNames,
  type FilterContext,
} from "../../filters/apply.js";
import {
  FilterValidationError,
  MAX_FILTER_BODY_BYTES,
  parseFilterName,
  parseFilterRules,
  type FilterRule,
} from "../../filters/rules.js";
import { createFilter, deleteFilter, listFilters, readFilter, updateFilter, type SavedFilter } from "../../filters/store.js";
import { orgRole, vaultOrg } from "../../permissions/lookup.js";
import { listReadableDocsInVault } from "../../permissions/vault-docs.js";
import { hiddenNotesAmong } from "../../registry/note-kinds.js";
import { getSession } from "../session.js";
import { narrowToScope } from "./sidebar-lists.js";

/**
 * Saved filters (migration 052, src/filters/): a person's own named lists of
 * pages, the web sidebar's "Filters" group. Session only, any member of the
 * vault's workspace (401 / 404 unknown vault / 403 non-member), and always the
 * CALLER's filters: the user id comes from the session, so someone else's
 * filter id is 404 `filter_not_found` like one that never existed.
 *
 *   GET    /api/vaults/:vaultId/filters            { filters: [{ id, name, rules, createdAt, updatedAt }] }
 *   GET    /api/vaults/:vaultId/filters/options    { types, tags, teams, owners }: what a rule can be about
 *   POST   /api/vaults/:vaultId/filters/count      { rules, folderId?, teamGroupId?, subteams? } → { total }
 *   POST   /api/vaults/:vaultId/filters            { name, rules } → 201 the filter
 *   PUT    /api/vaults/:vaultId/filters/:filterId  { name, rules } → the filter
 *   DELETE /api/vaults/:vaultId/filters/:filterId  → { deleted }
 *
 * A rule is `{ field, op, value }` (see `filters/rules.ts`); a read adds
 * `label`, the team's or person's name when the value is an id (null once it
 * is gone). The pages themselves come from `GET …/notes-list?filterId=`.
 *
 * A filter is a view, never a grant. Options and counts are computed over the
 * caller's readable set minus hidden kinds, and a rule may only name a team or
 * a person those pages already show (400 `unknown_team` / `unknown_person`).
 * Refusals are 400 with a `code`, 409 `name_taken` and 413 `body_too_large`.
 */

type FilterEnv = { Variables: { filterCtx: FilterContext } };

/** The pages a filter can be about: what the caller reads, minus hidden kinds. */
async function listable(ctx: FilterContext): Promise<string[]> {
  const ids = [...(await listReadableDocsInVault(ctx.userId, ctx.vaultId))];
  if (ids.length === 0) return ids;
  const hidden = await hiddenNotesAmong(ids, ctx.vaultId);
  return hidden.size > 0 ? ids.filter((id) => !hidden.has(id)) : ids;
}

async function shown(ctx: FilterContext, filters: SavedFilter[]) {
  const rules = filters.flatMap((f) => f.rules);
  // Names come off the pages the caller reads now, so a team or person they lost sight of reads as gone.
  // The readable set as it is: a hidden kind carries no name another page does not, and skipping the
  // hidden-kinds scan keeps the sidebar's read of the filters cheap.
  const labels = rulesNeedNames(rules)
    ? await ruleLabels(ctx, rules, [...(await listReadableDocsInVault(ctx.userId, ctx.vaultId))])
    : new Map<string, string>();
  return filters.map((f) => ({
    ...f,
    rules: f.rules.map((r) => ({ ...r, label: labels.get(`${r.field}:${r.value}`) ?? null })),
  }));
}

function refused(c: Context, err: unknown): Response {
  if (err instanceof FilterValidationError) {
    return c.json({ error: err.message, code: err.code }, err.code === "name_taken" ? 409 : 400);
  }
  throw err;
}

const limit = bodyLimit({
  maxSize: MAX_FILTER_BODY_BYTES,
  onError: (c) => c.json({ error: "That filter is too large", code: "body_too_large" }, 413),
});

/** An optional id in a JSON body: a non-empty string of sane length, else absent. */
function bodyId(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" && v.length <= 256 && !v.includes("\u0000") ? v.trim() : undefined;
}

export function createFilterRoutes(): Hono<FilterEnv> {
  const routes = new Hono<FilterEnv>();

  // Who is asking comes first, on every route: a caller with no session is 401
  // whatever the size of what they sent.
  const gate = async (c: Context<FilterEnv>, next: () => Promise<void>) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId") ?? "";
    const orgId = await vaultOrg(vaultId);
    if (!orgId) return c.json({ error: "Unknown workspace" }, 404);
    if (!(await orgRole(orgId, session.userId))) return c.json({ error: "Not a member of this workspace" }, 403);
    c.set("filterCtx", { vaultId, orgId, userId: session.userId });
    await next();
  };
  routes.use("/vaults/:vaultId/filters", gate);
  routes.use("/vaults/:vaultId/filters/*", gate);

  routes.get("/vaults/:vaultId/filters", async (c) => {
    const ctx = c.get("filterCtx");
    return c.json({ filters: await shown(ctx, await listFilters(ctx.vaultId, ctx.userId)) });
  });

  routes.get("/vaults/:vaultId/filters/options", async (c) => {
    const ctx = c.get("filterCtx");
    return c.json(await filterOptions(ctx, await listable(ctx)));
  });

  routes.post("/vaults/:vaultId/filters/count", limit, async (c) => {
    const ctx = c.get("filterCtx");
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    let rules: FilterRule[];
    try {
      rules = parseFilterRules(body?.rules);
    } catch (err) {
      return refused(c, err);
    }
    // The same space scope `/notes-list` takes, so the number is the list's.
    const ids = await narrowToScope(
      ctx.vaultId,
      ctx.orgId,
      await listable(ctx),
      bodyId(body?.folderId),
      bodyId(body?.teamGroupId),
      body?.subteams === true,
    );
    return c.json({ total: (await applyFilterRules(ctx, ids, rules)).length });
  });

  /** Name and rules of a write, checked: shape, then the teams and people it may name. */
  async function parsed(ctx: FilterContext, body: unknown, keep: readonly FilterRule[] = []) {
    const b = (body ?? {}) as Record<string, unknown>;
    const name = parseFilterName(b.name);
    const rules = parseFilterRules(b.rules);
    if (rulesNeedNames(rules)) {
      checkFilterRules(rules, await filterOptions(ctx, await listable(ctx)), keep);
    }
    return { name, rules };
  }

  routes.post("/vaults/:vaultId/filters", limit, async (c) => {
    const ctx = c.get("filterCtx");
    try {
      const { name, rules } = await parsed(ctx, await c.req.json().catch(() => null));
      const filter = await createFilter(ctx.vaultId, ctx.userId, name, rules);
      return c.json((await shown(ctx, [filter]))[0], 201);
    } catch (err) {
      return refused(c, err);
    }
  });

  routes.put("/vaults/:vaultId/filters/:filterId", limit, async (c) => {
    const ctx = c.get("filterCtx");
    const id = c.req.param("filterId");
    const unknown = () => c.json({ error: "Unknown filter", code: "filter_not_found" }, 404);
    const stored = await readFilter(ctx.vaultId, ctx.userId, id);
    if (!stored) return unknown();
    try {
      const { name, rules } = await parsed(ctx, await c.req.json().catch(() => null), stored.rules);
      const filter = await updateFilter(ctx.vaultId, ctx.userId, id, name, rules);
      return filter ? c.json((await shown(ctx, [filter]))[0]) : unknown();
    } catch (err) {
      return refused(c, err);
    }
  });

  routes.delete("/vaults/:vaultId/filters/:filterId", async (c) => {
    const ctx = c.get("filterCtx");
    const id = c.req.param("filterId");
    if (!(await deleteFilter(ctx.vaultId, ctx.userId, id))) {
      return c.json({ error: "Unknown filter", code: "filter_not_found" }, 404);
    }
    return c.json({ deleted: id });
  });

  return routes;
}
