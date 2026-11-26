import type pg from "pg";
import { pool } from "../db/pool.js";
import { pgText } from "../db/text.js";
import { sha256Hex } from "../versions/capture.js";

/**
 * Per-person read tracking (migration 045), behind the web Ask's "What changed
 * since I last read it".
 *
 * A VIEW is recorded on every open of a note and again on leaving it. A visit
 * is the run of views with less than {@link VISIT_GAP_MS} between them: the
 * first open of a new visit freezes the previous visit's last view as the
 * BASELINE, so for the whole visit "since I last read it" means since the
 * previous visit. The text a view saw is kept once per (note, sha256) in
 * `note_read_texts` and dropped as soon as no read points at it.
 *
 * This module checks no permissions: the route gates the view on
 * `effectivePermission`, and the Ask reads a baseline only after `readNote`
 * has passed for that same reader and note.
 */

export const VISIT_GAP_MS = 30 * 60_000;
/** Longer texts are not kept: their read is recorded as unknown (NULL sha256). */
export const MAX_READ_TEXT_CHARS = 256_000;

export type ReadPhase = "open" | "leave";

export interface ReadState {
  /** When the baseline was seen (the previous visit's last view), or null on a first visit. */
  lastReadAt: Date | null;
  /** Saved versions since then that changed the text, plus one for unsaved edits; null when unknown. */
  edits: number | null;
}

type Queryable = Pick<pg.PoolClient, "query">;

function textSha(content: string | null): { sha: string | null; text: string | null } {
  if (content === null) return { sha: null, text: null };
  const text = pgText(content);
  if (text.length > MAX_READ_TEXT_CHARS) return { sha: null, text: null };
  return { sha: sha256Hex(text), text };
}

/**
 * Edit sittings since a baseline: the saved versions after `since` whose text
 * differs from the baseline, plus one when the live text differs from the
 * newest of them (edits not saved as a version yet). 0 when the live text is
 * the baseline again; null when the live text is unknown.
 */
export async function countEditsSince(
  docId: string,
  since: Date,
  baselineSha: string,
  liveSha: string | null,
  db: Queryable = pool,
): Promise<number | null> {
  if (liveSha === null) return null;
  if (liveSha === baselineSha) return 0;
  const { rows } = await db.query<{ sha256: string }>(
    "SELECT sha256 FROM note_versions WHERE doc_id = $1 AND created_at > $2 ORDER BY id",
    [docId, since],
  );
  let n = rows.filter((r) => r.sha256 !== baselineSha).length;
  const newest = rows.length ? rows[rows.length - 1].sha256 : baselineSha;
  if (liveSha !== newest) n++;
  return Math.max(n, 1);
}

/** Record a view of `content` (the note's text on the server now, null when it never got there). */
export async function recordRead(input: {
  userId: string;
  docId: string;
  vaultId: string;
  content: string | null;
  phase: ReadPhase;
}): Promise<ReadState> {
  const { sha, text } = textSha(input.content);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // One writer per note at a time: the clean-up below must not drop a text
    // that a concurrent read of the same note is about to point at.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('note_reads:' || $1))", [input.docId]);
    if (sha && text !== null) {
      await client.query(
        "INSERT INTO note_read_texts (doc_id, sha256, content) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [input.docId, sha, text],
      );
    }
    const { rows: prior } = await client.query<{
      seen_sha256: string | null;
      baseline_sha256: string | null;
      new_visit: boolean;
    }>(
      `SELECT seen_sha256, baseline_sha256, seen_at < now() - make_interval(secs => $3) AS new_visit
         FROM note_reads WHERE user_id = $1 AND doc_id = $2 FOR UPDATE`,
      [input.userId, input.docId, VISIT_GAP_MS / 1000],
    );
    const shift = input.phase === "open" && prior[0]?.new_visit === true;
    const { rows } = await client.query<{ baseline_at: Date | null; baseline_sha256: string | null }>(
      `INSERT INTO note_reads (user_id, doc_id, vault_id, seen_at, seen_sha256)
       VALUES ($1, $2, $3, now(), $4)
       ON CONFLICT (user_id, doc_id) DO UPDATE SET
         baseline_at     = CASE WHEN $5 THEN note_reads.seen_at ELSE note_reads.baseline_at END,
         baseline_sha256 = CASE WHEN $5 THEN note_reads.seen_sha256 ELSE note_reads.baseline_sha256 END,
         seen_at = now(),
         seen_sha256 = EXCLUDED.seen_sha256,
         vault_id = EXCLUDED.vault_id
       RETURNING baseline_at, baseline_sha256`,
      [input.userId, input.docId, input.vaultId, sha, shift],
    );
    const dropped = [prior[0]?.seen_sha256, prior[0]?.baseline_sha256].filter((s): s is string => !!s);
    if (dropped.length) {
      await client.query(
        `DELETE FROM note_read_texts t
          WHERE t.doc_id = $1 AND t.sha256 = ANY($2::text[])
            AND NOT EXISTS (SELECT 1 FROM note_reads r
                             WHERE r.doc_id = t.doc_id AND (r.seen_sha256 = t.sha256 OR r.baseline_sha256 = t.sha256))`,
        [input.docId, dropped],
      );
    }
    const row = rows[0];
    const edits =
      row.baseline_at && row.baseline_sha256
        ? await countEditsSince(input.docId, row.baseline_at, row.baseline_sha256, sha, client)
        : null;
    await client.query("COMMIT");
    return { lastReadAt: row.baseline_at, edits };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** What the Ask compares the open note against. */
export type ChangeBaseline =
  /** The text this reader saw at the end of their previous visit. */
  | { kind: "last_read"; at: Date; before: string; edits: number | null }
  /** No usable read of theirs: the newest saved version that differs from the text now. */
  | { kind: "previous_version"; at: Date; before: string; edits: null }
  | { kind: "none" };

/**
 * The baseline for "what changed" on `docId` for `userId`, given the live
 * text. The CALLER must already have read the note through the gated read
 * layer as this user: the baseline is their own earlier read of it, or a
 * saved version of it (which anyone who can read the note can read too).
 */
export async function changeBaseline(userId: string, docId: string, live: string): Promise<ChangeBaseline> {
  const liveSha = sha256Hex(pgText(live));
  const { rows } = await pool.query<{ baseline_at: Date | null; baseline_sha256: string | null; content: string | null }>(
    `SELECT r.baseline_at, r.baseline_sha256, t.content
       FROM note_reads r
       LEFT JOIN note_read_texts t ON t.doc_id = r.doc_id AND t.sha256 = r.baseline_sha256
      WHERE r.user_id = $1 AND r.doc_id = $2`,
    [userId, docId],
  );
  const r = rows[0];
  if (r?.baseline_at && r.baseline_sha256 && r.content !== null) {
    return {
      kind: "last_read",
      at: r.baseline_at,
      before: r.content,
      edits: await countEditsSince(docId, r.baseline_at, r.baseline_sha256, liveSha),
    };
  }
  const { rows: versions } = await pool.query<{ content: string; created_at: Date }>(
    "SELECT content, created_at FROM note_versions WHERE doc_id = $1 AND sha256 <> $2 ORDER BY id DESC LIMIT 1",
    [docId, liveSha],
  );
  const v = versions[0];
  if (v) return { kind: "previous_version", at: v.created_at, before: v.content, edits: null };
  return { kind: "none" };
}
