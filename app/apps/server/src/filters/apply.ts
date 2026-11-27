import type pg from "pg";
import { approvalState } from "../approvals/state.js";
import { pool } from "../db/pool.js";
import { noteTeams } from "../groups/note-teams.js";
import { frontmatterTags } from "../knowledge/markdown.js";
import { typeReader } from "../pagetypes/store.js";
import { isHiddenHead, scanHeads } from "../registry/note-kinds.js";
import {
  FilterValidationError,
  OWNER_ME,
  WINDOW_DAYS,
  rowStatus,
  type FilterRule,
  type FilterWindow,
} from "./rules.js";

/**
 * Saved filters against the database: which notes meet a filter's rules, and
 * which values a person can pick for one.
 *
 * Everything here works on a set of note ids the CALLER already resolved (the
 * readable set, narrowed to a space, minus hidden kinds). It only ever takes
 * ids away, and every name it returns (a type, a tag, a team, an owner) is
 * read off those notes, so a filter can neither show a page its owner cannot
 * read nor name something only such a page carries.
 *
 * Each rule reads a page the way a list row does, so a filter and the rows it
 * lists agree: `type` is a frontmatter `type` value (`/types`), `team` the
 * group whose grant reaches the page most closely (`noteTeams`), `status` the
 * row's pill (`rowStatus`), `owner` the page's creator, `tag` a frontmatter
 * tag in any case, `updated` the last edit.
 */

type Queryable = Pick<pg.Pool, "query">;

export interface FilterContext {
  vaultId: string;
  orgId: string;
  /** Whose filter this is: what "me" means in an owner rule. */
  userId: string;
}

/** The ids among `ids` one rule's value is true of (before `is_not` turns it around). */
async function matching(ctx: FilterContext, ids: string[], rule: FilterRule, db: Queryable): Promise<Set<string>> {
  const hit = new Set<string>();
  switch (rule.field) {
    case "type": {
      // A page's types as the Types list reads them (what it says, else the type it is filed as).
      const reader = await typeReader(ctx.vaultId, db);
      await scanHeads(ids, reader.needles, (id, head) => {
        if (reader.is(head, rule.value)) hit.add(id);
      }, ctx.vaultId, db);
      break;
    }
    case "tag": {
      const want = rule.value.replace(/^#+/, "").toLowerCase();
      await scanHeads(ids, "tags", (id, head) => {
        if (frontmatterTags(head).some((t) => t.toLowerCase() === want)) hit.add(id);
      }, ctx.vaultId, db);
      break;
    }
    case "team":
      for (const [doc, team] of await noteTeams(ctx.orgId, ids, db)) if (team.id === rule.value) hit.add(doc);
      break;
    case "owner": {
      const { rows } = await db.query<{ id: string }>(
        "SELECT id FROM notes WHERE id = ANY($1::text[]) AND created_by = $2",
        [ids, rule.value === OWNER_ME ? ctx.userId : rule.value],
      );
      for (const r of rows) hit.add(r.id);
      break;
    }
    case "updated": {
      const { rows } = await db.query<{ id: string }>(
        `SELECT id FROM notes
          WHERE id = ANY($1::text[]) AND COALESCE(last_edited_at, updated_at) >= now() - make_interval(days => $2::int)`,
        [ids, WINDOW_DAYS[rule.value as FilterWindow]],
      );
      for (const r of rows) hit.add(r.id);
      break;
    }
    case "status": {
      // The same three facts `/notes-list` joins for a row, for every id at once.
      const { rows } = await db.query<{
        id: string;
        freshness: string | null;
        approval_revision: string | null;
        live_revision: string | null;
      }>(
        `SELECT n.id, CASE WHEN pol.org_id IS NOT NULL THEN f.state END AS freshness,
                ap.revision AS approval_revision, ks.source_revision AS live_revision
           FROM notes n
           JOIN vaults v ON v.id = n.vault_id
           LEFT JOIN governance_policies pol ON pol.org_id = v.organization_id
           LEFT JOIN note_freshness f ON f.doc_id = n.id
           LEFT JOIN note_knowledge_state ks ON ks.doc_id = n.id
           LEFT JOIN LATERAL (
             SELECT a.revision FROM note_approvals a WHERE a.doc_id = n.id ORDER BY a.id DESC LIMIT 1
           ) ap ON true
          WHERE n.id = ANY($1::text[])`,
        [ids],
      );
      for (const r of rows) {
        if (rowStatus(r.freshness, approvalState(r.approval_revision, r.live_revision)) === rule.value) hit.add(r.id);
      }
      break;
    }
  }
  return hit;
}

/**
 * The notes among `ids` that meet EVERY rule, in `ids`' order. Never adds an id.
 *
 * `textHits`, when given, collects every note a type or tag rule's value was
 * TRUE of, whichever way the rule points: "Tag is not benefits" leaves those
 * pages out, and leaving them out says what their frontmatter holds just as
 * listing them would. A caller that must account for text it disclosed (an
 * agent's `list_notes`) records them along with the pages it returns.
 */
export async function applyFilterRules(
  ctx: FilterContext,
  ids: string[],
  rules: readonly FilterRule[],
  db: Queryable = pool,
  textHits?: Set<string>,
): Promise<string[]> {
  let out = ids;
  for (const rule of rules) {
    if (out.length === 0) break;
    const hit = await matching(ctx, out, rule, db);
    if (textHits && (rule.field === "type" || rule.field === "tag")) for (const id of hit) textHits.add(id);
    out = out.filter((id) => hit.has(id) !== (rule.op === "is_not"));
  }
  return out;
}

export interface FilterOptions {
  types: string[];
  tags: string[];
  teams: Array<{ id: string; name: string }>;
  owners: Array<{ id: string; name: string }>;
}

export const FILTER_OPTION_TYPES_MAX = 100;
export const FILTER_OPTION_TAGS_MAX = 200;
export const FILTER_OPTION_OWNERS_MAX = 200;

/**
 * What a rule can be about, read off the notes in `ids`: their types and tags
 * (most used first), the teams their rows name and the people who made them
 * (by name). The New filter window's pickers, and the only teams and people a
 * rule may name (`checkFilterRules`).
 *
 * `nameIds` is the set teams and people are read off when it is wider than
 * `ids`: an agent is not offered a managed page's types and tags (they are
 * that page's text), but which team a page belongs to and who made it are not
 * its text, so a team whose pages are all managed can still be named.
 */
export async function filterOptions(
  ctx: FilterContext,
  ids: string[],
  db: Queryable = pool,
  nameIds: string[] = ids,
): Promise<FilterOptions> {
  if (ids.length === 0 && nameIds.length === 0) return { types: [], tags: [], teams: [], owners: [] };
  const types = new Map<string, number>();
  // Tags are one tag whatever the case; the first spelling met is the one shown.
  const tags = new Map<string, { tag: string; n: number }>();
  if (ids.length > 0) {
    const reader = await typeReader(ctx.vaultId, db);
    await scanHeads(ids, reader.needles, (_id, head) => {
      for (const t of new Set(reader.typesOf(head) ?? [])) if (t.trim() !== "") types.set(t, (types.get(t) ?? 0) + 1);
    }, ctx.vaultId, db);
    await scanHeads(ids, "tags", (_id, head) => {
      if (isHiddenHead(head)) return;
      for (const t of frontmatterTags(head)) {
        const key = t.toLowerCase();
        const seen = tags.get(key);
        if (seen) seen.n += 1;
        else tags.set(key, { tag: t, n: 1 });
      }
    }, ctx.vaultId, db);
  }
  const teams = new Map<string, string>();
  let owners: Array<{ id: string; name: string }> = [];
  if (nameIds.length > 0) {
    for (const team of (await noteTeams(ctx.orgId, nameIds, db)).values()) teams.set(team.id, team.name);
    ({ rows: owners } = await db.query<{ id: string; name: string }>(
      `SELECT u.id, u.name FROM "user" u
        WHERE u.id IN (SELECT DISTINCT created_by FROM notes WHERE id = ANY($1::text[]) AND created_by IS NOT NULL)
        ORDER BY lower(u.name), u.id LIMIT $2`,
      [nameIds, FILTER_OPTION_OWNERS_MAX],
    ));
  }
  const byCount = <T>(m: Map<string, T>, n: (v: T) => number, name: (k: string, v: T) => string, max: number) =>
    [...m]
      .sort((a, b) => n(b[1]) - n(a[1]) || (a[0] < b[0] ? -1 : 1))
      .slice(0, max)
      .map(([k, v]) => name(k, v));
  return {
    types: byCount(types, (v) => v, (k) => k, FILTER_OPTION_TYPES_MAX),
    tags: byCount(tags, (v) => v.n, (_k, v) => v.tag, FILTER_OPTION_TAGS_MAX),
    teams: [...teams].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || (a.id < b.id ? -1 : 1)),
    owners,
  };
}

/**
 * A rule may only name a team or a person the caller's own pages already show
 * them (`options`), so saving a filter can never be used to ask "is there a
 * team with this id" or to read back a name. `keep` lets an edit carry rules
 * the stored filter already had, whatever became of that team or person.
 */
export function checkFilterRules(rules: readonly FilterRule[], options: FilterOptions, keep: readonly FilterRule[] = []): void {
  const kept = (r: FilterRule) => keep.some((k) => k.field === r.field && k.value === r.value);
  for (const r of rules) {
    if (r.field === "team" && !options.teams.some((t) => t.id === r.value) && !kept(r)) {
      throw new FilterValidationError("unknown_team", "That team is not one your pages belong to");
    }
    if (r.field === "owner" && r.value !== OWNER_ME && !options.owners.some((o) => o.id === r.value) && !kept(r)) {
      throw new FilterValidationError("unknown_person", "That person owns none of the pages you can open");
    }
  }
}

/**
 * The name behind each team and owner rule, for showing a stored filter:
 * `"<field>:<value>"` → name. Like the options, a name is read off the notes in
 * `ids` (what the caller reads now): a team is named only while one of those
 * pages still belongs to it, a person only while they made one of them (the
 * caller always sees their own name). A team or person the caller can no
 * longer see has no entry, exactly like one that is gone, so a stored rule
 * never keeps reporting a name its owner has lost sight of.
 */
export async function ruleLabels(
  ctx: FilterContext,
  rules: readonly FilterRule[],
  ids: readonly string[],
  db: Queryable = pool,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const teamIds = new Set(rules.filter((r) => r.field === "team").map((r) => r.value));
  const userIds = [...new Set(rules.filter((r) => r.field === "owner" && r.value !== OWNER_ME).map((r) => r.value))];
  if (teamIds.size > 0 && ids.length > 0) {
    for (const team of (await noteTeams(ctx.orgId, [...ids], db)).values()) {
      if (teamIds.has(team.id)) out.set(`team:${team.id}`, team.name);
    }
  }
  if (userIds.length > 0) {
    const { rows } = await db.query<{ id: string; name: string }>(
      `SELECT u.id, u.name FROM "user" u
        WHERE u.id = ANY($1::text[])
          AND (u.id = $2 OR EXISTS (SELECT 1 FROM notes n WHERE n.id = ANY($3::text[]) AND n.created_by = u.id))`,
      [userIds, ctx.userId, [...ids]],
    );
    for (const r of rows) out.set(`owner:${r.id}`, r.name);
  }
  return out;
}

/** Does showing these rules need a name at all? (Most filters name no team and no person.) */
export function rulesNeedNames(rules: readonly FilterRule[]): boolean {
  return rules.some((r) => r.field === "team" || (r.field === "owner" && r.value !== OWNER_ME));
}
