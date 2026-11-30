import type pg from "pg";

type Queryable = Pick<pg.Pool, "query">;

/**
 * "Who can write drafts" in a knowledge base (migration 047,
 * `knowledge_base_settings.draft_writers`). Writing a draft is editing a page
 * in the knowledge base, so this is a CAP on edit: it never grants anything,
 * it only turns an `edit` the Access grants already give into `view` for
 * someone the setting leaves out. The resolver applies it last, next to locks.
 *
 *   team       everyone on the knowledge base's team (its group's members); for
 *              the company knowledge base (no group) that is everyone
 *   reviewers  the knowledge base's reviewers only
 *   company    no cap
 *
 * Never capped: workspace owners and admins (they manage the knowledge base and
 * can always change the setting back), and the knowledge base's reviewers
 * (who publish pages and so must be able to fix them). Reviewers are the
 * stored list, people directly or through a live group, or with no stored
 * list the team's leads (its department stewards); a section's own list
 * (migration 061) adds its people for that section's pages.
 *
 * The closest knowledge base on the chain decides. Service identities and
 * agent grants do not pass through here: what an admin grants an agent is
 * deliberate, and an agent token is already capped by its minter's
 * `effectivePermission`, which does.
 *
 * `folderIds` is the resource's folder chain, closest first (as
 * `ancestorFolderIds` returns it); a folder resource includes itself. For a
 * FOLDER resource that is the knowledge base itself the check is about the
 * whole knowledge base, so General's own reviewers do not count there: they
 * would otherwise pass `writesKnowledgeBase` and read every section's drafts.
 */
export async function kbDraftWriteAllowed(
  db: Queryable,
  userId: string,
  organizationId: string,
  folderIds: readonly string[],
  role: string | null,
  resource: "doc" | "folder" = "doc",
): Promise<boolean> {
  if (folderIds.length === 0) return true;
  if (role === "owner" || role === "admin") return true;
  const { rows } = await db.query<{ writers: string; group_id: string | null; reviewer: boolean; on_team: boolean }>(
    `WITH kb0 AS (
       SELECT kb.folder_id, kb.group_id, s.draft_writers, s.reviewers,
              array_position($1::text[], kb.folder_id) AS pos
         FROM knowledge_bases kb
         LEFT JOIN knowledge_base_settings s ON s.folder_id = kb.folder_id
        WHERE kb.folder_id = ANY($1::text[]) AND kb.org_id = $2
        ORDER BY array_position($1::text[], kb.folder_id)
        LIMIT 1
     ),
     -- The resource's section (migration 061): the folder right under the
     -- knowledge base on the chain, or the knowledge base itself ("General").
     -- Its own reviewers write drafts there as well as the knowledge base's.
     kb AS (
       SELECT kb0.folder_id, kb0.group_id, kb0.draft_writers, kb0.reviewers,
              NULLIF(sr.reviewers, '[]'::jsonb) AS section_reviewers
         FROM kb0
         LEFT JOIN knowledge_base_section_reviewers sr
                ON sr.kb_folder_id = kb0.folder_id
               AND sr.section_folder_id = CASE WHEN kb0.pos = 1 THEN (CASE WHEN $4::boolean THEN NULL ELSE kb0.folder_id END)
                                               ELSE ($1::text[])[kb0.pos - 1] END
     )
     SELECT COALESCE(kb.draft_writers, 'team') AS writers,
            kb.group_id,
            (kb.section_reviewers IS NOT NULL AND EXISTS (
                   SELECT 1 FROM jsonb_array_elements(kb.section_reviewers) r
                    WHERE (r->>'kind' = 'user' AND r->>'id' = $3)
                       OR (r->>'kind' = 'group' AND EXISTS (
                             SELECT 1 FROM group_members gm
                               JOIN groups g ON g.id = gm.group_id AND g.deleted_at IS NULL
                              WHERE gm.group_id = r->>'id' AND gm.user_id = $3 AND g.org_id = $2))))
            OR CASE WHEN kb.reviewers IS NOT NULL THEN EXISTS (
                   SELECT 1 FROM jsonb_array_elements(kb.reviewers) r
                    WHERE (r->>'kind' = 'user' AND r->>'id' = $3)
                       OR (r->>'kind' = 'group' AND EXISTS (
                             SELECT 1 FROM group_members gm
                               JOIN groups g ON g.id = gm.group_id AND g.deleted_at IS NULL
                              WHERE gm.group_id = r->>'id' AND gm.user_id = $3 AND g.org_id = $2)))
                 ELSE EXISTS (
                   SELECT 1 FROM group_stewards gs
                     JOIN groups g ON g.id = gs.group_id AND g.deleted_at IS NULL
                    WHERE gs.group_id = kb.group_id AND gs.user_id = $3 AND gs.org_id = $2)
            END AS reviewer,
            EXISTS (
              SELECT 1 FROM group_members gm
                JOIN groups g ON g.id = gm.group_id AND g.deleted_at IS NULL
               WHERE gm.group_id = kb.group_id AND gm.user_id = $3 AND g.org_id = $2) AS on_team
       FROM kb`,
    [folderIds, organizationId, userId, resource === "folder"],
  );
  const kb = rows[0];
  if (!kb) return true;
  if (kb.writers === "company" || kb.reviewer) return true;
  if (kb.writers === "team") return kb.group_id === null || kb.on_team;
  return false;
}
