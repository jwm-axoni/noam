import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { pgText } from "../db/text.js";
import { revisionOf } from "../mcp/doc-writer.js";

/**
 * Note approvals (migration 029): a reviewer's decision bound to one exact
 * revision of a note's text.
 *
 * `note_approvals` is append-only and is the ONLY source of "approved": the
 * current approval of a note is its newest row. It is deliberately not derived
 * from `note_versions` (pruned), the CRDT log (compacted), the search index
 * (can be stale) or anything a note says about itself in its frontmatter.
 */

type Queryable = Pick<pg.Pool, "query">;

export interface NoteApproval {
  id: number;
  docId: string;
  vaultId: string;
  /** sha256 of `content` — the same value `read_note` returns as `revision`. */
  revision: string;
  content: string;
  approvedAt: string;
  /** Null once the approving account has been deleted. */
  approvedBy: { id: string; name: string | null } | null;
  /** The note's path when it was approved; null on rows older than migration 046. */
  relPath: string | null;
}

/** The text cannot be stored byte-for-byte (it holds a NUL), so no revision can bind to it. */
export class UnstorableApprovalError extends Error {}

interface ApprovalRow {
  id: string;
  doc_id: string;
  vault_id: string;
  revision: string;
  content: string;
  approved_at: Date;
  approved_by: string | null;
  approver_name: string | null;
  rel_path: string | null;
}

function fromRow(r: ApprovalRow): NoteApproval {
  return {
    id: Number(r.id),
    docId: r.doc_id,
    vaultId: r.vault_id,
    revision: r.revision,
    content: r.content,
    approvedAt: new Date(r.approved_at).toISOString(),
    approvedBy: r.approved_by ? { id: r.approved_by, name: r.approver_name } : null,
    relPath: r.rel_path ?? null,
  };
}

/** The current approval of a note: its newest row, or null when it has none. */
export async function currentApproval(
  docId: string,
  db: Queryable = defaultPool,
): Promise<NoteApproval | null> {
  const { rows } = await db.query<ApprovalRow>(
    `SELECT a.id, a.doc_id, a.vault_id, a.revision, a.content, a.approved_at,
            a.approved_by, u.name AS approver_name, a.rel_path
       FROM note_approvals a
       LEFT JOIN "user" u ON u.id = a.approved_by
      WHERE a.doc_id = $1
      ORDER BY a.id DESC
      LIMIT 1`,
    [docId],
  );
  return rows[0] ? fromRow(rows[0]) : null;
}

/**
 * Only the current approval's revision. For callers that label live text
 * (`read_note`) and must not drag the whole approved markdown out of Postgres
 * to compare one hash.
 */
export async function currentApprovalRevision(
  docId: string,
  db: Queryable = defaultPool,
): Promise<string | null> {
  const { rows } = await db.query<{ revision: string }>(
    `SELECT revision FROM note_approvals WHERE doc_id = $1 ORDER BY id DESC LIMIT 1`,
    [docId],
  );
  return rows[0]?.revision ?? null;
}

/**
 * The current approval's revision and stored name (`rel_path`, NULL for a
 * legacy approval), from the same one-row probe as {@link currentApprovalRevision}.
 */
export async function currentApprovalHead(
  docId: string,
  db: Queryable = defaultPool,
): Promise<{ revision: string; relPath: string | null } | null> {
  const { rows } = await db.query<{ revision: string; rel_path: string | null }>(
    `SELECT revision, rel_path FROM note_approvals WHERE doc_id = $1 ORDER BY id DESC LIMIT 1`,
    [docId],
  );
  return rows[0] ? { revision: rows[0].revision, relPath: rows[0].rel_path } : null;
}

/** The current approval without its text: what a status display needs. */
export type NoteApprovalSummary = Omit<NoteApproval, "content">;

export async function currentApprovalSummary(
  docId: string,
  db: Queryable = defaultPool,
): Promise<NoteApprovalSummary | null> {
  const { rows } = await db.query<Omit<ApprovalRow, "content">>(
    `SELECT a.id, a.doc_id, a.vault_id, a.revision, a.approved_at,
            a.approved_by, u.name AS approver_name, a.rel_path
       FROM note_approvals a
       LEFT JOIN "user" u ON u.id = a.approved_by
      WHERE a.doc_id = $1
      ORDER BY a.id DESC
      LIMIT 1`,
    [docId],
  );
  if (!rows[0]) return null;
  const { content: _content, ...summary } = fromRow({ ...rows[0], content: "" });
  return summary;
}

/**
 * Append an approval of exactly `content`. The revision is computed HERE from
 * the text being stored, so a row can never claim a revision its content does
 * not hash to.
 */
export async function recordApproval(
  input: { docId: string; vaultId: string; content: string; approvedBy: string },
  db: Queryable = defaultPool,
): Promise<{ id: number; revision: string; approvedAt: string }> {
  // Postgres text cannot hold NUL (see `pgText`). Stripping it would store text
  // that no longer hashes to the revision the reviewer saw, so refuse instead.
  if (pgText(input.content) !== input.content) {
    throw new UnstorableApprovalError("This note contains a NUL character and cannot be approved");
  }
  const revision = revisionOf(input.content);
  const { rows } = await db.query<{ id: string; approved_at: Date }>(
    `INSERT INTO note_approvals (doc_id, vault_id, revision, content, approved_by, rel_path)
     VALUES ($1, $2, $3, $4, $5, (SELECT rel_path FROM notes WHERE id = $1))
     RETURNING id, approved_at`,
    [input.docId, input.vaultId, revision, input.content, input.approvedBy],
  );
  return {
    id: Number(rows[0].id),
    revision,
    approvedAt: new Date(rows[0].approved_at).toISOString(),
  };
}
