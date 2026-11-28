import { pool } from "../db/pool.js";
import { listTypeDefs, typeReaderFor, type Queryable } from "../pagetypes/store.js";
import { excerptOf } from "../portal/excerpt.js";
import { isDatabaseHead } from "../knowledge/database-page.js";
import { FRONTMATTER_CHARS, scanHeads } from "../registry/note-kinds.js";
import { suggestType, type TypeSuggestion } from "./suggest.js";

/**
 * The Inbox's "To sort" list: pages with no type that are NEW from this person
 * or from an agent acting for them (the owner's call, 2026-11-27).
 *
 *   - made by them: `notes.created_by` is the person. An agent token's pages
 *     carry its minter there and the agent in `created_participant`, so "you
 *     and your agents" is one column;
 *   - in the last {@link TO_SORT_DAYS} days;
 *   - no type as every list reads it (`pagetypes/match.ts`): it says none and
 *     no set-up type files it;
 *   - not an import (a connected source's page) and not an Automation's output:
 *     those arrive in bulk and were never the person's own capture;
 *   - not a hidden kind, not a database page (it lists pages of a type and is
 *     never one itself), not deleted, not one they chose to leave without a type.
 *
 * A page whose text has not reached the index yet is listed as having no type
 * (with no excerpt): a new page shows at once. One made WITH a type says so in
 * text that lands a moment later, so for that moment it is listed too; the web
 * keeps such a page out of what it draws and reads the list again shortly after.
 *
 * It only ever narrows `ids`, which the caller has already cut to what the
 * asker reads (and to a space, when one is open). Nothing here grants anything.
 */

export const TO_SORT_DAYS = 30;
export const TO_SORT_LIMIT = 100;
/**
 * Candidates are read a batch at a time, newest first. The first
 * {@link TO_SORT_COUNTED} are always looked at, so `total` is exact up to there;
 * past them the scan goes on only while the list is not full yet, so a run of
 * newer pages that already have a type never hides an older one that has none.
 */
const TO_SORT_BATCH = 250;
const TO_SORT_COUNTED = 500;
/** Where the scan gives up for good (an agent that made thousands of typed pages this month). */
const TO_SORT_SCAN_MAX = 5000;
export const TO_SORT_EXCERPT_CHARS = 280;
export const TO_SORT_TYPES_MAX = 50;

export interface ToSortItem {
  docId: string;
  vaultId: string;
  relPath: string;
  /** The start of the page, or null when its text never reached the server (or was not asked for). */
  excerpt: string | null;
  createdAt: string;
  /** Who made it: the person, or an agent of theirs. */
  by: { kind: "you" } | { kind: "agent"; name: string; color: string };
  suggestion: TypeSuggestion | null;
}

export interface ToSortList {
  items: ToSortItem[];
  total: number;
  truncated: boolean;
  /** Every type a page can be filed under: the set-up ones, then the values pages already say. */
  types: string[];
}

const stem = (relPath: string) => relPath.replace(/^.*\//, "").replace(/\.(md|html)$/i, "");

export async function toSortList(
  opts: {
    vaultId: string;
    userId: string;
    /** The pages the asker reads, already narrowed to the open space. */
    ids: readonly string[];
    /** False leaves every excerpt null (a listing for an agent hands out no page text). */
    withExcerpts?: boolean;
  },
  db: Queryable = pool,
): Promise<ToSortList> {
  const defs = await listTypeDefs(opts.vaultId, db);
  const reader = typeReaderFor(defs);
  // The types pages already say, most used first, after the set-up ones.
  const used = new Map<string, number>();
  if (opts.ids.length > 0) {
    await scanHeads(opts.ids, reader.needles, (_id, head) => {
      for (const t of reader.typesOf(head) ?? []) used.set(t, (used.get(t) ?? 0) + 1);
    }, opts.vaultId, db);
  }
  const seen = new Set<string>();
  const types: string[] = [];
  for (const t of [...defs.map((d) => d.name), ...[...used].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([t]) => t)]) {
    const key = t.trim().toLowerCase();
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    types.push(t);
  }
  const known = types.slice(0, TO_SORT_TYPES_MAX);
  if (opts.ids.length === 0) return { items: [], total: 0, truncated: false, types: known };

  interface Row {
    id: string;
    rel_path: string;
    created_at: Date;
    agent_name: string | null;
    agent_color: string | null;
    head: string | null;
  }
  const kept: Row[] = [];
  // Each batch is its own read, so a page made between two of them shifts the rest down by one:
  // a row is looked at once however often it comes back.
  const looked = new Set<string>();
  let scanned = 0;
  let more = true;
  while (more && scanned < TO_SORT_SCAN_MAX && (scanned < TO_SORT_COUNTED || kept.length <= TO_SORT_LIMIT)) {
    // The head is the whole frontmatter window every type reader uses: a shorter
    // one cuts a long frontmatter's closing fence off, and a filed page would
    // read as having no type.
    const { rows } = await db.query<Row>(
      `SELECT n.id, n.rel_path, n.created_at, p.display_name AS agent_name, p.color AS agent_color,
              left(ni.content, ${FRONTMATTER_CHARS}) AS head
         FROM notes n
         LEFT JOIN participants p ON p.id = n.created_participant AND p.kind = 'agent'
         LEFT JOIN note_index ni ON ni.doc_id = n.id AND ni.vault_id = n.vault_id
        WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
          AND n.created_by = $3
          AND n.created_at >= now() - make_interval(days => $4)
          AND NOT EXISTS (SELECT 1 FROM source_items si WHERE si.doc_id = n.id)
          AND NOT EXISTS (SELECT 1 FROM factory_receipts fr WHERE fr.note_id = n.id)
          AND NOT EXISTS (SELECT 1 FROM inbox_dismissals d WHERE d.user_id = $3 AND d.doc_id = n.id)
        ORDER BY n.created_at DESC, n.id
        LIMIT $5 OFFSET $6`,
      [opts.vaultId, [...opts.ids], opts.userId, TO_SORT_DAYS, TO_SORT_BATCH + 1, scanned],
    );
    more = rows.length > TO_SORT_BATCH;
    const batch = rows.slice(0, TO_SORT_BATCH);
    scanned += batch.length;
    for (const r of batch) {
      if (looked.has(r.id)) continue;
      looked.add(r.id);
      const types = reader.typesOf(r.head ?? "");
      // null is a hidden kind (an index page, a folder's companion); a type means it is filed.
      if (types !== null && types.length === 0 && !isDatabaseHead(r.head ?? "")) kept.push(r);
    }
  }
  const items = kept.slice(0, TO_SORT_LIMIT).map((r): ToSortItem => ({
    docId: r.id,
    vaultId: opts.vaultId,
    relPath: r.rel_path,
    excerpt: opts.withExcerpts === false || r.head === null ? null : excerptOf(r.head, TO_SORT_EXCERPT_CHARS),
    createdAt: new Date(r.created_at).toISOString(),
    by: r.agent_name !== null ? { kind: "agent", name: r.agent_name, color: r.agent_color ?? "#888888" } : { kind: "you" },
    suggestion: suggestType({ head: r.head ?? "", stem: stem(r.rel_path), defs, known }),
  }));
  return { items, total: kept.length, truncated: kept.length > TO_SORT_LIMIT || more, types: known };
}

/** Take one page out of a person's To sort list ("leave it without a type"), or put it back. */
export async function setDismissed(userId: string, docId: string, dismissed: boolean, db: Queryable = pool): Promise<void> {
  if (dismissed) {
    await db.query(
      "INSERT INTO inbox_dismissals (user_id, doc_id) VALUES ($1, $2) ON CONFLICT (user_id, doc_id) DO NOTHING",
      [userId, docId],
    );
  } else {
    await db.query("DELETE FROM inbox_dismissals WHERE user_id = $1 AND doc_id = $2", [userId, docId]);
  }
}
