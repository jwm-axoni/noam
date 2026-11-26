import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import type { AiStaleMode } from "./policy.js";
import { freshnessOf } from "./sweep.js";

/**
 * How AI reads (MCP `read_note`, `search_notes`, `query_knowledge`) treat
 * stale notes, per the org's `ai_stale_mode`. Only the `stale` state counts as
 * stale here (an overdue review counts only when the policy says
 * `review_due_counts`, which makes the sweep mark it `stale`).
 *
 *   normal              add `freshness: { state, reasons }` to each note
 *   approved_text_flag  same, and a stale note with an approval is served as
 *                       its APPROVED text (`servedText: "approved"`)
 *   hidden              stale notes leave search/query results, and
 *                       read_note refuses with `stale_hidden`
 *
 * An org with no governance policy is untouched: no field, no filtering.
 *
 * Obsolete notes (migration 043, `note_lifecycle`) leave search/query results
 * in EVERY mode of a governed org, and `freshness.lifecycle` says so on a
 * direct read_note (which still answers: the note exists and is readable).
 *
 * A knowledge base set to hide overdue pages (migration 047, `overdue_mode
 * 'hide'`, Advanced "When a page is overdue for a re-check") does to its own
 * overdue and stale pages what `hidden` does to stale ones, whatever the
 * workspace's mode: out of search/query, and read_note refuses `stale_hidden`.
 * `isHidden` is the one test for that refusal.
 */

type Queryable = Pick<pg.Pool, "query">;

export type Freshness = { state: string; reasons: string[]; lifecycle?: string } | null;

export interface AiGovernance {
  mode: AiStaleMode;
  /** Freshness per doc id; null for a note the sweep has not evaluated yet. */
  freshness(docId: string): Freshness;
  isStale(docId: string): boolean;
  /** Kept from AI reads: stale under `hidden`, or overdue in a knowledge base that hides those. */
  isHidden(docId: string): boolean;
}

export async function aiStaleMode(orgId: string, db: Queryable = defaultPool): Promise<AiStaleMode | null> {
  const { rows } = await db.query<{ ai_stale_mode: AiStaleMode }>(
    "SELECT ai_stale_mode FROM governance_policies WHERE org_id = $1",
    [orgId],
  );
  return rows[0]?.ai_stale_mode ?? null;
}

/** Null when the org is not governed. */
export async function aiGovernance(
  orgId: string,
  docIds: string[],
  db: Queryable = defaultPool,
): Promise<AiGovernance | null> {
  const mode = await aiStaleMode(orgId, db);
  if (!mode) return null;
  const map = await freshnessOf(docIds, db);
  const kbHidden = await kbHiddenOverdue(orgId, { docIds }, db);
  const isStale = (id: string) => map.get(id)?.state === "stale";
  return {
    mode,
    freshness: (id) => map.get(id) ?? null,
    isStale,
    isHidden: (id) => (mode === "hidden" && isStale(id)) || kbHidden.has(id),
  };
}

/**
 * Overdue (or stale) notes whose closest knowledge base hides overdue pages,
 * among `docIds` or in one vault.
 */
export async function kbHiddenOverdue(
  orgId: string,
  scope: { docIds: string[] } | { vaultId: string },
  db: Queryable = defaultPool,
): Promise<Set<string>> {
  if ("docIds" in scope && scope.docIds.length === 0) return new Set();
  const { rows } = await db.query<{ doc_id: string }>(
    `WITH RECURSIVE chain AS (
       SELECT n.id AS doc_id, n.folder_id AS fid, 0 AS depth
         FROM notes n
         -- By its reasons too: a page sent for review shows in_review but is
         -- still overdue until someone verifies it, and must stay hidden.
         JOIN note_freshness f ON f.doc_id = n.id AND f.org_id = $1
          AND (f.state IN ('overdue', 'stale')
               OR f.reasons && ARRAY['review_overdue', 'no_edit', 'approval_drift']::text[])
        WHERE ($2::text[] IS NULL OR n.id = ANY($2::text[]))
          AND ($3::text IS NULL OR n.vault_id = $3)
          AND n.folder_id IS NOT NULL
       UNION ALL
       SELECT c.doc_id, p.parent_id, c.depth + 1
         FROM chain c JOIN folders p ON p.id = c.fid
        WHERE p.parent_id IS NOT NULL AND c.depth < 256
     ),
     closest AS (
       SELECT DISTINCT ON (c.doc_id) c.doc_id, kb.folder_id
         FROM chain c JOIN knowledge_bases kb ON kb.folder_id = c.fid AND kb.org_id = $1
        ORDER BY c.doc_id, c.depth
     )
     SELECT cl.doc_id FROM closest cl
       JOIN knowledge_base_settings s ON s.folder_id = cl.folder_id
      WHERE s.overdue_mode = 'hide'`,
    [orgId, "docIds" in scope ? scope.docIds : null, "vaultId" in scope ? scope.vaultId : null],
  );
  return new Set(rows.map((r) => r.doc_id));
}

/**
 * Notes of a vault to subtract from a search/query readable set: stale ones
 * under `hidden`, overdue ones in a knowledge base that hides them, and
 * obsolete ones whenever the org is governed.
 */
export async function hiddenStaleDocs(
  orgId: string,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<Set<string>> {
  const mode = await aiStaleMode(orgId, db);
  if (!mode) return new Set();
  const { rows } = await db.query<{ doc_id: string }>(
    `SELECT f.doc_id FROM note_freshness f
      WHERE f.org_id = $1 AND f.vault_id = $2 AND ($3 AND f.state = 'stale')
     UNION
     SELECT l.doc_id FROM note_lifecycle l JOIN notes n ON n.id = l.doc_id
      WHERE l.org_id = $1 AND n.vault_id = $2 AND l.state = 'obsolete'`,
    [orgId, vaultId, mode === "hidden"],
  );
  const out = new Set(rows.map((r) => r.doc_id));
  for (const id of await kbHiddenOverdue(orgId, { vaultId }, db)) out.add(id);
  return out;
}
