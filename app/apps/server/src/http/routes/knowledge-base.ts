import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { currentApproval } from "../../approvals/store.js";
import { pool } from "../../db/pool.js";
import { isNamedVerifier, readLifecycle } from "../../governance/verification.js";
import {
  knowledgeBaseOfDoc,
  listKnowledgeBases,
  publishedRelPath,
  writesKnowledgeBase,
  type KnowledgeBase,
} from "../../knowledge/base.js";
import { canManageKnowledgeBase } from "../../knowledge/base-settings.js";
import { sharedTreeLoader } from "../../spaces/admins.js";
import { attributeChanges, contributors, countChanges, type Person, type Snapshot } from "../../knowledge/changes.js";
import { revisionOf, type DocWriter } from "../../mcp/doc-writer.js";
import { orgRole } from "../../permissions/lookup.js";
import { effectivePermission, publishedReadPermission } from "../../permissions/resolver.js";
import {
  listPublishedReadableDocsInVault,
  listReadableDocsInVault,
  listVisibleFolders,
} from "../../permissions/vault-docs.js";
import { hiddenNotesAmong } from "../../registry/note-kinds.js";
import type { TypeDef } from "../../pagetypes/defs.js";
import { effectiveTypes } from "../../pagetypes/match.js";
import { listTypeDefs } from "../../pagetypes/store.js";
import { excerptOf } from "../../portal/excerpt.js";
import { noteIcon } from "../../render/presentation.js";
import { listTags } from "./sidebar-lists.js";
import { reviewAction } from "../../knowledge/review.js";
import { getSession } from "../session.js";

/**
 * Knowledge bases (migration 046, `knowledge/base.ts`): the web page's routes.
 *
 *   GET  /api/orgs/:orgId/knowledge-bases            every space's knowledge base the caller can see
 *   POST /api/vaults/:vaultId/knowledge-base         { groupId? } owner/admin: the company's (no
 *                                                    groupId) or a team's, created once
 *   GET  /api/vaults/:vaultId/knowledge-base/:folderId/tree   its pages, as this caller reads them
 *   GET  /api/notes/:docId/kb                        one page as this caller reads it
 *   POST /api/notes/:docId/kb/review { action: submit | send_back, message? }
 *                                                    Draft -> In review -> back (`knowledge/review.ts`)
 *   POST /api/orgs/:orgId/kb-status { docIds }       statuses for a list (other screens)
 *
 * The rule every route keeps: someone whose live access is capped away
 * (`effectivePermission` none) but whose grants reach the page
 * (`publishedReadPermission` not none) gets the PUBLISHED text and nothing
 * about the draft (not its revision, its change count, who is editing it or
 * whether it is in review). A page with no approval does not exist for them:
 * every route answers as for an unknown page.
 */

export interface KnowledgeBaseRouteDeps {
  docWriter: DocWriter;
  onRegistryChanged?: (vaultId: string, originId: string | null) => void;
  onAclChanged?: (vaultId: string) => void;
  disconnectDoc?: (vaultId: string, docId: string) => void;
}

export const KB_FOLDER_NAME = "Knowledge base";
export const KB_STATUS_MAX = 500;

type PageStatus = "draft" | "in_review" | "verified";

async function personOf(userId: string | null): Promise<Person | null> {
  if (!userId) return null;
  const { rows } = await pool.query<{ name: string | null }>('SELECT name FROM "user" WHERE id = $1', [userId]);
  return { id: userId, name: rows[0]?.name ?? null };
}

function statusOf(approvalRevision: string | null, liveRevision: string | null, inReview: boolean): PageStatus {
  if (inReview) return "in_review";
  if (approvalRevision !== null && approvalRevision === liveRevision) return "verified";
  return "draft";
}

/** The folder rows of one knowledge base the caller can see, root first. */
/** How much of a page's text the tree reads for its row: the frontmatter and the first lines. */
const KB_HEAD_CHARS = 8000;
const KB_EXCERPT_CHARS = 280;

/**
 * What a list row and a front-page card draw for a page, cut from the text
 * THIS reader may see (the live text for someone who reads drafts, the
 * approved text for a published-only reader): its first `type`, its own icon,
 * its tags and a short excerpt. Null text = nothing known yet.
 */
function pageFace(head: string | null, defs: readonly TypeDef[]) {
  if (head === null) return { type: null, icon: null, tags: [] as string[], excerpt: null };
  const type = effectiveTypes(head, defs)[0] ?? null;
  return { type, icon: noteIcon(head), tags: listTags(head), excerpt: excerptOf(head, KB_EXCERPT_CHARS) };
}

async function kbFolders(userId: string, kb: KnowledgeBase, rootPath: string) {
  const prefix = `${rootPath.toLowerCase()}/`;
  return (await listVisibleFolders(userId, kb.vaultId))
    .filter((f) => f.id === kb.folderId || f.path.toLowerCase().startsWith(prefix))
    .map((f) => ({ id: f.id, parentId: f.id === kb.folderId ? null : f.parent_id, name: f.name, path: f.path, sort: f.sort }));
}

export function createKnowledgeBaseRoutes(deps: KnowledgeBaseRouteDeps): Hono {
  const routes = new Hono();

  routes.get("/orgs/:orgId/knowledge-bases", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    if (!(await orgRole(orgId, session.userId))) return c.json({ error: "Not a member of this workspace" }, 403);
    const kbs = await listKnowledgeBases(orgId);
    const visibleByVault = new Map<string, Map<string, string>>();
    // One team tree read for the whole list, not one per knowledge base.
    const trees: Record<string, ReturnType<typeof sharedTreeLoader>> = {};
    const out = [];
    for (const kb of kbs) {
      let visible = visibleByVault.get(kb.vaultId);
      if (!visible) {
        visible = new Map((await listVisibleFolders(session.userId, kb.vaultId)).map((f) => [f.id, f.path]));
        visibleByVault.set(kb.vaultId, visible);
      }
      const path = visible.get(kb.folderId);
      if (path === undefined) continue;
      out.push({
        folderId: kb.folderId,
        vaultId: kb.vaultId,
        groupId: kb.groupId,
        path,
        writes: await writesKnowledgeBase(session.userId, kb),
        // May this person open its Space settings (`knowledge-base-settings.ts`)?
        canManage: (await canManageKnowledgeBase(session.userId, kb, undefined, (trees[kb.orgId] ??= sharedTreeLoader(kb.orgId)))) !== null,
      });
    }
    return c.json({ knowledgeBases: out });
  });

  routes.post("/vaults/:vaultId/knowledge-base", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const v = await pool.query<{ organization_id: string }>("SELECT organization_id FROM vaults WHERE id = $1", [vaultId]);
    const orgId = v.rows[0]?.organization_id;
    if (!orgId) return c.json({ error: "Unknown workspace" }, 404);
    const role = await orgRole(orgId, session.userId);
    if (!role) return c.json({ error: "Not a member of this workspace" }, 403);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only a workspace owner or admin can set up a knowledge base", code: "not_admin" }, 403);
    }
    const body = await c.req.json().catch(() => ({}));
    const groupId: string | null = body?.groupId ?? null;
    if (groupId !== null && typeof groupId !== "string") {
      return c.json({ error: "groupId must be a string or null", code: "invalid_group" }, 400);
    }

    const client = await pool.connect();
    let result: { folderId: string; path: string; created: boolean; folderCreated: boolean };
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('kb:' || $1))", [vaultId]);
      const existing = await client.query<{ folder_id: string; path: string }>(
        `SELECT k.folder_id, f.path FROM knowledge_bases k JOIN folders f ON f.id = k.folder_id
          WHERE k.vault_id = $1 AND k.group_id IS NOT DISTINCT FROM $2`,
        [vaultId, groupId],
      );
      if (existing.rows[0]) {
        await client.query("COMMIT");
        return c.json({ folderId: existing.rows[0].folder_id, path: existing.rows[0].path, created: false });
      }

      // A team's knowledge base lives inside the team's own folder: the
      // shallowest folder of this vault its group holds view/edit on.
      let parent: { id: string; path: string } | null = null;
      if (groupId !== null) {
        const g = await client.query("SELECT 1 FROM groups WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL", [
          groupId,
          orgId,
        ]);
        if (g.rowCount === 0) {
          await client.query("ROLLBACK");
          return c.json({ error: "Unknown team", code: "unknown_group" }, 404);
        }
        const f = await client.query<{ id: string; path: string }>(
          `SELECT f.id, f.path FROM shares s JOIN folders f ON f.id = s.resource_id
            WHERE s.resource_type = 'folder' AND s.principal_type = 'group' AND s.principal_id = $1
              AND s.permission IN ('view', 'edit') AND f.vault_id = $2
            ORDER BY length(f.path), f.path LIMIT 1`,
          [groupId, vaultId],
        );
        parent = f.rows[0] ?? null;
        if (!parent) {
          await client.query("ROLLBACK");
          return c.json(
            { error: "This team has no folder in this workspace yet, so it has no space to hold a knowledge base", code: "team_has_no_folder" },
            409,
          );
        }
      }
      const path = parent ? `${parent.path}/${KB_FOLDER_NAME}` : KB_FOLDER_NAME;

      // Adopt a folder already at that path, else make it.
      let folderId: string;
      let folderCreated = false;
      const at = await client.query<{ id: string }>(
        "SELECT id FROM folders WHERE vault_id = $1 AND lower(path) = lower($2)",
        [vaultId, path],
      );
      if (at.rows[0]) {
        folderId = at.rows[0].id;
      } else {
        folderId = randomUUID();
        folderCreated = true;
        await client.query(
          `INSERT INTO folders (id, vault_id, parent_id, name, path, sort, created_by)
           VALUES ($1, $2, $3, $4, $5, 0, $6)`,
          [folderId, vaultId, parent?.id ?? null, KB_FOLDER_NAME, path, session.userId],
        );
      }
      // One knowledge base never sits inside another, nor inside a personal space.
      const clash = await client.query(
        `WITH RECURSIVE up AS (
            SELECT id, parent_id FROM folders WHERE id = $1
            UNION ALL SELECT f.id, f.parent_id FROM folders f JOIN up ON f.id = up.parent_id
         ), down AS (
            SELECT id FROM folders WHERE id = $1
            UNION ALL SELECT f.id FROM folders f JOIN down ON f.parent_id = down.id
         )
         SELECT 1 FROM knowledge_bases WHERE folder_id IN (SELECT id FROM up UNION SELECT id FROM down)
         UNION ALL
         SELECT 1 FROM personal_spaces WHERE folder_id IN (SELECT id FROM up)
         LIMIT 1`,
        [folderId],
      );
      if ((clash.rowCount ?? 0) > 0) {
        await client.query("ROLLBACK");
        return c.json(
          { error: "That folder already sits inside, or holds, another knowledge base or a personal space", code: "nested_knowledge_base" },
          409,
        );
      }
      await client.query(
        `INSERT INTO knowledge_bases (folder_id, org_id, vault_id, group_id, created_by) VALUES ($1, $2, $3, $4, $5)`,
        [folderId, orgId, vaultId, groupId, session.userId],
      );
      await client.query("COMMIT");
      result = { folderId, path, created: true, folderCreated };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    // Marking a folder narrows access for its readers: close every live socket
    // on its pages (each reconnect re-resolves) and have every vault channel
    // re-resolve its readable set.
    if (!result.folderCreated && deps.disconnectDoc) {
      const { rows } = await pool.query<{ id: string }>(
        `WITH RECURSIVE sub AS (
            SELECT id FROM folders WHERE id = $1
            UNION ALL SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id
         ) SELECT id FROM notes WHERE folder_id IN (SELECT id FROM sub)`,
        [result.folderId],
      );
      for (const r of rows) deps.disconnectDoc(vaultId, r.id);
    }
    deps.onAclChanged?.(vaultId);
    if (result.folderCreated) deps.onRegistryChanged?.(vaultId, null);
    return c.json({ folderId: result.folderId, path: result.path, created: true }, 201);
  });

  routes.get("/vaults/:vaultId/knowledge-base/:folderId/tree", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const folderId = c.req.param("folderId");
    const { rows: kbRows } = await pool.query<{ org_id: string; group_id: string | null; path: string }>(
      `SELECT k.org_id, k.group_id, f.path FROM knowledge_bases k JOIN folders f ON f.id = k.folder_id
        WHERE k.folder_id = $1 AND k.vault_id = $2`,
      [folderId, vaultId],
    );
    const kbRow = kbRows[0];
    if (!kbRow || !(await orgRole(kbRow.org_id, session.userId))) {
      return c.json({ error: "Unknown knowledge base" }, 404);
    }
    const kb: KnowledgeBase = { folderId, orgId: kbRow.org_id, vaultId, groupId: kbRow.group_id };
    const folders = await kbFolders(session.userId, kb, kbRow.path);
    if (!folders.some((f) => f.id === folderId)) return c.json({ error: "Unknown knowledge base" }, 404);

    const prefix = `${kbRow.path.toLowerCase()}/`;
    const { rows: notes } = await pool.query<{
      id: string;
      rel_path: string;
      folder_id: string | null;
      approval_revision: string | null;
      approved_at: Date | null;
      approved_rel_path: string | null;
      live_revision: string | null;
      lifecycle: string | null;
      live_head: string | null;
      approved_head: string | null;
      edited_at: Date | null;
      owner_name: string | null;
    }>(
      `SELECT n.id, n.rel_path, n.folder_id, ap.revision AS approval_revision, ap.approved_at, ap.rel_path AS approved_rel_path,
              ks.source_revision AS live_revision, lc.state AS lifecycle,
              left(ni.content, ${KB_HEAD_CHARS}) AS live_head, ap.head AS approved_head,
              COALESCE(n.last_edited_at, n.updated_at, n.created_at) AS edited_at, u.name AS owner_name
         FROM notes n
         LEFT JOIN note_knowledge_state ks ON ks.doc_id = n.id
         LEFT JOIN note_lifecycle lc ON lc.doc_id = n.id
         LEFT JOIN note_index ni ON ni.doc_id = n.id AND ni.vault_id = n.vault_id
         LEFT JOIN "user" u ON u.id = n.created_by
         LEFT JOIN LATERAL (
           SELECT a.revision, a.approved_at, a.rel_path, left(a.content, ${KB_HEAD_CHARS}) AS head
             FROM note_approvals a WHERE a.doc_id = n.id ORDER BY a.id DESC LIMIT 1
         ) ap ON true
        WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND starts_with(lower(n.rel_path), $2)
        ORDER BY lower(n.rel_path)`,
      [vaultId, prefix],
    );
    const live = await listReadableDocsInVault(session.userId, vaultId);
    const published = await listPublishedReadableDocsInVault(session.userId, vaultId);
    const typeDefs = await listTypeDefs(vaultId);
    const hidden = await hiddenNotesAmong(
      notes.map((n) => n.id),
      vaultId,
    );
    const pages = [];
    for (const n of notes) {
      if (hidden.has(n.id)) continue;
      if (live.has(n.id)) {
        pages.push({
          docId: n.id,
          relPath: n.rel_path,
          folderId: n.folder_id,
          access: "live" as const,
          status: statusOf(n.approval_revision, n.live_revision, n.lifecycle === "in_review"),
          publishedAt: n.approved_at ? new Date(n.approved_at).toISOString() : null,
          updatedAt: n.edited_at ? new Date(n.edited_at).toISOString() : null,
          ownerName: n.owner_name,
          ...pageFace(n.live_head, typeDefs),
        });
      } else if (published.has(n.id) && n.approval_revision !== null) {
        pages.push({
          docId: n.id,
          relPath: publishedRelPath(n.rel_path, n.approved_rel_path),
          folderId: n.folder_id,
          access: "published" as const,
          status: "verified" as const,
          publishedAt: n.approved_at ? new Date(n.approved_at).toISOString() : null,
          // A published-only reader gets the approved text's face, never the draft's.
          updatedAt: n.approved_at ? new Date(n.approved_at).toISOString() : null,
          ownerName: n.owner_name,
          ...pageFace(n.approved_head, typeDefs),
        });
      }
    }
    const writes = await writesKnowledgeBase(session.userId, kb);
    // A reader sees only folders that lead to a page they can read.
    let shown = folders;
    if (!writes) {
      const keep = new Set<string>([folderId]);
      const byId = new Map(folders.map((f) => [f.id, f]));
      for (const p of pages) {
        let cur = p.folderId ? byId.get(p.folderId) : undefined;
        while (cur && !keep.has(cur.id)) {
          keep.add(cur.id);
          cur = cur.parentId ? byId.get(cur.parentId) : undefined;
        }
      }
      shown = folders.filter((f) => keep.has(f.id));
    }
    return c.json({
      knowledgeBase: { folderId, vaultId, groupId: kb.groupId, path: kbRow.path, writes },
      folders: shown,
      pages,
    });
  });

  routes.get("/notes/:docId/kb", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("docId");
    const { rows } = await pool.query<{
      vault_id: string;
      organization_id: string;
      created_by: string | null;
      last_edited_by: string | null;
      last_edited_at: Date | null;
      rel_path: string;
    }>(
      `SELECT n.vault_id, v.organization_id, n.created_by, n.last_edited_by, n.last_edited_at, n.rel_path
         FROM notes n JOIN vaults v ON v.id = n.vault_id
        WHERE n.id = $1 AND n.deleted_at IS NULL`,
      [docId],
    );
    const note = rows[0];
    if (!note) return c.json({ error: "Unknown note" }, 404);
    const livePerm = await effectivePermission(session.userId, docId);
    const kb = await knowledgeBaseOfDoc(docId);
    const approval = kb || livePerm !== "none" ? await currentApproval(docId) : null;

    if (livePerm === "none") {
      // Published-only: the page exists for them only once it was published.
      if (!kb || !approval || (await publishedReadPermission(session.userId, docId)) === "none") {
        return c.json({ error: "Unknown note" }, 404);
      }
      return c.json({
        knowledgeBase: { folderId: kb.folderId, groupId: kb.groupId },
        vaultId: note.vault_id,
        relPath: publishedRelPath(note.rel_path, approval.relPath),
        access: "published",
        status: "verified",
        author: await personOf(note.created_by),
        published: {
          revision: approval.revision,
          publishedAt: approval.approvedAt,
          publishedBy: approval.approvedBy,
          content: approval.content,
        },
        inReview: null,
        changes: null,
        canEdit: false,
        canSubmit: false,
        canPublish: false,
        canSendBack: false,
      });
    }

    const live = await deps.docWriter.peekContent(note.vault_id, docId);
    const liveRevision = live === null ? null : revisionOf(live);
    const lifecycle = await readLifecycle(docId);
    const inReview = lifecycle?.state === "in_review";
    const role = await orgRole(note.organization_id, session.userId);
    const reviewer =
      role === "owner" || role === "admin" || (role !== null && (await isNamedVerifier(session.userId, docId)));

    let changes: { count: number; contributors: Person[]; ops: ReturnType<typeof attributeChanges> } | null = null;
    if (kb && approval && live !== null && liveRevision !== approval.revision) {
      const { rows: versions } = await pool.query<{
        content: string;
        author_id: string | null;
        author_name: string | null;
        created_at: Date;
      }>(
        `SELECT v.content, v.author_id, u.name AS author_name, v.created_at
           FROM note_versions v LEFT JOIN "user" u ON u.id = v.author_id
          WHERE v.doc_id = $1 AND v.created_at > $2
          ORDER BY v.id`,
        [docId, approval.approvedAt],
      );
      const snaps: Snapshot[] = versions.map((v) => ({
        text: v.content,
        by: v.author_id ? { id: v.author_id, name: v.author_name } : null,
        at: new Date(v.created_at).toISOString(),
      }));
      snaps.push({
        text: live,
        by: await personOf(note.last_edited_by),
        at: note.last_edited_at ? new Date(note.last_edited_at).toISOString() : null,
      });
      const ops = attributeChanges(approval.content, snaps);
      changes = { count: countChanges(ops), contributors: contributors(ops), ops };
    }

    return c.json({
      knowledgeBase: kb ? { folderId: kb.folderId, groupId: kb.groupId } : null,
      vaultId: note.vault_id,
      relPath: note.rel_path,
      access: "live",
      status: statusOf(approval?.revision ?? null, liveRevision, inReview),
      author: await personOf(note.created_by),
      liveRevision,
      published: approval
        ? {
            revision: approval.revision,
            publishedAt: approval.approvedAt,
            publishedBy: approval.approvedBy,
            content: approval.content,
          }
        : null,
      inReview:
        inReview && lifecycle
          ? { requestedBy: await personOf(lifecycle.setBy), requestedAt: lifecycle.setAt, revision: lifecycle.revision }
          : null,
      changes,
      // Whether this person may edit the page itself (moving it into a knowledge base needs it).
      canEdit: livePerm === "edit",
      canSubmit: livePerm === "edit" && !inReview,
      canPublish: reviewer,
      canSendBack: inReview && (reviewer || lifecycle?.setBy === session.userId),
    });
  });

  routes.post("/notes/:docId/kb/review", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("docId");
    const body = await c.req.json().catch(() => ({}));
    const action = body?.action;
    const message = body?.message ?? null;
    if (action !== "submit" && action !== "send_back") {
      return c.json({ error: "action must be submit or send_back", code: "invalid_action" }, 400);
    }
    if (message !== null && typeof message !== "string") {
      return c.json({ error: "message must be a string", code: "invalid_message" }, 400);
    }
    const result = await reviewAction({
      userId: session.userId,
      docId,
      action,
      message,
      permission: await effectivePermission(session.userId, docId),
      docWriter: deps.docWriter,
    });
    if (!result.ok) return c.json({ error: result.error, code: result.code }, result.status);
    return c.json({ state: result.state, revision: result.revision ?? null });
  });

  routes.post("/orgs/:orgId/kb-status", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    if (!(await orgRole(orgId, session.userId))) return c.json({ error: "Not a member of this workspace" }, 403);
    const body = await c.req.json().catch(() => ({}));
    const docIds = body?.docIds;
    if (!Array.isArray(docIds) || docIds.some((d) => typeof d !== "string") || docIds.length > KB_STATUS_MAX) {
      return c.json({ error: `docIds must be an array of at most ${KB_STATUS_MAX} ids`, code: "invalid_doc_ids" }, 400);
    }
    const { rows } = await pool.query<{
      id: string;
      vault_id: string;
      approval_revision: string | null;
      approved_at: Date | null;
      live_revision: string | null;
      lifecycle: string | null;
    }>(
      `SELECT n.id, n.vault_id, ap.revision AS approval_revision, ap.approved_at,
              ks.source_revision AS live_revision, lc.state AS lifecycle
         FROM notes n JOIN vaults v ON v.id = n.vault_id
         LEFT JOIN note_knowledge_state ks ON ks.doc_id = n.id
         LEFT JOIN note_lifecycle lc ON lc.doc_id = n.id
         LEFT JOIN LATERAL (
           SELECT a.revision, a.approved_at FROM note_approvals a WHERE a.doc_id = n.id ORDER BY a.id DESC LIMIT 1
         ) ap ON true
        WHERE v.organization_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])`,
      [orgId, docIds],
    );
    const sets = new Map<string, { live: Set<string>; published: Set<string> }>();
    const out: Record<string, unknown> = {};
    for (const r of rows) {
      let s = sets.get(r.vault_id);
      if (!s) {
        s = {
          live: await listReadableDocsInVault(session.userId, r.vault_id),
          published: await listPublishedReadableDocsInVault(session.userId, r.vault_id),
        };
        sets.set(r.vault_id, s);
      }
      const kb = await knowledgeBaseOfDoc(r.id);
      const publishedAt = r.approved_at ? new Date(r.approved_at).toISOString() : null;
      if (s.live.has(r.id)) {
        out[r.id] = {
          knowledgeBase: kb ? { folderId: kb.folderId, groupId: kb.groupId } : null,
          access: "live",
          status: statusOf(r.approval_revision, r.live_revision, r.lifecycle === "in_review"),
          publishedAt,
        };
      } else if (kb && s.published.has(r.id) && r.approval_revision !== null) {
        out[r.id] = { knowledgeBase: { folderId: kb.folderId, groupId: kb.groupId }, access: "published", status: "verified", publishedAt };
      }
      // Anything else is left out: unknown and unreadable look the same.
    }
    return c.json({ statuses: out });
  });

  return routes;
}
