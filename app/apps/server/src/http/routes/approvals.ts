import { Hono } from "hono";
import {
  currentApproval,
  currentApprovalSummary,
  recordApproval,
  UnstorableApprovalError,
} from "../../approvals/store.js";
import { pool } from "../../db/pool.js";
import { resweepNotes } from "../../governance/sweep.js";
import { clearInReview, dbNow, isNamedVerifier, readLifecycle } from "../../governance/verification.js";
import { chunkDoc } from "../../index/chunks.js";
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
 * A note whose content has never reached this server (no live session, no
 * persisted CRDT) is refused with 409 `content_not_on_server`: "not uploaded
 * yet" is not "empty", and approving "" for it would bind the decision to text
 * nobody reviewed.
 *
 * Gate: an org owner/admin, or a NAMED verifier of the note's effective
 * verification rule (migration 042, `governance/verification.ts`), who can
 * also READ the note (`effectivePermission` is not `none`) — the role alone no
 * longer implies content access (a Private vault). Any other member cannot
 * approve, whatever their edit rights. An approval ends a pending review
 * request (`note_lifecycle` in_review).
 *
 * The status read behind the desktop's Approval card:
 *
 *   GET /api/notes/:id/approval[?content=1]
 *
 * Anyone who can read the note (`effectivePermission` is not `none`, else 403)
 * gets `{ status, approvedRevision, approvedAt, approvedBy, liveRevision,
 * canApprove }`. `status` compares the newest `note_approvals` row with the
 * live text: `approved` (same revision), `draft` (an approval exists and the
 * live text is something else) or `none`. `liveRevision` is null while the
 * note's content has not reached the server. `canApprove` is the POST's gate
 * for this caller. The approved markdown is returned as `content` only with
 * `?content=1`.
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
    const mayApprove =
      role === "owner" || role === "admin" || (role !== null && (await isNamedVerifier(session.userId, docId)));
    if (!mayApprove || (await effectivePermission(session.userId, docId)) === "none") {
      return c.json(
        { error: "Only a workspace owner or admin, or one of the note's verifiers, who can read this note can approve it" },
        403,
      );
    }

    const body = await c.req.json().catch(() => ({}));
    const expectedRevision = body?.expectedRevision;
    if (typeof expectedRevision !== "string" || expectedRevision.length === 0) {
      return c.json({ error: "expectedRevision is required", code: "expected_revision_required" }, 400);
    }

    // The person who changed a verified page never approves their own change
    // (`maySignOffEdit`), unless they are a workspace owner or admin.
    if (!(role === "owner" || role === "admin")) {
      const lc = await readLifecycle(docId);
      if (lc?.state === "in_review" && lc.origin === "edited_after_verified" && lc.setBy === session.userId) {
        return c.json(
          { error: "Someone other than the person who changed it has to approve this page", code: "self_sign_off" },
          403,
        );
      }
    }

    // Taken BEFORE the read: a review request made after it is for text this
    // approval never saw, and survives it (`clearInReview`).
    const textReadAt = await dbNow();
    const content = await deps.docWriter.peekContent(note.vault_id, docId);
    if (content === null) {
      return c.json(
        {
          error: "This note's content has not reached the server yet. Let it finish syncing, then approve it.",
          code: "content_not_on_server",
        },
        409,
      );
    }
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
      // An approval resets the note's freshness clocks (src/governance/sweep.ts)
      // and ends a pending review request it has seen.
      await clearInReview(docId, { approvedRevision: approval.revision, textReadAt });
      await resweepNotes(note.organization_id, [docId]);
      // The approved reading of the passage index (index/chunks.ts). Derived
      // and rebuilt by the indexer and the backfill, so a failure only logs.
      await chunkDoc(docId).catch((err) => console.error(`[chunks] approved reading of ${docId}:`, err));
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

  routes.get("/notes/:id/approval", async (c) => {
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
    if ((await effectivePermission(session.userId, docId)) === "none") {
      return c.json({ error: "You do not have access to this note" }, 403);
    }

    const role = await orgRole(note.organization_id, session.userId);
    const lc = await readLifecycle(docId);
    const ownEdit = lc?.state === "in_review" && lc.origin === "edited_after_verified" && lc.setBy === session.userId;
    const canApprove =
      role === "owner" ||
      role === "admin" ||
      (role !== null && !ownEdit && (await isNamedVerifier(session.userId, docId)));
    const live = await deps.docWriter.peekContent(note.vault_id, docId);
    const liveRevision = live === null ? null : revisionOf(live);
    const withContent = c.req.query("content") === "1";
    const approval = withContent
      ? await currentApproval(docId)
      : await currentApprovalSummary(docId);

    return c.json({
      status: !approval ? "none" : approval.revision === liveRevision ? "approved" : "draft",
      approvedRevision: approval?.revision ?? null,
      approvedAt: approval?.approvedAt ?? null,
      approvedBy: approval?.approvedBy ?? null,
      liveRevision,
      canApprove,
      ...(withContent && approval && "content" in approval ? { content: approval.content } : {}),
    });
  });

  return routes;
}
