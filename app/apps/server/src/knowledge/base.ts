import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { isNamedVerifier } from "../governance/verification.js";
import { canEditFolder } from "../permissions/http-gates.js";
import { orgRole } from "../permissions/lookup.js";

/**
 * Knowledge bases (migration 046): each space's trusted area.
 *
 * A knowledge base is one marked folder and everything under it. Inside it a
 * page has two readings:
 *
 *   - LIVE: the collaborative draft, as everywhere else. People who can edit
 *     the knowledge base's folder (they write drafts), org owners/admins and a
 *     page's named verifiers (they review) get it.
 *   - PUBLISHED: the page's current approval (`note_approvals`), nothing else.
 *     Everyone else who could otherwise read the page gets only this, and a
 *     page that was never approved is not there for them at all (the product
 *     decision of 2026-11-26: hidden until first verified).
 *
 * The rule is a CAP on top of the ordinary grants and never grants anything:
 * `effectivePermission` turns a would-be reader's `view` into `none`, and the
 * readable set drops the same pages (`kbReaderOnlyDocs`), so sync, search,
 * export, public links, comments, the feeds, MCP and the Ask all stop serving
 * the live draft to a reader without a line of their own. The published text
 * is served only by the knowledge base routes (`http/routes/knowledge-base.ts`)
 * and MCP `read_approved_note`, which gate on the UNCAPPED permission.
 *
 * Who writes drafts is decided per knowledge base (its folder), not per page:
 * a page-level edit share inside a knowledge base does not make someone a
 * draft writer. That is the shape the knowledge base settings' "Who can write
 * drafts" will take, and it is what keeps the readable-set form cheap (one
 * folder check per knowledge base, not one resolve per page). It fails closed:
 * the odd person with only a page-level edit share reads the published text.
 */

type Queryable = Pick<pg.Pool, "query">;

export interface KnowledgeBase {
  folderId: string;
  orgId: string;
  vaultId: string;
  /** The team whose space it is; null for the company space's knowledge base. */
  groupId: string | null;
}

interface KbRow {
  folder_id: string;
  org_id: string;
  vault_id: string;
  group_id: string | null;
}

function fromRow(r: KbRow): KnowledgeBase {
  return { folderId: r.folder_id, orgId: r.org_id, vaultId: r.vault_id, groupId: r.group_id };
}

/**
 * The knowledge base a folder chain sits in, given the chain from the folder
 * up (`ancestorFolderIds`, leaf first). The closest marked folder wins;
 * creation refuses nesting, so in practice there is at most one.
 */
export async function knowledgeBaseOfChain(
  folderIds: readonly string[],
  db: Queryable = defaultPool,
): Promise<KnowledgeBase | null> {
  if (folderIds.length === 0) return null;
  const { rows } = await db.query<KbRow>(
    `SELECT folder_id, org_id, vault_id, group_id FROM knowledge_bases WHERE folder_id = ANY($1::text[])`,
    [folderIds as string[]],
  );
  if (rows.length === 0) return null;
  for (const id of folderIds) {
    const hit = rows.find((r) => r.folder_id === id);
    if (hit) return fromRow(hit);
  }
  return null;
}

/** The knowledge base a note sits in, or null. Deleted notes still answer (by their folder). */
export async function knowledgeBaseOfDoc(docId: string, db: Queryable = defaultPool): Promise<KnowledgeBase | null> {
  const { rows } = await db.query<KbRow>(
    `WITH RECURSIVE chain AS (
        SELECT f.id, f.parent_id, 0 AS depth FROM folders f JOIN notes n ON n.folder_id = f.id WHERE n.id = $1
        UNION ALL
        SELECT p.id, p.parent_id, c.depth + 1 FROM chain c JOIN folders p ON p.id = c.parent_id WHERE c.depth < 256
     )
     SELECT k.folder_id, k.org_id, k.vault_id, k.group_id
       FROM chain c JOIN knowledge_bases k ON k.folder_id = c.id
      ORDER BY c.depth
      LIMIT 1`,
    [docId],
  );
  return rows[0] ? fromRow(rows[0]) : null;
}

export async function listKnowledgeBases(orgId: string, db: Queryable = defaultPool): Promise<KnowledgeBase[]> {
  const { rows } = await db.query<KbRow>(
    `SELECT folder_id, org_id, vault_id, group_id FROM knowledge_bases WHERE org_id = $1 ORDER BY created_at, folder_id`,
    [orgId],
  );
  return rows.map(fromRow);
}

/** Does this person write drafts in (or review all of) this knowledge base? Not page-specific. */
export async function writesKnowledgeBase(
  userId: string,
  kb: KnowledgeBase,
  db: Queryable = defaultPool,
): Promise<boolean> {
  const role = await orgRole(kb.orgId, userId, db);
  if (role === null) return false;
  if (role === "owner" || role === "admin") return true;
  return canEditFolder(userId, kb.folderId, db);
}

/**
 * Does `userId` get the LIVE page of `docId`, which sits in `kb`? Draft
 * writers and owners/admins (`writesKnowledgeBase`), the reviewers of the
 * section it sits in now, and the page's named verifiers, who must read the
 * draft to review it.
 */
export async function hasLiveKbAccess(
  userId: string,
  docId: string,
  kb: KnowledgeBase,
  db: Queryable = defaultPool,
): Promise<boolean> {
  if (await writesKnowledgeBase(userId, kb, db)) return true;
  if (await isSectionReviewer(userId, docId, kb, db)) return true;
  return isNamedVerifier(userId, docId, db);
}

/**
 * A person or live group in `list` (a JSONB array of `{ kind, id }`) that is
 * `userSql`. One fragment for the point and set forms, so they cannot drift.
 */
function listNamesUserSql(listSql: string, userSql: string): string {
  return `EXISTS (
    SELECT 1 FROM jsonb_array_elements(${listSql}) v
     WHERE (v->>'kind' = 'user' AND v->>'id' = ${userSql})
        OR (v->>'kind' = 'group' AND EXISTS (
              SELECT 1 FROM group_members gm JOIN groups g ON g.id = gm.group_id AND g.deleted_at IS NULL
               WHERE gm.group_id = v->>'id' AND gm.user_id = ${userSql})))`;
}

/**
 * Is `userId` one of the reviewers of the section `docId` sits in NOW
 * (migration 061)? Read off the folder chain, not the swept verdict, so a page
 * just created in or moved into a section reaches its reviewers at once, and a
 * page with reviewers of its own (a page rule) still reaches the section's,
 * who may edit it under "reviewers only" drafts. The section is the folder
 * right under the knowledge base on the chain, or the knowledge base itself
 * (General) for a page right under it.
 */
async function isSectionReviewer(
  userId: string,
  docId: string,
  kb: KnowledgeBase,
  db: Queryable,
): Promise<boolean> {
  const { rows } = await db.query<{ ok: boolean }>(
    `WITH RECURSIVE chain AS (
        SELECT f.id, f.parent_id, 0 AS depth FROM folders f JOIN notes n ON n.folder_id = f.id WHERE n.id = $1
        UNION ALL
        SELECT p.id, p.parent_id, c.depth + 1 FROM chain c JOIN folders p ON p.id = c.parent_id
         WHERE c.depth < 256 AND c.id <> $2
     ),
     section AS (
       SELECT CASE WHEN k.depth = 0 THEN k.id ELSE (SELECT c.id FROM chain c WHERE c.depth = k.depth - 1) END AS id
         FROM chain k WHERE k.id = $2
     )
     SELECT EXISTS (
       SELECT 1 FROM knowledge_base_section_reviewers sr JOIN section s ON s.id = sr.section_folder_id
        WHERE sr.kb_folder_id = $2 AND ${listNamesUserSql("sr.reviewers", "$3")}
     ) AS ok`,
    [docId, kb.folderId, userId],
  );
  return rows[0]?.ok === true;
}

/**
 * The set-based dual of the cap, for `vault-docs.ts listDocsInVault`: which of
 * `docs` (one vault's readable set) this person may only read as published.
 * Mirrors `hasLiveKbAccess` exactly: the same folder check per knowledge base,
 * the same section reviewers off the folder chain (`isSectionReviewer`), the
 * same `note_freshness.verifiers` rows `isNamedVerifier` reads. Only notes
 * are capped (attachments keep their own gate).
 */
export async function kbReaderOnlyDocs(
  userId: string,
  vaultId: string,
  docs: ReadonlySet<string>,
  db: Queryable = defaultPool,
): Promise<Set<string>> {
  const out = new Set<string>();
  if (docs.size === 0) return out;
  const { rows } = await db.query<KbRow>(
    `SELECT folder_id, org_id, vault_id, group_id FROM knowledge_bases WHERE vault_id = $1`,
    [vaultId],
  );
  if (rows.length === 0) return out;
  const readerOf: string[] = [];
  for (const r of rows) {
    if (!(await writesKnowledgeBase(userId, fromRow(r), db))) readerOf.push(r.folder_id);
  }
  if (readerOf.length === 0) return out;
  // Each folder belongs to its CLOSEST knowledge base, as in
  // `knowledgeBaseOfChain`: the walk down from a knowledge base stops at any
  // other marked folder. Setup refuses nesting, but a folder move can still
  // nest one, and the point and set forms must agree then too.
  const { rows: capped } = await db.query<{ id: string }>(
    `WITH RECURSIVE subtree AS (
        SELECT id, id AS kb, id AS section FROM folders WHERE id = ANY($5::text[])
        UNION ALL
        SELECT f.id, s.kb, CASE WHEN s.id = s.kb THEN f.id ELSE s.section END
          FROM folders f JOIN subtree s ON f.parent_id = s.id
         WHERE NOT (f.id = ANY($5::text[]))
     )
     SELECT n.id FROM notes n JOIN subtree st ON st.id = n.folder_id
      WHERE n.vault_id = $1
        AND st.kb = ANY($2::text[])
        AND n.id = ANY($3::text[])
        AND NOT EXISTS (
          SELECT 1 FROM note_freshness f WHERE f.doc_id = n.id AND ${listNamesUserSql("f.verifiers", "$4")}
        )
        AND NOT EXISTS (
          SELECT 1 FROM knowledge_base_section_reviewers sr
           WHERE sr.kb_folder_id = st.kb AND sr.section_folder_id = st.section
             AND ${listNamesUserSql("sr.reviewers", "$4")}
        )`,
    [vaultId, readerOf, [...docs], userId, rows.map((r) => r.folder_id)],
  );
  for (const r of capped) out.add(r.id);
  return out;
}

/**
 * The path a published-only reader sees: the page's live folder with the NAME
 * it had when it was approved. A rename after publishing is draft metadata and
 * waits for the next verification like the text; a move between folders is
 * not hidden (folder names reach readers anyway). Null `approvedRelPath` (an
 * approval older than the column) falls back to the live path.
 */
export function publishedRelPath(liveRelPath: string, approvedRelPath: string | null): string {
  if (!approvedRelPath) return liveRelPath;
  const slash = liveRelPath.lastIndexOf("/");
  const name = approvedRelPath.slice(approvedRelPath.lastIndexOf("/") + 1);
  return slash < 0 ? name : `${liveRelPath.slice(0, slash + 1)}${name}`;
}
