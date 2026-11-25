import { randomUUID } from "node:crypto";
import { pool } from "../db/pool.js";
import { revisionOf, type DocWriter } from "../mcp/doc-writer.js";
import { canCreateIn } from "../permissions/http-gates.js";
import { isReviewer } from "./access.js";
import { FactoryError, requireFactory, type FactoryRow } from "./store.js";

/**
 * Review and publication.
 *
 * A review is ONE decision per request (unique on request_id), bound to the
 * draft revision the reviewer saw: `expectedRevision` must equal the draft's
 * revision, else 409 `revision_conflict` and nothing is written — the same
 * contract as note approvals.
 *
 * Approving publishes EXACTLY ONCE. In one transaction, under a row lock on the
 * request, it writes the review, the `notes` row and a `pending` receipt and
 * marks the request approved. A second approve (a double click, a retry, a
 * second device) finds the review and is refused 409 `already_reviewed`; even
 * two that race past the status check collide on the unique review and receipt.
 * The note body is then written through the doc writer (persisted + broadcast
 * with no client connected), and the receipt flips to `published`. If the
 * process dies between the two, the worker's publication sweep finishes the
 * pending receipt — idempotently: it writes the draft only into a still-empty
 * note, so it can never append a second copy.
 *
 * The note is created through the normal create gate (`canCreateIn`) AS THE
 * REVIEWER, who is also its author (`created_by`): the reviewer is the person
 * publishing it.
 */

export interface ReviewDeps {
  docWriter: DocWriter;
  onRegistryChanged?: (vaultId: string) => void;
}

const FILE_UNSAFE = /[\\/:*?"<>|\0#^[\]]/g;

function fileStem(factory: FactoryRow, inputs: Record<string, string>, createdAt: Date, requestId: string) {
  const fromInput = inputs.title?.replace(FILE_UNSAFE, " ").replace(/\s+/g, " ").trim().slice(0, 100);
  const base = fromInput || `${factory.name} ${new Date(createdAt).toISOString().slice(0, 10)}`;
  return `${base.replace(FILE_UNSAFE, " ").replace(/\s+/g, " ").trim()} (${requestId.slice(0, 8)})`;
}

export async function reviewRequest(
  deps: ReviewDeps,
  input: {
    factoryId: string;
    requestId: string;
    reviewerId: string;
    decision: "approve" | "reject";
    expectedRevision: unknown;
    reason?: unknown;
  },
) {
  const factory = await requireFactory(input.factoryId);
  if (!(await isReviewer(input.reviewerId, factory))) {
    throw new FactoryError(403, "not_reviewer", "Only the factory owner or a vault owner/admin can review");
  }
  if (input.decision !== "approve" && input.decision !== "reject") {
    throw new FactoryError(400, "invalid_decision", "decision must be approve or reject");
  }
  if (typeof input.expectedRevision !== "string" || input.expectedRevision.length === 0) {
    throw new FactoryError(400, "expected_revision_required", "expectedRevision is required");
  }
  const reason =
    typeof input.reason === "string" && input.reason.trim() ? input.reason.trim().slice(0, 4_000) : null;

  const client = await pool.connect();
  let receipt: { id: string; noteId: string; content: string; revision: string; vaultId: string } | null =
    null;
  let result: Record<string, unknown>;
  try {
    await client.query("BEGIN");
    const { rows: reqRows } = await client.query<{
      id: string;
      factory_id: string;
      status: string;
      inputs: Record<string, string>;
      created_at: Date;
    }>("SELECT id, factory_id, status, inputs, created_at FROM factory_requests WHERE id = $1 FOR UPDATE", [
      input.requestId,
    ]);
    const req = reqRows[0];
    if (!req || req.factory_id !== factory.id) throw new FactoryError(404, "not_found", "Unknown request");
    const { rows: prior } = await client.query<{ decision: string }>(
      "SELECT decision FROM factory_reviews WHERE request_id = $1",
      [req.id],
    );
    if (prior[0]) {
      throw new FactoryError(409, "already_reviewed", `This request was already reviewed (${prior[0].decision})`, {
        decision: prior[0].decision,
      });
    }
    if (req.status !== "draft_ready") {
      throw new FactoryError(409, "not_ready", `This request has no draft to review (status ${req.status})`);
    }
    const { rows: drafts } = await client.query<{
      id: string;
      content: string;
      revision: string;
      recipe_version: number;
      attempt_id: string;
    }>("SELECT id, content, revision, recipe_version, attempt_id FROM factory_drafts WHERE request_id = $1", [req.id]);
    const draft = drafts[0];
    if (!draft) throw new FactoryError(409, "not_ready", "This request has no draft to review");
    if (draft.revision !== input.expectedRevision) {
      throw new FactoryError(
        409,
        "revision_conflict",
        "The draft is not the revision you reviewed. Read it again and review that revision.",
        { currentRevision: draft.revision },
      );
    }

    if (input.decision === "reject") {
      const { rows: rev } = await client.query<{ id: string }>(
        `INSERT INTO factory_reviews (request_id, draft_id, decision, draft_revision, reviewer_id, reason)
         VALUES ($1, $2, 'reject', $3, $4, $5) RETURNING id`,
        [req.id, draft.id, draft.revision, input.reviewerId, reason],
      );
      await client.query(
        "UPDATE factory_requests SET status = 'rejected', completed_at = now(), updated_at = now() WHERE id = $1",
        [req.id],
      );
      await client.query("COMMIT");
      return { requestId: req.id, decision: "reject", reviewId: Number(rev[0].id), receipt: null };
    }

    // Approve → publish.
    const { rows: folders } = await client.query<{ id: string; path: string }>(
      "SELECT id, path FROM folders WHERE id = $1 AND vault_id = $2",
      [factory.output_folder_id, factory.vault_id],
    );
    const folder = folders[0];
    if (!folder) {
      throw new FactoryError(409, "output_folder_missing", "This factory's output folder no longer exists");
    }
    if (!(await canCreateIn(input.reviewerId, factory.vault_id, folder.id, client))) {
      throw new FactoryError(403, "no_write_access", "You cannot create notes in this factory's output folder");
    }
    const stem = fileStem(factory, req.inputs, req.created_at, req.id);
    let relPath = `${folder.path}/${stem}.md`;
    for (let n = 2; ; n++) {
      const { rows: taken } = await client.query(
        "SELECT 1 FROM notes WHERE vault_id = $1 AND lower(rel_path) = lower($2) AND deleted_at IS NULL",
        [factory.vault_id, relPath],
      );
      if (!taken[0]) break;
      if (n > 50) throw new FactoryError(409, "path_taken", "Could not find a free note name");
      relPath = `${folder.path}/${stem} ${n}.md`;
    }
    const noteId = randomUUID();
    await client.query(
      `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by)
       VALUES ($1, $2, $3, NULL, $4, $1, $5)`,
      [noteId, factory.vault_id, folder.id, relPath, input.reviewerId],
    );
    const { rows: rev } = await client.query<{ id: string }>(
      `INSERT INTO factory_reviews (request_id, draft_id, decision, draft_revision, reviewer_id, reason)
       VALUES ($1, $2, 'approve', $3, $4, $5) RETURNING id`,
      [req.id, draft.id, draft.revision, input.reviewerId, reason],
    );
    const { rows: srcs } = await client.query<{
      doc_id: string;
      revision: string;
      approval_status: string;
    }>(
      "SELECT doc_id, revision, approval_status FROM factory_sources WHERE attempt_id = $1 ORDER BY ordinal",
      [draft.attempt_id],
    );
    const { rows: rec } = await client.query<{ id: string }>(
      `INSERT INTO factory_receipts
         (request_id, review_id, vault_id, note_id, rel_path, revision, recipe_version, sources)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [
        req.id,
        rev[0].id,
        factory.vault_id,
        noteId,
        relPath,
        draft.revision,
        draft.recipe_version,
        JSON.stringify(
          srcs.map((s) => ({ docId: s.doc_id, revision: s.revision, approvalStatus: s.approval_status })),
        ),
      ],
    );
    await client.query(
      "UPDATE factory_requests SET status = 'approved', completed_at = now(), updated_at = now() WHERE id = $1",
      [req.id],
    );
    await client.query("COMMIT");
    receipt = { id: rec[0].id, noteId, content: draft.content, revision: draft.revision, vaultId: factory.vault_id };
    result = { requestId: req.id, decision: "approve", reviewId: Number(rev[0].id), noteId, relPath };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if ((err as { code?: string }).code === "23505") {
      throw new FactoryError(409, "already_reviewed", "This request was already reviewed");
    }
    throw err;
  } finally {
    client.release();
  }

  let status: "pending" | "published" = "pending";
  try {
    status = await finishPublication(deps, receipt.id, input.reviewerId);
  } catch (err) {
    // The review and the note row are committed; the sweep finishes the body.
    console.error(`[factory] publication of receipt ${receipt.id} deferred to the sweep:`, err);
  }
  return { ...result, receipt: { id: Number(receipt.id), status, revision: receipt.revision } };
}

/**
 * Write a pending receipt's draft into its note and mark it published.
 * Idempotent: the body is written only while the note is still empty, so a
 * crash-and-sweep (or two sweeps racing) can never leave two copies.
 */
export async function finishPublication(
  deps: ReviewDeps,
  receiptId: string,
  actorUserId: string | null,
): Promise<"pending" | "published"> {
  const { rows } = await pool.query<{
    id: string;
    vault_id: string;
    note_id: string;
    status: string;
    content: string;
    revision: string;
    reviewer_id: string | null;
  }>(
    `SELECT rc.id, rc.vault_id, rc.note_id, rc.status, d.content, d.revision, rv.reviewer_id
       FROM factory_receipts rc
       JOIN factory_reviews rv ON rv.id = rc.review_id
       JOIN factory_drafts d ON d.id = rv.draft_id
      WHERE rc.id = $1`,
    [receiptId],
  );
  const r = rows[0];
  if (!r) throw new Error(`Unknown receipt ${receiptId}`);
  if (r.status === "published") return "published";
  const actor = { userId: actorUserId ?? r.reviewer_id };
  const current = await deps.docWriter.readContent(r.vault_id, r.note_id);
  if (current.length === 0 && r.content.length > 0) {
    await deps.docWriter.setContent(r.vault_id, r.note_id, r.content, actor);
  }
  const written = await deps.docWriter.readContent(r.vault_id, r.note_id);
  if (written.length === 0 && r.content.length > 0) return "pending";
  if (revisionOf(written) !== r.revision) {
    // Someone edited the note between the row and this check; what was
    // published is still the draft revision the receipt names.
    console.warn(`[factory] receipt ${r.id}: note ${r.note_id} already differs from the published draft`);
  }
  const { rowCount } = await pool.query(
    "UPDATE factory_receipts SET status = 'published', published_at = now() WHERE id = $1 AND status = 'pending'",
    [r.id],
  );
  if (rowCount) deps.onRegistryChanged?.(r.vault_id);
  return "published";
}

/** Finish every pending receipt (the worker calls this each loop). Returns how many it published. */
export async function sweepPendingPublications(deps: ReviewDeps): Promise<number> {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM factory_receipts WHERE status = 'pending' ORDER BY id LIMIT 20",
  );
  let n = 0;
  for (const r of rows) {
    try {
      if ((await finishPublication(deps, r.id, null)) === "published") n++;
    } catch (err) {
      console.error(`[factory] publication sweep failed for receipt ${r.id}:`, err);
    }
  }
  return n;
}
