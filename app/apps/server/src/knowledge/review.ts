import { pool } from "../db/pool.js";
import { resweepNotes } from "../governance/sweep.js";
import { isNamedVerifier, setLifecycle, withLifecycleLock } from "../governance/verification.js";
import { revisionOf, type DocWriter } from "../mcp/doc-writer.js";
import { orgRole } from "../permissions/lookup.js";
import type { Permission } from "../permissions/resolver.js";
import { knowledgeBaseOfDoc } from "./base.js";

/**
 * The knowledge base's two review steps a draft writer and a reviewer take,
 * shared by the web (`POST /api/notes/:docId/kb/review`) and MCP
 * (`submit_for_review`), so the two cannot drift:
 *
 *   submit     Draft -> In review. Needs live edit access. Records the
 *              revision sent, so an approval of older text does not end it
 *              (`clearInReview`).
 *   send_back  In review -> Draft. The requester, a named verifier, or an
 *              owner/admin.
 *
 * "Verify and publish" is the existing approval (`POST /api/notes/:id/approvals`)
 * and has no MCP twin on purpose: agents never verify (product decision, 2026-11-26).
 *
 * Unlike the governance lifecycle route this needs no governance policy:
 * every knowledge base has review built in. It refuses a page outside a
 * knowledge base (409 `not_in_knowledge_base`); elsewhere the governance
 * route still decides.
 */

export const MAX_REVIEW_MESSAGE = 1000;

export type ReviewAction = "submit" | "send_back";

export type ReviewResult =
  | { ok: true; state: "in_review" | "draft"; revision?: string }
  | { ok: false; status: 403 | 404 | 409 | 400; code: string; error: string };

export async function reviewAction(input: {
  userId: string;
  docId: string;
  action: ReviewAction;
  message: string | null;
  /** The caller's LIVE permission on the page (capped), from the caller's own gate. */
  permission: Permission;
  docWriter: DocWriter;
}): Promise<ReviewResult> {
  const { userId, docId, action, message, permission, docWriter } = input;
  if (message !== null && message.length > MAX_REVIEW_MESSAGE) {
    return { ok: false, status: 400, code: "invalid_message", error: `message must be at most ${MAX_REVIEW_MESSAGE} characters` };
  }
  const { rows } = await pool.query<{ vault_id: string; organization_id: string }>(
    `SELECT n.vault_id, v.organization_id FROM notes n JOIN vaults v ON v.id = n.vault_id
      WHERE n.id = $1 AND n.deleted_at IS NULL`,
    [docId],
  );
  const note = rows[0];
  if (!note || permission === "none") return { ok: false, status: 404, code: "unknown_note", error: "Unknown note" };
  if (!(await knowledgeBaseOfDoc(docId))) {
    return { ok: false, status: 409, code: "not_in_knowledge_base", error: "This page is not in a knowledge base" };
  }

  if (action === "submit") {
    if (permission !== "edit") {
      return { ok: false, status: 403, code: "no_write_access", error: "Submitting for review needs edit access to the page" };
    }
    const live = await docWriter.peekContent(note.vault_id, docId);
    if (live === null) {
      return { ok: false, status: 409, code: "content_not_on_server", error: "This page's content has not reached the server yet" };
    }
    const revision = revisionOf(live);
    const refusal = await withLifecycleLock(docId, async (current, db) => {
      if (current?.state === "obsolete") {
        return { ok: false as const, status: 409 as const, code: "note_obsolete", error: "Restore the page before submitting it for review" };
      }
      await setLifecycle(docId, note.organization_id, "in_review", { revision, message, userId }, db);
      return undefined;
    });
    if (refusal === null) return { ok: false, status: 404, code: "unknown_note", error: "Unknown note" };
    if (refusal) return refusal;
    await resweepNotes(note.organization_id, [docId]);
    return { ok: true, state: "in_review", revision };
  }

  const role = await orgRole(note.organization_id, userId);
  const reviewer = role === "owner" || role === "admin" || (role !== null && (await isNamedVerifier(userId, docId)));
  const refusal = await withLifecycleLock(docId, async (current, db) => {
    if (current?.state !== "in_review") {
      return { ok: false as const, status: 409 as const, code: "not_in_review", error: "This page is not in review" };
    }
    if (!(reviewer || current.setBy === userId)) {
      return { ok: false as const, status: 403 as const, code: "not_allowed", error: "Only the person who submitted it or a reviewer can send it back" };
    }
    await setLifecycle(docId, note.organization_id, null, { userId }, db);
    return undefined;
  });
  if (refusal === null) return { ok: false, status: 404, code: "unknown_note", error: "Unknown note" };
  if (refusal) return refusal;
  await resweepNotes(note.organization_id, [docId]);
  return { ok: true, state: "draft" };
}
