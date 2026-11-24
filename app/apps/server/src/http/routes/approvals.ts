import { Hono } from "hono";
import { recordApproval, UnstorableApprovalError } from "../../approvals/store.js";
import { pool } from "../../db/pool.js";
import { revisionOf, type DocWriter } from "../../mcp/doc-writer.js";
import { orgRole } from "../../permissions/lookup.js";
import { effectivePermission } from "../../permissions/resolver.js";
import { getSession } from "../session.js";

/**
 * The reviewer action (session-authenticated):
 *
 *   POST /api/notes/:id/approvals   { expectedRevision }
 *
 * Approves the note's LIVE text, but only if it is still the text the reviewer
 * read: `expectedRevision` is required, and a mismatch is a 409 with the
 * current revision and no row written. What is stored is exactly the text that
 * hashed to `expectedRevision`, so the decision is bound to what was reviewed.
 *
 * Gate: an org owner/admin who can also READ the note (`effectivePermission`
 * is not `none`) — the role alone no longer implies content access (a Private
 * vault). A plain member cannot approve, whatever their edit rights.
 */

export interface ApprovalRouteDeps {
  docWriter: DocWriter;
}

export function createApprovalRoutes(deps: ApprovalRouteDeps): Hono {
  const routes = new Hono();

  routes.post("/notes/:id/approvals", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("id");
    const { rows } = await pool.query<{ vault_id: string; organization_id: string }>(
      `SELECT n.vault_id, v.organization_id
         FROM notes n JOIN vaults v ON v.id = n.vault_id
        WHERE n.id = $1 AND n.deleted_at IS NULL`,
      [docId],
    );
    const note = rows[0];
    if (!note) return c.json({ error: "Unknown note" }, 404);

    const role = await orgRole(note.organization_id, session.userId);
    if (
      (role !== "owner" && role !== "admin") ||
      (await effectivePermission(session.userId, docId)) === "none"
    ) {
      return c.json({ error: "Only a vault owner or admin who can read this note can approve it" }, 403);
    }

    const body = await c.req.json().catch(() => ({}));
    const expectedRevision = body?.expectedRevision;
    if (typeof expectedRevision !== "string" || expectedRevision.length === 0) {
      return c.json({ error: "expectedRevision is required", code: "expected_revision_required" }, 400);
    }

    const content = await deps.docWriter.readContent(note.vault_id, docId);
    const currentRevision = revisionOf(content);
    if (currentRevision !== expectedRevision) {
      return c.json(
        {
          error: "The note changed since it was reviewed. Read it again and approve that revision.",
          code: "revision_conflict",
          currentRevision,
        },
        409,
      );
    }
    try {
      const approval = await recordApproval({
        docId,
        vaultId: note.vault_id,
        content,
        approvedBy: session.userId,
      });
      return c.json(
        {
          id: approval.id,
          docId,
          revision: approval.revision,
          approvedAt: approval.approvedAt,
          approvedBy: session.userId,
        },
        201,
      );
    } catch (err) {
      if (err instanceof UnstorableApprovalError) {
        return c.json({ error: err.message, code: "content_not_storable" }, 422);
      }
      throw err;
    }
  });

  return routes;
}
