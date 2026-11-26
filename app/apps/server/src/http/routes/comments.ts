import { Hono, type Context } from "hono";
import {
  CommentInputError,
  addReply,
  commentById,
  createThread,
  deleteComment,
  editComment,
  listThreads,
  noteForComments,
  setResolved,
  threadById,
  validateAnchor,
  validateBody,
  validateMentions,
  type NoteRow,
} from "../../comments/store.js";
import { pool } from "../../db/pool.js";
import { orgRole } from "../../permissions/lookup.js";
import { effectivePermission, type Permission } from "../../permissions/resolver.js";
import { getSession } from "../session.js";

/**
 * Inline comments on a note (migration 044, `comments/store.ts`), for the web
 * app's Comments panel. Session-authenticated.
 *
 *   GET    /api/notes/:docId/comments                 every live thread
 *   POST   /api/notes/:docId/comments                 { anchor, body, mentions? } open a thread
 *   POST   /api/comments/threads/:threadId/replies    { body, mentions? }
 *   POST   /api/comments/threads/:threadId/resolve    { resolved: boolean }
 *   PATCH  /api/comments/:commentId                   { body, mentions? }
 *   DELETE /api/comments/:commentId
 *
 * Who: anyone who can READ the note (`effectivePermission` is not `none`) reads
 * and writes comments, view-only readers included: feedback from the people who
 * read a page is the point. Resolving or reopening a thread needs one of: it is
 * your thread, you can edit the note, or you are a vault owner/admin. Editing
 * a comment is its author's alone (a person, never the minter of an agent's
 * token); deleting is its author's or an owner/admin's, and deleting a
 * thread's opening comment deletes the thread. Every refusal is checked on the
 * request, against the note's CURRENT access, so losing the note loses its
 * comments too. A note the caller cannot read answers 403 with no content, an
 * unknown or deleted one 404.
 *
 * Every write answers with the note's full thread list (the same body as the
 * GET) and announces `comments` on the vault channel, which subscribers who can
 * read the note turn into a re-read.
 */

export interface CommentRouteDeps {
  onCommentsChanged?: (vaultId: string, docId: string) => void;
}

interface Viewer {
  userId: string;
  perm: Permission;
  admin: boolean;
}

type Json = Record<string, unknown>;

function refusal(err: unknown): { status: 400; body: Json } | null {
  if (err instanceof CommentInputError) return { status: 400, body: { error: err.message, code: err.code } };
  return null;
}

async function viewerFor(userId: string, note: NoteRow): Promise<Viewer> {
  const [perm, role] = await Promise.all([effectivePermission(userId, note.docId), orgRole(note.orgId, userId)]);
  return { userId, perm, admin: role === "owner" || role === "admin" };
}

/**
 * An agent's thread is the agent's, never its token minter's: "your own
 * thread" counts only one a person opened themselves (as `editComment` does).
 */
export function canResolve(v: Viewer, t: { createdBy: string | null; createdByAgent: boolean }): boolean {
  if (v.perm === "none") return false;
  return v.perm === "edit" || v.admin || (t.createdBy === v.userId && t.createdBy !== null && !t.createdByAgent);
}

async function shaped(note: NoteRow, v: Viewer) {
  const { threads, truncated } = await listThreads(note.docId);
  return {
    docId: note.docId,
    truncated,
    canComment: v.perm !== "none",
    threads: threads.map((t) => ({
      ...t,
      canResolve: canResolve(v, t),
      comments: t.comments.map((c) => {
        // An agent's comment is the agent's, never its token minter's.
        const mine = c.author.kind === "human" && c.author.userId === v.userId;
        return { ...c, canEdit: mine, canDelete: mine || v.admin };
      }),
    })),
  };
}

async function humanParticipant(orgId: string, userId: string): Promise<string | null> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM participants
      WHERE organization_id = $1 AND user_id = $2 AND kind = 'human' AND deactivated_at IS NULL
      LIMIT 1`,
    [orgId, userId],
  );
  return rows[0]?.id ?? null;
}

export function createCommentRoutes(deps: CommentRouteDeps = {}): Hono {
  const routes = new Hono();

  /** Session + the note + what this caller may do there, or the refusal to send. */
  async function gate(c: Context, docId: string) {
    const session = await getSession(c);
    if (!session) return { res: c.json({ error: "Authentication required" }, 401) } as const;
    const note = await noteForComments(docId);
    if (!note) return { res: c.json({ error: "Unknown note" }, 404) } as const;
    const viewer = await viewerFor(session.userId, note);
    if (viewer.perm === "none") {
      return { res: c.json({ error: "You do not have access to this note", code: "no_access" }, 403) } as const;
    }
    return { note, viewer } as const;
  }

  const changed = (note: NoteRow) => deps.onCommentsChanged?.(note.vaultId, note.docId);

  routes.get("/notes/:docId/comments", async (c) => {
    const g = await gate(c, c.req.param("docId"));
    if ("res" in g) return g.res;
    return c.json(await shaped(g.note, g.viewer));
  });

  routes.post("/notes/:docId/comments", async (c) => {
    const g = await gate(c, c.req.param("docId"));
    if ("res" in g) return g.res;
    const body = (await c.req.json().catch(() => null)) as Json | null;
    try {
      const anchor = validateAnchor(body?.anchor);
      const text = validateBody(body?.body);
      const mentions = await validateMentions(g.note.orgId, body?.mentions);
      const threadId = await createThread(g.note, anchor, text, mentions, {
        userId: g.viewer.userId,
        participantId: await humanParticipant(g.note.orgId, g.viewer.userId),
        via: "web",
      });
      changed(g.note);
      return c.json({ threadId, ...(await shaped(g.note, g.viewer)) }, 201);
    } catch (err) {
      const r = refusal(err);
      if (r) return c.json(r.body, r.status);
      throw err;
    }
  });

  routes.post("/comments/threads/:threadId/replies", async (c) => {
    const thread = await threadById(c.req.param("threadId"));
    if (!thread) {
      if (!(await getSession(c))) return c.json({ error: "Authentication required" }, 401);
      return c.json({ error: "Unknown comment thread" }, 404);
    }
    const g = await gate(c, thread.docId);
    if ("res" in g) return g.res;
    const body = (await c.req.json().catch(() => null)) as Json | null;
    try {
      const text = validateBody(body?.body);
      const mentions = await validateMentions(g.note.orgId, body?.mentions);
      await addReply(thread, text, mentions, {
        userId: g.viewer.userId,
        participantId: await humanParticipant(g.note.orgId, g.viewer.userId),
        via: "web",
      });
      changed(g.note);
      return c.json(await shaped(g.note, g.viewer), 201);
    } catch (err) {
      const r = refusal(err);
      if (r) return c.json(r.body, r.status);
      throw err;
    }
  });

  routes.post("/comments/threads/:threadId/resolve", async (c) => {
    const thread = await threadById(c.req.param("threadId"));
    if (!thread) {
      if (!(await getSession(c))) return c.json({ error: "Authentication required" }, 401);
      return c.json({ error: "Unknown comment thread" }, 404);
    }
    const g = await gate(c, thread.docId);
    if ("res" in g) return g.res;
    const body = (await c.req.json().catch(() => null)) as Json | null;
    if (typeof body?.resolved !== "boolean") {
      return c.json({ error: "resolved must be true or false", code: "invalid_resolved" }, 400);
    }
    if (!canResolve(g.viewer, thread)) {
      return c.json(
        {
          error: "Only the person who started this thread, someone who can edit the page, or a workspace admin can resolve it",
          code: "cannot_resolve",
        },
        403,
      );
    }
    await setResolved(thread.id, body.resolved, {
      userId: g.viewer.userId,
      participantId: await humanParticipant(g.note.orgId, g.viewer.userId),
      via: "web",
    });
    changed(g.note);
    return c.json(await shaped(g.note, g.viewer));
  });

  routes.patch("/comments/:commentId", async (c) => {
    const row = await commentById(c.req.param("commentId"));
    if (!row) {
      if (!(await getSession(c))) return c.json({ error: "Authentication required" }, 401);
      return c.json({ error: "Unknown comment" }, 404);
    }
    const g = await gate(c, row.docId);
    if ("res" in g) return g.res;
    if (row.authorIsAgent || row.authorUserId !== g.viewer.userId) {
      return c.json({ error: "Only the comment's author can edit it", code: "not_author" }, 403);
    }
    const body = (await c.req.json().catch(() => null)) as Json | null;
    try {
      const text = validateBody(body?.body);
      const mentions = await validateMentions(g.note.orgId, body?.mentions);
      await editComment(row.id, text, mentions);
      changed(g.note);
      return c.json(await shaped(g.note, g.viewer));
    } catch (err) {
      const r = refusal(err);
      if (r) return c.json(r.body, r.status);
      throw err;
    }
  });

  routes.delete("/comments/:commentId", async (c) => {
    const row = await commentById(c.req.param("commentId"));
    if (!row) {
      if (!(await getSession(c))) return c.json({ error: "Authentication required" }, 401);
      return c.json({ error: "Unknown comment" }, 404);
    }
    const g = await gate(c, row.docId);
    if ("res" in g) return g.res;
    const mine = !row.authorIsAgent && row.authorUserId === g.viewer.userId;
    if (!mine && !g.viewer.admin) {
      return c.json({ error: "Only the comment's author or a workspace admin can delete it", code: "not_author" }, 403);
    }
    const { threadDeleted } = await deleteComment(row);
    changed(g.note);
    return c.json({ threadDeleted, ...(await shaped(g.note, g.viewer)) });
  });

  return routes;
}
