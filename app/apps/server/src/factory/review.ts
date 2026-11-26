import { randomUUID } from "node:crypto";
import { pool } from "../db/pool.js";
import { revisionOf, type DocWriter } from "../mcp/doc-writer.js";
import { canCreateIn } from "../permissions/http-gates.js";
import { isReviewer } from "./access.js";
import { runAsIsLive } from "./sources.js";
import { attemptSources, canReadAllSources, FactoryError, requireFactory, type FactoryRow } from "./store.js";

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
 * pending receipt. Both paths go through `finishPublication`, which holds a
 * Postgres transaction-scoped advisory lock keyed on the NOTE id (plus a row
 * lock on the receipt) across the body read, the body write and the receipt
 * transition, so two instances (the approving one and another instance's
 * sweep, or two sweeps) are serialized: the second sees the receipt published,
 * or the body already there, and writes nothing. The doc writer's own per-doc
 * lock is per process and could not do this. The sweep also leaves a receipt
 * alone for `PUBLICATION_SWEEP_GRACE_SECONDS` after it was created, so it does
 * not even contend with an approve that is still finishing.
 *
 * The note is created through the normal create gate (`canCreateIn`) AS THE
 * REVIEWER, who is also its author (`created_by`): the reviewer is the person
 * publishing it. The draft was built from the factory OWNER's reads, so
 * approving also requires the reviewer to be able to read EVERY source behind
 * the draft (403 `sources_restricted`): nobody publishes what they could not
 * have read themselves. Rejecting needs the same, since a rejected draft is
 * what an eval case is saved from.
 */

/** How long a fresh pending receipt is left to the approve that created it. */
export const PUBLICATION_SWEEP_GRACE_SECONDS = 30;

export interface ReviewDeps {
  docWriter: DocWriter;
  onRegistryChanged?: (vaultId: string) => void;
}

const FILE_UNSAFE = /[\\/:*?"<>|\0#^[\]]/g;

/**
 * The published note's name. A request a note trigger made never names its
 * output after its inputs: `inputs.title` there is the SOURCE note's title,
 * and a note name is shown to everyone who can list the output folder.
 */
function fileStem(
  factory: FactoryRow,
  inputs: Record<string, string>,
  createdAt: Date,
  requestId: string,
  eventDerived: boolean,
) {
  const fromInput = eventDerived
    ? undefined
    : inputs.title?.replace(FILE_UNSAFE, " ").replace(/\s+/g, " ").trim().slice(0, 100);
  const base = fromInput || `${factory.name} ${new Date(createdAt).toISOString().slice(0, 10)}`;
  return `${base.replace(FILE_UNSAFE, " ").replace(/\s+/g, " ").trim()} (${requestId.slice(0, 8)})`;
}

/** 409 `run_as_inactive` when a draft's run-as agent is set and no longer live. */
async function assertRunAsLive(
  participantId: string | null,
  vaultId: string,
  client: Parameters<typeof runAsIsLive>[2],
): Promise<void> {
  if (participantId && !(await runAsIsLive(participantId, vaultId, client, { lock: true }))) {
    throw new FactoryError(
      409,
      "run_as_inactive",
      "This draft was built by an agent that is no longer active, so it cannot be published",
    );
  }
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
    throw new FactoryError(403, "not_reviewer", "Only the automation owner or a workspace owner/admin can review");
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
      trigger_doc_id: string | null;
    }>("SELECT id, factory_id, status, inputs, created_at, trigger_doc_id FROM factory_requests WHERE id = $1 FOR UPDATE", [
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
      run_as_participant_id: string | null;
    }>(
      "SELECT id, content, revision, recipe_version, attempt_id, run_as_participant_id FROM factory_drafts WHERE request_id = $1",
      [req.id],
    );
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

    // Either decision needs every source behind the draft (the draft was built
    // from the OWNER's reads). Approving publishes it; rejecting is what makes
    // an eval case, and a restricted reviewer must not be able to manufacture
    // those (eval expectations are a substring oracle over the draft's text).
    // Sources that are not all visible fail closed (`attemptSources`).
    const { ids: sourceIds, rows: srcs } = await attemptSources(draft.attempt_id, client);
    if (sourceIds === null || !(await canReadAllSources(input.reviewerId, sourceIds))) {
      throw new FactoryError(
        403,
        "sources_restricted",
        `You cannot read every source this draft was built from, so you cannot ${input.decision} it`,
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

    // Approve → publish (the every-source check above already ran). A draft
    // built under a run-as agent publishes only while that agent is still
    // live: its row is held FOR SHARE until this commits, and
    // `finishPublication` checks again before the body is written.
    await assertRunAsLive(draft.run_as_participant_id, factory.vault_id, client);
    const { rows: folders } = await client.query<{ id: string; path: string }>(
      "SELECT id, path FROM folders WHERE id = $1 AND vault_id = $2",
      [factory.output_folder_id, factory.vault_id],
    );
    const folder = folders[0];
    if (!folder) {
      throw new FactoryError(409, "output_folder_missing", "This automation's output folder no longer exists");
    }
    if (!(await canCreateIn(input.reviewerId, factory.vault_id, folder.id, client))) {
      throw new FactoryError(403, "no_write_access", "You cannot create notes in this automation's output folder");
    }
    const stem = fileStem(factory, req.inputs, req.created_at, req.id, req.trigger_doc_id !== null);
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
      // The reviewer creates the note (the create gate is theirs); a draft
      // built under a run-as agent names that agent as the participant behind
      // it (migration 041), so the feed and registry show the agent.
      `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by, created_participant)
       VALUES ($1, $2, $3, NULL, $4, $1, $5, $6)`,
      [noteId, factory.vault_id, folder.id, relPath, input.reviewerId, draft.run_as_participant_id],
    );
    const { rows: rev } = await client.query<{ id: string }>(
      `INSERT INTO factory_reviews (request_id, draft_id, decision, draft_revision, reviewer_id, reason)
       VALUES ($1, $2, 'approve', $3, $4, $5) RETURNING id`,
      [req.id, draft.id, draft.revision, input.reviewerId, reason],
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
 *
 * Exactly once ACROSS INSTANCES: everything happens in one transaction that
 * first takes `pg_advisory_xact_lock` on the note id and then locks the receipt
 * row, and keeps both through the body read, the body write and the
 * `pending -> published` transition. A second caller (another instance's sweep,
 * or the approve racing a sweep) waits, then finds the receipt published and
 * returns. Inside the lock the body is still written only into an EMPTY note,
 * which covers a crash after the write and before the transition. That check
 * and the insert run as one `editContent` plan under the doc writer's per-doc
 * lock, so a human edit cannot slip in between them and be overwritten, and it
 * resolves only once the note's text is durably stored (`durable`); when
 * the note already held other text the receipt is published with
 * `body_written = false`.
 */
export async function finishPublication(
  deps: ReviewDeps,
  receiptId: string,
  actorUserId: string | null,
): Promise<"pending" | "published"> {
  const client = await pool.connect();
  let published: string | null = null;
  try {
    await client.query("BEGIN");
    const { rows: head } = await client.query<{ note_id: string }>(
      "SELECT note_id FROM factory_receipts WHERE id = $1",
      [receiptId],
    );
    if (!head[0]) throw new Error(`Unknown receipt ${receiptId}`);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `factory-publication:${head[0].note_id}`,
    ]);
    const { rows } = await client.query<{
      id: string;
      vault_id: string;
      note_id: string;
      status: string;
      content: string;
      revision: string;
      reviewer_id: string | null;
      run_as_participant_id: string | null;
    }>(
      `SELECT rc.id, rc.vault_id, rc.note_id, rc.status, d.content, d.revision, rv.reviewer_id,
              d.run_as_participant_id
         FROM factory_receipts rc
         JOIN factory_reviews rv ON rv.id = rc.review_id
         JOIN factory_drafts d ON d.id = rv.draft_id
        WHERE rc.id = $1
        FOR UPDATE OF rc`,
      [receiptId],
    );
    const r = rows[0];
    if (!r) throw new Error(`Unknown receipt ${receiptId}`);
    if (r.status === "published") {
      await client.query("COMMIT");
      return "published";
    }
    // The agent may have been deactivated since the approve committed: the
    // body is not written and the receipt stays pending (the sweep skips it).
    await assertRunAsLive(r.run_as_participant_id, r.vault_id, client);
    // The body is the agent's work when the draft ran as one: stamped with that
    // participant (`last_edited_participant`, the version's author), while the
    // user stays the reviewer who approved it.
    const actor = { userId: actorUserId ?? r.reviewer_id, participantId: r.run_as_participant_id };
    // The emptiness check and the insert are ONE step under the doc writer's
    // per-doc lock (`editContent` runs the plan on the text it is about to
    // change): a human edit that lands first is seen by the plan and left
    // alone, instead of being overwritten by a read-then-set.
    let before = "";
    const { content: written } = await deps.docWriter.editContent(
      r.vault_id,
      r.note_id,
      (current) => {
        before = current;
        return current.length === 0 && r.content.length > 0 ? [{ index: 0, deleteLength: 0, insert: r.content }] : [];
      },
      actor,
      // Resolve only once the body is in doc_updates, on the live path too
      // (there the persist is otherwise an un-awaited Hocuspocus hook): a
      // failed or interrupted persist leaves the receipt pending for the sweep.
      { durable: true },
    );
    // Did the draft land? Either this call inserted it, or an earlier try did
    // (and crashed before the receipt moved on). Otherwise the note already
    // held someone else's text and the draft was NOT written: the receipt says
    // so (`body_written = false`).
    const bodyWritten = before.length === 0 || revisionOf(before) === r.revision;
    if (written.length === 0 && r.content.length > 0) {
      await client.query("COMMIT");
      return "pending";
    }
    if (revisionOf(written) !== r.revision) {
      // Someone edited the note between the row and this check; what was
      // published is still the draft revision the receipt names.
      console.warn(`[factory] receipt ${r.id}: note ${r.note_id} already differs from the published draft`);
    }
    const { rowCount } = await client.query(
      `UPDATE factory_receipts SET status = 'published', published_at = now(), body_written = $2
        WHERE id = $1 AND status = 'pending'`,
      [r.id, bodyWritten],
    );
    await client.query("COMMIT");
    if (rowCount) published = r.vault_id;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  if (published) deps.onRegistryChanged?.(published);
  return "published";
}

/**
 * Finish every pending receipt older than the grace period (the worker calls
 * this each loop). Returns how many it published.
 */
export async function sweepPendingPublications(
  deps: ReviewDeps,
  opts: { graceSeconds?: number } = {},
): Promise<number> {
  const { rows } = await pool.query<{ id: string }>(
    // A receipt whose draft's run-as agent is no longer live is skipped:
    // `finishPublication` would refuse it (409 `run_as_inactive`) every pass.
    `SELECT rc.id FROM factory_receipts rc
       JOIN factory_reviews rv ON rv.id = rc.review_id
       JOIN factory_drafts d ON d.id = rv.draft_id
       LEFT JOIN participants p ON p.id = d.run_as_participant_id
      WHERE rc.status = 'pending' AND rc.created_at <= now() - make_interval(secs => $1)
        AND (d.run_as_participant_id IS NULL OR p.deactivated_at IS NULL)
      ORDER BY rc.id LIMIT 20`,
    [opts.graceSeconds ?? PUBLICATION_SWEEP_GRACE_SECONDS],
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
