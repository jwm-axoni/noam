import { Hono, type Context } from "hono";
import type pg from "pg";
import { pool } from "../../db/pool.js";
import { frontmatterEntries, frontmatterTags } from "../../knowledge/markdown.js";
import { revisionOf, type DocWriter } from "../../mcp/doc-writer.js";
import { orgRole } from "../../permissions/lookup.js";
import { effectivePermission } from "../../permissions/resolver.js";
import { listReadableDocsInVault, listVisibleFolders } from "../../permissions/vault-docs.js";
import { EXCERPT_CONCURRENCY, excerptOf, mapLimit } from "../../portal/excerpt.js";
import { getSession } from "../session.js";
import {
  NEEDS_REVIEW_EXCERPT_CHARS,
  NEEDS_REVIEW_EXCERPT_SOURCE_CHARS,
  NEEDS_REVIEW_PEEK_CAP,
} from "./governance.js";
import { hiddenNotesAmong, isHiddenHead, scanHeads } from "../../registry/note-kinds.js";
import { loadTeamTree, subtree } from "../../groups/tree.js";
import { gate as vaultGate, TITLE_SQL } from "./vault-reads.js";
import { noteIcon } from "../../render/presentation.js";

/**
 * Read endpoints behind the web client's sidebar (layout A):
 *
 *   GET /api/vaults/:vaultId/types        vault member: frontmatter `type` values + note counts;
 *                                         ?folderId=&teamGroupId= scope it to one space
 *   GET /api/vaults/:vaultId/notes-list   vault member: ?type=&folderId=&teamGroupId=
 *                                         &sort=updated|title&cursor=&limit= (default 50, max 200)
 *   GET /api/orgs/:orgId/teams            org member: groups/departments that reach
 *                                         something the caller can read; the caller's
 *                                         OWN teams also carry `memberCount` and the
 *                                         visible `folders` their grants sit on (the
 *                                         web's team spaces)
 *
 * All three resolve the caller's readable set FIRST (`listReadableDocsInVault`,
 * once per vault per request) and compute every row, count and name only over
 * it, so a personal space, an item set to Private or a sealed vault never
 * shows up — not as a row, a count, a type or a team. Deleted notes never do.
 * The vault routes share the `vault-reads.ts` gate (401 / 404 unknown vault /
 * 403 non-member); `/teams` answers 403 to a non-member, like the other org
 * routes (`whats-new`, `needs-review`).
 *
 * `type` is the RAW frontmatter `type` key, read exactly like
 * `/properties/:key/values` (`frontmatterEntries`: key case-sensitive, values
 * trimmed, case kept, list members flattened). Hidden kinds (folder companions
 * and generated index pages, `registry/note-kinds.ts`) are skipped by all
 * three, like `/recent`, so `/types` counts, `/teams` counts and the
 * `/notes-list` totals agree.
 */

type Queryable = Pick<pg.Pool, "query">;

export const NOTES_LIST_DEFAULT_LIMIT = 50;
export const NOTES_LIST_MAX_LIMIT = 200;
const MAX_PARAM = 256;

export class ListCursorError extends Error {}

export type NotesListSort = "updated" | "title" | "created" | "name";

/**
 * `sort=title` keys on the first TITLE_KEY_CHARS characters of the title (plus
 * the id), in ORDER BY, the keyset comparison and the cursor alike, so a cursor
 * stays small whatever the title's length.
 */
export const TITLE_KEY_CHARS = 512;
const TITLE_KEY_SQL = `(left(${TITLE_SQL}, ${TITLE_KEY_CHARS}) COLLATE "C")`;
/**
 * `sort=name` keys on what a list row SHOWS: the file name without its folders
 * or its `.md` (the web's `itemTitle`), lowercased so "apple" sits before
 * "Zebra". `sort=title` keys on the index title, which can differ from the
 * name on screen. Same length cap and cursor shape as the title key.
 */
const NAME_KEY_SQL = `(left(lower(regexp_replace(regexp_replace(n.rel_path, '^.*/', ''), '\\.md$', '', 'i')), ${TITLE_KEY_CHARS}) COLLATE "C")`;
/**
 * Decoder bounds, sized to accept anything the encoder emits: `t` is at most
 * TITLE_KEY_CHARS code points (2 UTF-16 units each at worst), `d` a doc id, and
 * the raw cursor their JSON (a control character escapes to 6 bytes, any other
 * code point is at most 4 UTF-8 bytes) in base64url (4/3).
 */
const CURSOR_T_UNITS = TITLE_KEY_CHARS * 2;
const CURSOR_D_UNITS = 1024;
const CURSOR_RAW_CHARS = Math.ceil(((TITLE_KEY_CHARS + CURSOR_D_UNITS) * 6 + 64) / 3) * 4;

/** Keyset position: `t` is epoch MICROseconds (sort=updated|created) or the title/name key (sort=title|name). */
interface ListCursor {
  s: NotesListSort;
  t: string;
  d: string;
}

export function encodeListCursor(c: ListCursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

const PG_BIGINT_MAX = 9223372036854775807n;

/** Validated like the feed cursor (`portal/feed.ts decodeCursor`): a bad one is a 400, never a 500. */
export function decodeListCursor(raw: string, sort: NotesListSort): ListCursor {
  if (raw.length <= CURSOR_RAW_CHARS) {
    try {
      const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<ListCursor> | null;
      if (
        c &&
        typeof c === "object" &&
        c.s === sort &&
        typeof c.t === "string" &&
        typeof c.d === "string" &&
        c.d.length > 0 &&
        c.d.length <= CURSOR_D_UNITS &&
        // Postgres text cannot hold NUL: binding one is a 500, not a 400.
        !c.d.includes("\u0000") &&
        !c.t.includes("\u0000") &&
        (sort === "title" || sort === "name"
          ? c.t.length <= CURSOR_T_UNITS
          : /^-?\d{1,19}$/.test(c.t) && BigInt(c.t) <= PG_BIGINT_MAX && BigInt(c.t) >= -PG_BIGINT_MAX - 1n)
      ) {
        return { s: c.s, t: c.t, d: c.d };
      }
    } catch {
      // fall through
    }
  }
  throw new ListCursorError("Invalid cursor");
}

/** Distinct `type` values of one frontmatter window (null for a hidden-kind note). */
function typesOf(head: string): string[] | null {
  if (isHiddenHead(head)) return null;
  return [...new Set(frontmatterEntries(head).find((e) => e.key === "type")?.values ?? [])];
}

/**
 * CTEs `priv_folders` (every folder at or under an item set Private — an org
 * `denied` row) and `priv_files`, for org param `org`. A group grant reaches
 * nothing there: the resolver drops every org-scoped grant, group grants
 * included, under item-Private (`resolver.ts isDenied`), so a note read by
 * name inside one is not "reachable through" any team.
 */
function privateSql(org: string): string {
  return `priv_folders AS (
       SELECT s.resource_id AS id FROM shares s
        WHERE s.org_id = ${org} AND s.resource_type = 'folder' AND s.principal_type = 'org'
          AND s.principal_id = ${org} AND s.permission = 'denied'
       UNION
       SELECT f.id FROM folders f JOIN priv_folders p ON f.parent_id = p.id
     ),
     priv_files AS (
       SELECT s.resource_id AS id FROM shares s
        WHERE s.org_id = ${org} AND s.resource_type = 'file' AND s.principal_type = 'org'
          AND s.principal_id = ${org} AND s.permission = 'denied'
     )`;
}

/**
 * CTE `reach(gid, doc, permission)`: notes among `$3` (text[]) reached by a
 * view/edit grant of a live group of org `$1` — on the vault (`resource_id` =
 * org), on a folder (its whole subtree) or on the note itself — minus deleted
 * notes and anything under an item set Private. `$2` (text[]) narrows the
 * groups; NULL = every group of the org. Set-based: one statement whatever the
 * number of groups.
 */
const REACH_SQL = `WITH RECURSIVE g AS (
       SELECT id FROM groups
        WHERE org_id = $1 AND deleted_at IS NULL AND ($2::text[] IS NULL OR id = ANY($2::text[]))
     ),
     gs AS (
       SELECT s.principal_id AS gid, s.resource_type AS rt, s.resource_id AS rid, s.permission
         FROM shares s JOIN g ON g.id = s.principal_id
        WHERE s.org_id = $1 AND s.principal_type = 'group' AND s.permission IN ('view', 'edit')
     ),
     sub AS (
       SELECT gs.gid, f.id AS fid, gs.permission FROM gs JOIN folders f ON f.id = gs.rid WHERE gs.rt = 'folder'
       UNION
       SELECT sub.gid, f.id, sub.permission FROM folders f JOIN sub ON f.parent_id = sub.fid
     ),
     raw AS (
       SELECT sub.gid, n.id AS doc, sub.permission
         FROM sub JOIN notes n ON n.folder_id = sub.fid WHERE n.id = ANY($3::text[])
       UNION
       SELECT gs.gid, gs.rid, gs.permission FROM gs WHERE gs.rt = 'file' AND gs.rid = ANY($3::text[])
       UNION
       SELECT gs.gid, x.id, gs.permission
         FROM gs CROSS JOIN unnest($3::text[]) AS x(id) WHERE gs.rt = 'vault' AND gs.rid = $1
     ),
     ${privateSql("$1")},
     reach AS (
       SELECT r.gid, r.doc, r.permission
         FROM raw r JOIN notes n ON n.id = r.doc AND n.deleted_at IS NULL
        WHERE r.doc NOT IN (SELECT id FROM priv_files)
          AND (n.folder_id IS NULL OR n.folder_id NOT IN (SELECT id FROM priv_folders))
     )`;

/** The notes among `ids` that any of these groups' grants reach (bounded by `ids`). */
export async function docsReachedByGroups(
  orgId: string,
  groupIds: string[],
  ids: string[],
  db: Queryable = pool,
): Promise<string[]> {
  if (ids.length === 0 || groupIds.length === 0) return [];
  const { rows } = await db.query<{ doc: string }>(`${REACH_SQL} SELECT DISTINCT doc FROM reach`, [
    orgId,
    groupIds,
    ids,
  ]);
  return rows.map((r) => r.doc);
}

/**
 * Per group of the org, how many of `ids` its grants reach and whether every
 * reaching grant is `view`, aggregated in SQL (one row per group, never one
 * per (group, note)); groups that reach nothing are absent.
 */
async function teamCounts(
  orgId: string,
  userId: string,
  ids: string[],
  db: Queryable = pool,
): Promise<Array<{ id: string; name: string; kind: string; note_count: number; all_view: boolean; is_member: boolean }>> {
  if (ids.length === 0) return [];
  const { rows } = await db.query<{
    id: string;
    name: string;
    kind: string;
    note_count: number;
    all_view: boolean;
    is_member: boolean;
  }>(
    `${REACH_SQL},
     agg AS (
       SELECT gid, count(DISTINCT doc)::int AS note_count, bool_and(permission = 'view') AS all_view
         FROM reach GROUP BY gid
     )
     SELECT gr.id, gr.name, gr.kind, agg.note_count, agg.all_view,
            EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = gr.id AND gm.user_id = $4) AS is_member
       FROM agg JOIN groups gr ON gr.id = agg.gid
      WHERE agg.note_count > 0
      ORDER BY lower(gr.name), gr.id`,
    [orgId, null, ids, userId],
  );
  return rows;
}

/**
 * The team of each note: the live group whose view/edit grant reaches it most
 * closely (a grant on the note, then the nearest folder up, then the vault),
 * ties by name; none under an item set Private (see {@link privateSql}). Every
 * such group reaches a note the caller can read, so it is one `/teams` lists
 * too. ONE query for the whole page.
 */
export async function teamNames(orgId: string, docIds: string[], db: Queryable = pool): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (docIds.length === 0) return out;
  const { rows } = await db.query<{ doc: string; name: string }>(
    `WITH RECURSIVE p AS (SELECT unnest($2::text[]) AS id),
     anc AS (
       SELECT p.id AS doc, n.folder_id AS fid, 1 AS depth
         FROM p JOIN notes n ON n.id = p.id WHERE n.folder_id IS NOT NULL
       UNION ALL
       SELECT anc.doc, f.parent_id, anc.depth + 1
         FROM anc JOIN folders f ON f.id = anc.fid
        WHERE f.parent_id IS NOT NULL AND anc.depth < 256
     ),
     gs AS (
       SELECT s.resource_type AS rt, s.resource_id AS rid, g.name, g.id AS gid
         FROM shares s JOIN groups g ON g.id = s.principal_id AND g.org_id = $1 AND g.deleted_at IS NULL
        WHERE s.org_id = $1 AND s.principal_type = 'group' AND s.permission IN ('view', 'edit')
     ),
     cand AS (
       SELECT p.id AS doc, gs.name, gs.gid, 0 AS depth FROM p JOIN gs ON gs.rt = 'file' AND gs.rid = p.id
       UNION ALL
       SELECT anc.doc, gs.name, gs.gid, anc.depth FROM anc JOIN gs ON gs.rt = 'folder' AND gs.rid = anc.fid
       UNION ALL
       SELECT p.id, gs.name, gs.gid, 1000000 FROM p JOIN gs ON gs.rt = 'vault' AND gs.rid = $1
     ),
     ${privateSql("$1")}
     SELECT DISTINCT ON (c.doc) c.doc, c.name
       FROM cand c JOIN notes n ON n.id = c.doc
      WHERE c.doc NOT IN (SELECT id FROM priv_files)
        AND (n.folder_id IS NULL OR n.folder_id NOT IN (SELECT id FROM priv_folders))
      ORDER BY c.doc, c.depth, lower(c.name), c.gid`,
    [orgId, docIds],
  );
  for (const r of rows) out.set(r.doc, r.name);
  return out;
}

async function vaultOrgId(vaultId: string, db: Queryable = pool): Promise<string> {
  const { rows } = await db.query<{ organization_id: string }>(
    "SELECT organization_id FROM vaults WHERE id = $1",
    [vaultId],
  );
  return rows[0].organization_id;
}

function badRequest(c: Context, code: string, error: string) {
  return c.json({ error, code }, 400);
}

/**
 * An optional short string query param; `undefined` when absent or blank,
 * `null` when too long or holding a NUL (which Postgres text refuses).
 */
function optionalParam(c: Context, name: string): string | undefined | null {
  const raw = c.req.query(name);
  if (raw === undefined) return undefined;
  const v = raw.trim();
  if (v === "") return undefined;
  return v.length > MAX_PARAM || v.includes("\u0000") ? null : v;
}

/** `subteams`: only `1` / `0` / absent; anything else is a 400 (null here). */
function subteamsParam(c: Context): boolean | null {
  const raw = c.req.query("subteams");
  if (raw === undefined || raw === "" || raw === "0") return false;
  return raw === "1" ? true : null;
}

/** How much of a note `?properties=1` reads for its frontmatter (more than an excerpt needs). */
export const PROPERTIES_SOURCE_CHARS = 32_768;

/** Per-note caps on what `?properties=1` returns, so one odd note cannot bloat a page. */
export const LIST_PROPERTY_KEYS_MAX = 30;
export const LIST_PROPERTY_VALUES_MAX = 20;
export const LIST_PROPERTY_VALUE_CHARS = 200;

/**
 * A note's flat frontmatter for the table/board views, read exactly like
 * `/properties/:key/values` (`frontmatterEntries`), minus `noam_*` markers,
 * capped per {@link LIST_PROPERTY_KEYS_MAX} and friends.
 */
export function listProperties(text: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  let keys = 0;
  for (const { key, values } of frontmatterEntries(text)) {
    if (key.startsWith("noam_") || Object.hasOwn(out, key)) continue;
    if (++keys > LIST_PROPERTY_KEYS_MAX) break;
    out[key] = values.slice(0, LIST_PROPERTY_VALUES_MAX).map((v) => v.slice(0, LIST_PROPERTY_VALUE_CHARS));
  }
  return out;
}

/** At most this many tags per row of the list (the View menu groups and shows them). */
export const LIST_TAGS_MAX = 8;

/**
 * A row's frontmatter `tags`, read exactly like `/tags` and the desktop's index
 * (`frontmatterTags`: a list, or one string split on commas and spaces; numbers
 * and booleans are no tags), then distinct ignoring case and capped.
 */
export function listTags(text: string): string[] {
  const out: string[] = [];
  for (const tag of frontmatterTags(text)) {
    const t = tag.slice(0, LIST_PROPERTY_VALUE_CHARS);
    if (!out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t);
    if (out.length >= LIST_TAGS_MAX) break;
  }
  return out;
}

export type ListApproval = "approved" | "draft" | "none";

/**
 * A list item's approval: none without an approval row, approved when the live
 * revision equals the approved one, else draft (an unknown live revision is a
 * draft). Shared with `/search`, so both lists say the same thing.
 */
export function approvalState(approvalRevision: string | null, liveRevision: string | null): ListApproval {
  return approvalRevision === null ? "none" : liveRevision === approvalRevision ? "approved" : "draft";
}

export interface SidebarListDeps {
  docWriter: Pick<DocWriter, "peekContent">;
}

interface PageRow {
  id: string;
  rel_path: string;
  title: string;
  name: string;
  at: Date;
  at_us: string;
  created_us: string;
  owner_name: string | null;
  freshness: string | null;
  approval_revision: string | null;
  approved_at: Date | null;
  live_revision: string | null;
  head: string | null;
  props_head: string | null;
  total: number;
}

/**
 * The notes among `ids` inside one space: a folder's subtree (`folderId`) and/or
 * what one group's grants reach (`teamGroupId`). Both narrow, never widen; the
 * one place `/types` and `/notes-list` scope by, so a space's type counts and
 * its lists cannot disagree.
 */
async function narrowToScope(
  vaultId: string,
  orgId: string,
  ids: string[],
  folderId: string | undefined,
  teamGroupId: string | undefined,
  subteams = false,
  db: Queryable = pool,
): Promise<string[]> {
  let out = ids;
  if (folderId && out.length > 0) {
    const { rows } = await db.query<{ id: string }>(
      `WITH RECURSIVE sub AS (
         SELECT id FROM folders WHERE id = $2 AND vault_id = $1
         UNION
         SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id
       )
       SELECT n.id FROM notes n
        WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($3::text[])
          AND n.folder_id IN (SELECT id FROM sub)`,
      [vaultId, folderId, out],
    );
    out = rows.map((r) => r.id);
  }
  if (teamGroupId && out.length > 0) {
    // `subteams=1` (a team space): the team and every team under it in the
    // team tree, one pool of pages filtered, never a copy per team.
    const groups = subteams ? subtree(await loadTeamTree(orgId, db), teamGroupId) : [teamGroupId];
    out = await docsReachedByGroups(orgId, groups.length ? groups : [teamGroupId], out, db);
  }
  return out;
}

/**
 * Per group the caller is IN, its member count and the folders its view/edit
 * grants sit on (in any vault of the org, live). A team space is drawn from
 * these: its size on the switcher card and its folders as the space's tree.
 * Only the caller's own groups, and only a count — never who is in them.
 */
async function ownTeamDetails(
  orgId: string,
  userId: string,
  groupIds: string[],
  db: Queryable = pool,
): Promise<Map<string, OwnTeam>> {
  const out = new Map<string, OwnTeam>();
  if (groupIds.length === 0) return out;
  const { rows: counts } = await db.query<{ gid: string; n: number }>(
    `SELECT gm.group_id AS gid, count(*)::int AS n
       FROM group_members gm
       JOIN member m ON m."organizationId" = $1 AND m."userId" = gm.user_id
      WHERE gm.group_id = ANY($2::text[])
        AND EXISTS (SELECT 1 FROM group_members me WHERE me.group_id = gm.group_id AND me.user_id = $3)
      GROUP BY gm.group_id`,
    [orgId, groupIds, userId],
  );
  for (const r of counts) out.set(r.gid, { memberCount: r.n, folders: [] });
  const { rows: folders } = await db.query<{ gid: string; id: string; vault_id: string; permission: string }>(
    `SELECT s.principal_id AS gid, f.id, f.vault_id, s.permission
       FROM shares s
       JOIN folders f ON f.id = s.resource_id
       JOIN vaults v ON v.id = f.vault_id AND v.organization_id = $1
      WHERE s.org_id = $1 AND s.principal_type = 'group' AND s.resource_type = 'folder'
        AND s.permission IN ('view', 'edit') AND s.principal_id = ANY($2::text[])
      ORDER BY lower(f.path), f.id`,
    [orgId, [...out.keys()]],
  );
  for (const f of folders) out.get(f.gid)?.folders.push({ id: f.id, vaultId: f.vault_id, view: f.permission === "view" });
  return out;
}

type OwnTeam = { memberCount: number; folders: Array<{ id: string; vaultId: string; view: boolean }> };

/**
 * The caller's own live groups of the org that hold a view/edit FOLDER grant
 * but reach no readable note yet (a team space an admin just set up over an
 * empty folder). `teamCounts` leaves them out, and without them the team has
 * no card in the switcher until someone writes its first note.
 */
async function ownEmptyTeams(
  orgId: string,
  userId: string,
  exclude: string[],
  db: Queryable = pool,
): Promise<Array<{ id: string; name: string; kind: string }>> {
  const { rows } = await db.query<{ id: string; name: string; kind: string }>(
    `SELECT DISTINCT gr.id, gr.name, gr.kind
       FROM groups gr
       JOIN group_members me ON me.group_id = gr.id AND me.user_id = $2
       JOIN shares s ON s.org_id = $1 AND s.principal_type = 'group' AND s.principal_id = gr.id
                    AND s.resource_type = 'folder' AND s.permission IN ('view', 'edit')
      WHERE gr.org_id = $1 AND gr.deleted_at IS NULL AND NOT (gr.id = ANY($3::text[]))
      ORDER BY gr.name, gr.id`,
    [orgId, userId, exclude],
  );
  return rows;
}

export function createSidebarListRoutes(deps: SidebarListDeps): Hono {
  const routes = new Hono();

  // ── types ─────────────────────────────────────────────────────────────────
  routes.get("/vaults/:vaultId/types", async (c) => {
    const g = await vaultGate(c);
    if (!g.ok) return g.res;
    // Optional space scope, the same narrowing `/notes-list` applies.
    const folderId = optionalParam(c, "folderId");
    const teamGroupId = optionalParam(c, "teamGroupId");
    for (const [name, v] of [["folderId", folderId], ["teamGroupId", teamGroupId]] as const) {
      if (v === null) return badRequest(c, "invalid_param", `${name} is too long or contains a NUL character`);
    }
    const subteams = subteamsParam(c);
    if (subteams === null) return badRequest(c, "invalid_param", "subteams must be 1 or 0");
    const ids =
      folderId || teamGroupId
        ? await narrowToScope(
            g.vaultId,
            await vaultOrgId(g.vaultId),
            g.readable,
            folderId ?? undefined,
            teamGroupId ?? undefined,
            subteams,
          )
        : g.readable;
    const counts = new Map<string, number>();
    await scanHeads(ids, "type", (_id, head) => {
      for (const value of typesOf(head) ?? []) counts.set(value, (counts.get(value) ?? 0) + 1);
    }, g.vaultId);
    const types = [...counts]
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
    return c.json({ types });
  });

  // ── notes list ────────────────────────────────────────────────────────────
  routes.get("/vaults/:vaultId/notes-list", async (c) => {
    const g = await vaultGate(c);
    if (!g.ok) return g.res;

    const type = optionalParam(c, "type");
    const folderId = optionalParam(c, "folderId");
    const teamGroupId = optionalParam(c, "teamGroupId");
    for (const [name, v] of [["type", type], ["folderId", folderId], ["teamGroupId", teamGroupId]] as const) {
      if (v === null) return badRequest(c, "invalid_param", `${name} is too long or contains a NUL character`);
    }
    const propsRaw = c.req.query("properties");
    if (propsRaw !== undefined && propsRaw !== "" && propsRaw !== "1" && propsRaw !== "0") {
      return badRequest(c, "invalid_param", "properties must be 1 or 0");
    }
    const withProperties = propsRaw === "1";
    const subteams = subteamsParam(c);
    if (subteams === null) return badRequest(c, "invalid_param", "subteams must be 1 or 0");
    const sort = (c.req.query("sort") || "updated") as NotesListSort;
    if (sort !== "updated" && sort !== "title" && sort !== "created" && sort !== "name") {
      return badRequest(c, "invalid_sort", "sort must be updated, title, created or name");
    }
    const limitRaw = c.req.query("limit");
    let limit = NOTES_LIST_DEFAULT_LIMIT;
    if (limitRaw !== undefined && limitRaw !== "") {
      if (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > NOTES_LIST_MAX_LIMIT) {
        return badRequest(c, "invalid_limit", `limit must be an integer from 1 to ${NOTES_LIST_MAX_LIMIT}`);
      }
      limit = Number(limitRaw);
    }
    const cursorRaw = c.req.query("cursor");
    let cursor: ListCursor | null = null;
    if (cursorRaw) {
      try {
        cursor = decodeListCursor(cursorRaw, sort);
      } catch (err) {
        if (err instanceof ListCursorError) return badRequest(c, "invalid_cursor", err.message);
        throw err;
      }
    }

    const orgId = await vaultOrgId(g.vaultId);
    // Narrow the readable set, never widen it: every filter intersects.
    let ids = await narrowToScope(g.vaultId, orgId, g.readable, folderId ?? undefined, teamGroupId ?? undefined, subteams);
    if (ids.length > 0) {
      if (type) {
        const keep: string[] = [];
        await scanHeads(ids, "type", (id, head) => {
          if (typesOf(head)?.includes(type)) keep.push(id);
        }, g.vaultId);
        ids = keep;
      } else {
        const hidden = await hiddenNotesAmong(ids, g.vaultId);
        if (hidden.size > 0) ids = ids.filter((id) => !hidden.has(id));
      }
    }
    if (ids.length === 0) return c.json({ items: [], nextCursor: null, total: 0 });

    const order =
      sort === "updated"
        ? "b.at_us DESC, b.id DESC"
        : sort === "created"
          ? "b.created_us DESC, b.id DESC"
          : sort === "name"
            ? "b.name ASC, b.id ASC"
            : "b.title ASC, b.id ASC";
    const keyset =
      cursor === null
        ? ""
        : sort === "updated"
          ? "WHERE (b.at_us, b.id) < ($4::bigint, $5::text)"
          : sort === "created"
            ? "WHERE (b.created_us, b.id) < ($4::bigint, $5::text)"
            : sort === "name"
              ? `WHERE (b.name, b.id) > ($4::text COLLATE "C", $5::text COLLATE "C")`
              : `WHERE (b.title, b.id) > ($4::text COLLATE "C", $5::text COLLATE "C")`;
    const params: unknown[] = [g.vaultId, ids, limit + 1];
    if (cursor) params.push(cursor.t, cursor.d);
    // `page` is cut BEFORE the per-row joins, so they run for at most limit+1 notes.
    const { rows } = await pool.query<PageRow>(
      `WITH base AS (
         SELECT (n.id COLLATE "C") AS id, n.rel_path, ${TITLE_KEY_SQL} AS title, ${NAME_KEY_SQL} AS name,
                COALESCE(n.last_edited_at, n.updated_at) AS at,
                (floor(extract(epoch FROM COALESCE(n.last_edited_at, n.updated_at)) * 1000000))::bigint AS at_us,
                (floor(extract(epoch FROM n.created_at) * 1000000))::bigint AS created_us,
                n.created_by, n.vault_id
           FROM notes n
          WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
       ),
       page AS (
         SELECT b.* FROM base b ${keyset} ORDER BY ${order} LIMIT $3
       )
       SELECT b.id, b.rel_path, b.title, b.name, b.at, b.at_us::text AS at_us, b.created_us::text AS created_us,
              u.name AS owner_name,
              CASE WHEN pol.org_id IS NOT NULL THEN f.state END AS freshness,
              ap.revision AS approval_revision, ap.approved_at,
              ks.source_revision AS live_revision,
              left(ni.content, ${NEEDS_REVIEW_EXCERPT_SOURCE_CHARS}) AS head,
              ${withProperties ? `left(ni.content, ${PROPERTIES_SOURCE_CHARS})` : "NULL"} AS props_head,
              (SELECT count(*) FROM base)::int AS total
         FROM page b
         JOIN vaults v ON v.id = b.vault_id
         LEFT JOIN governance_policies pol ON pol.org_id = v.organization_id
         LEFT JOIN "user" u ON u.id = b.created_by
         LEFT JOIN note_freshness f ON f.doc_id = b.id
         LEFT JOIN note_knowledge_state ks ON ks.doc_id = b.id
         LEFT JOIN note_index ni ON ni.doc_id = b.id AND ni.vault_id = b.vault_id
         LEFT JOIN LATERAL (
           SELECT a.revision, a.approved_at FROM note_approvals a WHERE a.doc_id = b.id ORDER BY a.id DESC LIMIT 1
         ) ap ON true
        ORDER BY ${order}`,
      params,
    );
    const total = rows[0]?.total ?? 0;
    const page = rows.slice(0, limit);

    // Excerpts as the Needs review feed cuts them: a `note_index` prefix, and
    // at most NEEDS_REVIEW_PEEK_CAP un-indexed notes loaded from their CRDT.
    const toPeek = page.filter((r) => r.head === null).slice(0, NEEDS_REVIEW_PEEK_CAP);
    const lives = await mapLimit(toPeek, EXCERPT_CONCURRENCY, (r) => deps.docWriter.peekContent(g.vaultId, r.id));
    const peeked = new Map(toPeek.map((r, i) => [r.id, lives[i]]));
    const teams = await teamNames(
      orgId,
      page.map((r) => r.id),
    );

    // Table/board views (`?properties=1`): the page's flat frontmatter and
    // whether THIS caller may change it (the property write's own gate).
    const editable = withProperties
      ? new Set(
          (
            await mapLimit(page, EXCERPT_CONCURRENCY, async (r) =>
              (await effectivePermission(g.userId, r.id)) === "edit" ? r.id : null,
            )
          ).filter((id): id is string => id !== null),
        )
      : null;

    const items = page.map((r) => {
      const peek = peeked.get(r.id) ?? null;
      const text = r.head ?? peek;
      // The live revision is the indexer's (`note_knowledge_state`, what the
      // freshness sweep compares too), else the peeked text's. Unknown = draft.
      const liveRevision = r.live_revision ?? (peek === null ? null : revisionOf(peek));
      const approval = approvalState(r.approval_revision, liveRevision);
      return {
        docId: r.id,
        relPath: r.rel_path,
        excerpt: text === null ? null : excerptOf(text, NEEDS_REVIEW_EXCERPT_CHARS),
        approval,
        freshness: r.freshness,
        team: teams.get(r.id) ?? null,
        updatedAt: new Date(r.at).toISOString(),
        createdAt: new Date(Number(BigInt(r.created_us) / 1000n)).toISOString(),
        ownerName: r.owner_name,
        // With `properties=1` the longer frontmatter prefix is already loaded: read from it.
        tags: text === null ? [] : listTags(r.props_head ?? text),
        icon: text === null ? null : noteIcon(r.props_head ?? text),
        // The page's first `type`, as the Types section counts it: a row with no icon of its own draws its type's.
        type: text === null ? null : (typesOf(r.props_head ?? text)?.[0] ?? null),
        ...(editable
          ? {
              // The frontmatter can outrun the excerpt's prefix: read a longer one.
              properties: (r.props_head ?? peek) === null ? null : listProperties((r.props_head ?? peek)!),
              canEdit: editable.has(r.id),
              approvedAt: approval === "approved" && r.approved_at ? new Date(r.approved_at).toISOString() : null,
            }
          : {}),
      };
    });
    const last = page.at(-1);
    const nextCursor =
      rows.length > limit && last
        ? encodeListCursor({ s: sort, t: sort === "updated" ? last.at_us : sort === "created" ? last.created_us : sort === "name" ? last.name : last.title, d: last.id })
        : null;
    return c.json({ items, nextCursor, total });
  });

  // ── teams ─────────────────────────────────────────────────────────────────
  routes.get("/orgs/:orgId/teams", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    if (!(await orgRole(orgId, session.userId))) return c.json({ error: "Not a member of this workspace" }, 403);

    const { rows: vaults } = await pool.query<{ id: string }>(
      "SELECT id FROM vaults WHERE organization_id = $1",
      [orgId],
    );
    // Readable notes minus hidden kinds (companions, index pages), so `noteCount` equals the
    // `notes-list?teamGroupId=` total for the same team.
    const readable: string[] = [];
    for (const v of vaults) {
      const ids = [...(await listReadableDocsInVault(session.userId, v.id))];
      const hidden = await hiddenNotesAmong(ids, v.id);
      for (const id of ids) if (!hidden.has(id)) readable.push(id);
    }

    // Names, kinds, counts and the CALLER's membership only; never a member list.
    const rows = await teamCounts(orgId, session.userId, readable);
    // The caller's own teams whose folders hold nothing readable yet still get a space.
    const empty = await ownEmptyTeams(orgId, session.userId, rows.map((g) => g.id));
    // A team space (the switcher) needs its size and its folders, for the caller's own teams only.
    const own = await ownTeamDetails(orgId, session.userId, [
      ...rows.filter((g) => g.is_member).map((g) => g.id),
      ...empty.map((g) => g.id),
    ]);
    const visible = new Set<string>();
    if (own.size > 0) {
      for (const v of vaults) for (const f of await listVisibleFolders(session.userId, v.id)) visible.add(f.id);
    }
    const details = (mine: OwnTeam) => ({
      memberCount: mine.memberCount,
      folders: mine.folders.filter((f) => visible.has(f.id)).map(({ id, vaultId }) => ({ id, vaultId })),
    });
    const teams = rows.map((g) => {
      const mine = g.is_member ? own.get(g.id) : undefined;
      return {
        groupId: g.id,
        name: g.name,
        kind: g.kind,
        noteCount: g.note_count,
        ...(g.all_view ? { locked: true } : {}),
        isMember: g.is_member,
        ...(mine ? details(mine) : {}),
      };
    });
    // An empty team is listed only when the caller can see one of its folders (its space).
    for (const g of empty) {
      const mine = own.get(g.id);
      const seen = mine?.folders.filter((f) => visible.has(f.id)) ?? [];
      if (!mine || seen.length === 0) continue;
      teams.push({
        groupId: g.id,
        name: g.name,
        kind: g.kind,
        noteCount: 0,
        ...(seen.every((f) => f.view) ? { locked: true } : {}),
        isMember: true,
        ...details(mine),
      });
    }
    if (teams.length > rows.length) teams.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || (a.groupId < b.groupId ? -1 : 1));
    return c.json({ teams });
  });

  return routes;
}
