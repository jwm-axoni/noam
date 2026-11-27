import type pg from "pg";
import { pool } from "../db/pool.js";

type Queryable = Pick<pg.Pool, "query">;

/**
 * CTEs `priv_folders` (every folder at or under an item set Private — an org
 * `denied` row) and `priv_files`, for org param `org`. A group grant reaches
 * nothing there: the resolver drops every org-scoped grant, group grants
 * included, under item-Private (`resolver.ts isDenied`), so a note read by
 * name inside one is not "reachable through" any team.
 */
export function privateSql(org: string): string {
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
 * The team of each note: the live group whose view/edit grant reaches it most
 * closely (a grant on the note, then the nearest folder up, then the vault),
 * ties by name; none under an item set Private (see {@link privateSql}). ONE
 * query for all of `docIds`. This is the team a list row names, and the one a
 * saved filter's "Team is …" rule matches, so the two cannot disagree.
 */
export async function noteTeams(
  orgId: string,
  docIds: readonly string[],
  db: Queryable = pool,
): Promise<Map<string, { id: string; name: string }>> {
  const out = new Map<string, { id: string; name: string }>();
  if (docIds.length === 0) return out;
  const { rows } = await db.query<{ doc: string; name: string; gid: string }>(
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
     SELECT DISTINCT ON (c.doc) c.doc, c.name, c.gid
       FROM cand c JOIN notes n ON n.id = c.doc
      WHERE c.doc NOT IN (SELECT id FROM priv_files)
        AND (n.folder_id IS NULL OR n.folder_id NOT IN (SELECT id FROM priv_folders))
      ORDER BY c.doc, c.depth, lower(c.name), c.gid`,
    [orgId, docIds],
  );
  for (const r of rows) out.set(r.doc, { id: r.gid, name: r.name });
  return out;
}
