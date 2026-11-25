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
 */

type Queryable = Pick<pg.Pool, "query">;

export type Freshness = { state: string; reasons: string[] } | null;

export interface AiGovernance {
  mode: AiStaleMode;
  /** Freshness per doc id; null for a note the sweep has not evaluated yet. */
  freshness(docId: string): Freshness;
  isStale(docId: string): boolean;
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
  return {
    mode,
    freshness: (id) => map.get(id) ?? null,
    isStale: (id) => map.get(id)?.state === "stale",
  };
}

/** Stale notes of a vault, to subtract from a readable set under `hidden`. */
export async function hiddenStaleDocs(
  orgId: string,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<Set<string>> {
  if ((await aiStaleMode(orgId, db)) !== "hidden") return new Set();
  const { rows } = await db.query<{ doc_id: string }>(
    "SELECT doc_id FROM note_freshness WHERE org_id = $1 AND vault_id = $2 AND state = 'stale'",
    [orgId, vaultId],
  );
  return new Set(rows.map((r) => r.doc_id));
}
