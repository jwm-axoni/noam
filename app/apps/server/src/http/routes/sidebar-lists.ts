import { Hono, type Context } from "hono";
import type pg from "pg";
import { pool } from "../../db/pool.js";
import { frontmatterEntries, frontmatterText } from "../../knowledge/markdown.js";
import { revisionOf, type DocWriter } from "../../mcp/doc-writer.js";
import { orgRole } from "../../permissions/lookup.js";
import { listReadableDocsInVault } from "../../permissions/vault-docs.js";
import { EXCERPT_CONCURRENCY, excerptOf, mapLimit } from "../../portal/excerpt.js";
import { getSession } from "../session.js";
import {
  NEEDS_REVIEW_EXCERPT_CHARS,
  NEEDS_REVIEW_EXCERPT_SOURCE_CHARS,
  NEEDS_REVIEW_PEEK_CAP,
} from "./governance.js";
import { FRONTMATTER_CHARS, gate as vaultGate, scanChunks, TITLE_SQL } from "./vault-reads.js";

/**
 * Read endpoints behind the web client's sidebar (layout A):
 *
 *   GET /api/vaults/:vaultId/types        vault member: frontmatter `type` values + note counts
 *   GET /api/vaults/:vaultId/notes-list   vault member: ?type=&folderId=&teamGroupId=
 *                                         &sort=updated|title&cursor=&limit= (default 50, max 200)
 *   GET /api/orgs/:orgId/teams            org member: groups/departments that reach
 *                                         something the caller can read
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
 * trimmed, case kept, list members flattened). Folder companions
 * (`noam_kind: folder-presentation`) are skipped by both routes, like
 * `/recent`, so `/types` counts and `/notes-list?type=` totals agree.
 */

type Queryable = Pick<pg.Pool, "query">;

export const NOTES_LIST_DEFAULT_LIMIT = 50;
export const NOTES_LIST_MAX_LIMIT = 200;
const MAX_PARAM = 256;

export class ListCursorError extends Error {}

export type NotesListSort = "updated" | "title";

/** Keyset position: `t` is epoch MICROseconds (sort=updated) or the title (sort=title). */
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
  if (raw.length <= 4096) {
    try {
      const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<ListCursor> | null;
      if (
        c &&
        typeof c === "object" &&
        c.s === sort &&
        typeof c.t === "string" &&
        typeof c.d === "string" &&
        c.d.length > 0 &&
        c.d.length <= 200 &&
        (sort === "title"
          ? c.t.length <= 2048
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

/**
 * The frontmatter window of the live notes among `ids` whose window contains
 * `needle` (a cheap SQL prefilter; the parse decides). Chunked like the
 * property scan (`scanChunks`), so memory per round trip stays bounded.
 */
async function scanHeads(
  vaultId: string,
  ids: string[],
  needle: string,
  visit: (id: string, head: string) => void,
  db: Queryable = pool,
): Promise<void> {
  for (const chunk of scanChunks(ids)) {
    const { rows } = await db.query<{ id: string; head: string }>(
      `SELECT n.id, left(ni.content, ${FRONTMATTER_CHARS}) AS head
         FROM notes n JOIN note_index ni ON ni.doc_id = n.id
        WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
          AND (ni.content LIKE '---%' OR ni.content LIKE E'\\uFEFF---%')
          AND strpos(left(ni.content, ${FRONTMATTER_CHARS}), $3) > 0`,
      [vaultId, chunk, needle],
    );
    for (const row of rows) visit(row.id, row.head);
  }
}

const isCompanion = (head: string) => frontmatterText(head, "noam_kind") === "folder-presentation";

/** The folder companions among `ids` (only heads that mention `noam_kind` are parsed). */
async function companionsAmong(vaultId: string, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (ids.length === 0) return out;
  await scanHeads(vaultId, ids, "noam_kind", (id, head) => {
    if (isCompanion(head)) out.add(id);
  });
  return out;
}

/** Distinct `type` values of one frontmatter window (null for a folder companion). */
function typesOf(head: string): string[] | null {
  if (isCompanion(head)) return null;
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
 * Notes among `ids` reached by a view/edit grant of a live group of this org:
 * on the vault (`resource_id` = org), on a folder (its whole subtree) or on
 * the note itself. One row per (group, note, grant permission). `groupIds`
 * null = every group of the org. ONE query, whatever the number of groups.
 */
async function groupReach(
  orgId: string,
  groupIds: string[] | null,
  ids: string[],
  db: Queryable = pool,
): Promise<Array<{ gid: string; doc: string; permission: "view" | "edit" }>> {
  if (ids.length === 0) return [];
  const { rows } = await db.query<{ gid: string; doc: string; permission: "view" | "edit" }>(
    `WITH RECURSIVE g AS (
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
     reach AS (
       SELECT sub.gid, n.id AS doc, sub.permission
         FROM sub JOIN notes n ON n.folder_id = sub.fid WHERE n.id = ANY($3::text[])
       UNION
       SELECT gs.gid, gs.rid, gs.permission FROM gs WHERE gs.rt = 'file' AND gs.rid = ANY($3::text[])
       UNION
       SELECT gs.gid, x.id, gs.permission
         FROM gs CROSS JOIN unnest($3::text[]) AS x(id) WHERE gs.rt = 'vault' AND gs.rid = $1
     ),
     ${privateSql("$1")}
     SELECT r.gid, r.doc, r.permission
       FROM reach r JOIN notes n ON n.id = r.doc AND n.deleted_at IS NULL
      WHERE r.doc NOT IN (SELECT id FROM priv_files)
        AND (n.folder_id IS NULL OR n.folder_id NOT IN (SELECT id FROM priv_folders))`,
    [orgId, groupIds, ids],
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
async function teamNames(orgId: string, docIds: string[], db: Queryable = pool): Promise<Map<string, string>> {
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

/** An optional short string query param; `undefined` when absent or blank, `null` when too long. */
function optionalParam(c: Context, name: string): string | undefined | null {
  const raw = c.req.query(name);
  if (raw === undefined) return undefined;
  const v = raw.trim();
  if (v === "") return undefined;
  return v.length > MAX_PARAM ? null : v;
}

export interface SidebarListDeps {
  docWriter: Pick<DocWriter, "peekContent">;
}

interface PageRow {
  id: string;
  rel_path: string;
  title: string;
  at: Date;
  at_us: string;
  owner_name: string | null;
  freshness: string | null;
  approval_revision: string | null;
  live_revision: string | null;
  head: string | null;
  total: number;
}

export function createSidebarListRoutes(deps: SidebarListDeps): Hono {
  const routes = new Hono();

  // ── types ─────────────────────────────────────────────────────────────────
  routes.get("/vaults/:vaultId/types", async (c) => {
    const g = await vaultGate(c);
    if (!g.ok) return g.res;
    const counts = new Map<string, number>();
    await scanHeads(g.vaultId, g.readable, "type", (_id, head) => {
      for (const value of typesOf(head) ?? []) counts.set(value, (counts.get(value) ?? 0) + 1);
    });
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
    if (type === null) return badRequest(c, "invalid_type", "type is too long");
    if (folderId === null) return badRequest(c, "invalid_folder", "folderId is too long");
    if (teamGroupId === null) return badRequest(c, "invalid_team", "teamGroupId is too long");
    const sort = (c.req.query("sort") || "updated") as NotesListSort;
    if (sort !== "updated" && sort !== "title") {
      return badRequest(c, "invalid_sort", "sort must be updated or title");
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
    let ids = g.readable;
    if (folderId && ids.length > 0) {
      const { rows } = await pool.query<{ id: string }>(
        `WITH RECURSIVE sub AS (
           SELECT id FROM folders WHERE id = $2 AND vault_id = $1
           UNION
           SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id
         )
         SELECT n.id FROM notes n
          WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($3::text[])
            AND n.folder_id IN (SELECT id FROM sub)`,
        [g.vaultId, folderId, ids],
      );
      ids = rows.map((r) => r.id);
    }
    if (teamGroupId && ids.length > 0) {
      ids = [...new Set((await groupReach(orgId, [teamGroupId], ids)).map((r) => r.doc))];
    }
    if (ids.length > 0) {
      if (type) {
        const keep: string[] = [];
        await scanHeads(g.vaultId, ids, "type", (id, head) => {
          if (typesOf(head)?.includes(type)) keep.push(id);
        });
        ids = keep;
      } else {
        const companions = await companionsAmong(g.vaultId, ids);
        if (companions.size > 0) ids = ids.filter((id) => !companions.has(id));
      }
    }
    if (ids.length === 0) return c.json({ items: [], nextCursor: null, total: 0 });

    const order = sort === "updated" ? "b.at_us DESC, b.id DESC" : "b.title ASC, b.id ASC";
    const keyset =
      cursor === null
        ? ""
        : sort === "updated"
          ? "WHERE (b.at_us, b.id) < ($4::bigint, $5::text)"
          : `WHERE (b.title, b.id) > ($4::text COLLATE "C", $5::text COLLATE "C")`;
    const params: unknown[] = [g.vaultId, ids, limit + 1];
    if (cursor) params.push(cursor.t, cursor.d);
    // `page` is cut BEFORE the per-row joins, so they run for at most limit+1 notes.
    const { rows } = await pool.query<PageRow>(
      `WITH base AS (
         SELECT (n.id COLLATE "C") AS id, n.rel_path, (${TITLE_SQL} COLLATE "C") AS title,
                COALESCE(n.last_edited_at, n.updated_at) AS at,
                (floor(extract(epoch FROM COALESCE(n.last_edited_at, n.updated_at)) * 1000000))::bigint AS at_us,
                n.created_by, n.vault_id
           FROM notes n
          WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
       ),
       page AS (
         SELECT b.* FROM base b ${keyset} ORDER BY ${order} LIMIT $3
       )
       SELECT b.id, b.rel_path, b.title, b.at, b.at_us::text AS at_us,
              u.name AS owner_name,
              CASE WHEN pol.org_id IS NOT NULL THEN f.state END AS freshness,
              ap.revision AS approval_revision,
              ks.source_revision AS live_revision,
              left(ni.content, ${NEEDS_REVIEW_EXCERPT_SOURCE_CHARS}) AS head,
              (SELECT count(*) FROM base)::int AS total
         FROM page b
         JOIN vaults v ON v.id = b.vault_id
         LEFT JOIN governance_policies pol ON pol.org_id = v.organization_id
         LEFT JOIN "user" u ON u.id = b.created_by
         LEFT JOIN note_freshness f ON f.doc_id = b.id
         LEFT JOIN note_knowledge_state ks ON ks.doc_id = b.id
         LEFT JOIN note_index ni ON ni.doc_id = b.id AND ni.vault_id = b.vault_id
         LEFT JOIN LATERAL (
           SELECT a.revision FROM note_approvals a WHERE a.doc_id = b.id ORDER BY a.id DESC LIMIT 1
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

    const items = page.map((r) => {
      const peek = peeked.get(r.id) ?? null;
      const text = r.head ?? peek;
      // The live revision is the indexer's (`note_knowledge_state`, what the
      // freshness sweep compares too), else the peeked text's. Unknown = draft.
      const liveRevision = r.live_revision ?? (peek === null ? null : revisionOf(peek));
      const approval: "approved" | "draft" | "none" =
        r.approval_revision === null ? "none" : liveRevision === r.approval_revision ? "approved" : "draft";
      return {
        docId: r.id,
        relPath: r.rel_path,
        excerpt: text === null ? null : excerptOf(text, NEEDS_REVIEW_EXCERPT_CHARS),
        approval,
        freshness: r.freshness,
        team: teams.get(r.id) ?? null,
        updatedAt: new Date(r.at).toISOString(),
        ownerName: r.owner_name,
      };
    });
    const last = page.at(-1);
    const nextCursor =
      rows.length > limit && last
        ? encodeListCursor({ s: sort, t: sort === "updated" ? last.at_us : last.title, d: last.id })
        : null;
    return c.json({ items, nextCursor, total });
  });

  // ── teams ─────────────────────────────────────────────────────────────────
  routes.get("/orgs/:orgId/teams", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    if (!(await orgRole(orgId, session.userId))) return c.json({ error: "Not a member of this vault" }, 403);

    const { rows: vaults } = await pool.query<{ id: string }>(
      "SELECT id FROM vaults WHERE organization_id = $1",
      [orgId],
    );
    // Readable notes minus folder companions, so `noteCount` equals the
    // `notes-list?teamGroupId=` total for the same team.
    const readable: string[] = [];
    for (const v of vaults) {
      const ids = [...(await listReadableDocsInVault(session.userId, v.id))];
      const companions = await companionsAmong(v.id, ids);
      for (const id of ids) if (!companions.has(id)) readable.push(id);
    }

    const reach = await groupReach(orgId, null, readable);
    const byGroup = new Map<string, { docs: Set<string>; allView: boolean }>();
    for (const r of reach) {
      const e = byGroup.get(r.gid) ?? { docs: new Set<string>(), allView: true };
      e.docs.add(r.doc);
      if (r.permission !== "view") e.allView = false;
      byGroup.set(r.gid, e);
    }
    if (byGroup.size === 0) return c.json({ teams: [] });

    // Names, kinds and the CALLER's membership only; never a member list.
    const { rows } = await pool.query<{ id: string; name: string; kind: string; is_member: boolean }>(
      `SELECT g.id, g.name, g.kind,
              EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = $3) AS is_member
         FROM groups g
        WHERE g.org_id = $1 AND g.deleted_at IS NULL AND g.id = ANY($2::text[])
        ORDER BY lower(g.name), g.id`,
      [orgId, [...byGroup.keys()], session.userId],
    );
    return c.json({
      teams: rows.map((g) => {
        const e = byGroup.get(g.id)!;
        return {
          groupId: g.id,
          name: g.name,
          kind: g.kind,
          noteCount: e.docs.size,
          ...(e.allView ? { locked: true } : {}),
          isMember: g.is_member,
        };
      }),
    });
  });

  return routes;
}
