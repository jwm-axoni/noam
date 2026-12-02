import type pg from "pg";
import { parseKnowledgeMarkdown } from "../knowledge/markdown.js";
import { parseWikilinks } from "./indexer.js";

/**
 * One hop of the page graph from a search's top direct hits (issue #203):
 * `[[wikilinks]]` (`note_links`, which also holds link-valued properties such
 * as `related_to: ["[[Page]]"]`, since they are wikilinks in the frontmatter)
 * and typed relationships (`noam_relationships`, `note_relationships`).
 *
 * Readable set FIRST, both ends:
 *
 *   - a seed is a direct hit, so it is already in the caller's `live` or
 *     `approved` set;
 *   - a neighbor is resolved ONLY among `live` ∪ `approved` (the sets the
 *     search was computed over, already narrowed by every gate, operator and
 *     hidden kind), so an unreadable namesake or target is never reached and
 *     never says it exists.
 *
 * A seed's links are those of the text the caller is SERVED of it:
 *
 *   - a seed searched in its approved reading (a published-only page, or an
 *     approved-first search of a page with an approval: the Ask and agents)
 *     follows its CURRENT APPROVAL's text, never `note_links` /
 *     `note_relationships`, which are derived from the live draft;
 *   - a published-only neighbor is matched by the name it was approved under
 *     (`publishedFace`) and its identity by its approved text's
 *     `noam_document_id`, never its draft's, and it must have an approval; so
 *     an unpublished rename or a draft claiming its id moves nothing.
 *
 * Bounded before the work is done: a seed's links are read off the first
 * {@link LINK_SCAN_CHARS} of its text, at most {@link MAX_EDGES_PER_SEED} of
 * each kind in order, so a hub with thousands of links costs what a page with
 * fifty does; then at most `perSeed` neighbors per seed, those the query
 * already matched first, then in link order.
 */

type Queryable = Pick<pg.Pool, "query">;

/** How much of a seed's text its links are read from. */
export const LINK_SCAN_CHARS = 20_000;
/** Links (and, separately, relationships) of one seed that are resolved at all. */
export const MAX_EDGES_PER_SEED = 50;

export interface GraphSeed {
  docId: string;
  /** `published` = the caller may read only its approved text. */
  access: "live" | "published";
  /** The reading the caller is served: `approved` = follow the approved text's links only. */
  reading: "live" | "approved";
  /** Its path as the caller sees it: of two pages with the linked name, the nearer one is meant. */
  relPath: string;
}

export interface GraphNeighbor {
  docId: string;
  /** The seed it was reached from (the best one when several reach it). */
  fromDocId: string;
  via: "link" | "relationship";
}

export interface NameFace {
  relPath: string;
  title: string;
}

/** `[[Name]]`'s target as the resolvers compare it: before `|`/`#`, no trailing `.md`, lowercased. */
export function linkKey(text: string): string {
  return (text.split("|")[0] ?? "").split("#")[0]!.trim().replace(/(\.md)+$/i, "").toLowerCase();
}

function stem(relPath: string): string {
  return (relPath.split("/").pop() ?? relPath).replace(/\.[^.]+$/, "");
}

interface Edge {
  kind: "link" | "relationship";
  /** link: the link key; relationship: the target document id. */
  key: string;
}

/** Folders two paths share from the root. */
function sharedFolders(a: string, b: string): number {
  const x = a.toLowerCase().split("/").slice(0, -1);
  const y = b.toLowerCase().split("/").slice(0, -1);
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  return n;
}

/**
 * Resolve link keys to doc ids among `faces` (the caller's searchable pages,
 * each under the name THIS caller sees), in the order of `vault-reads.ts
 * resolveWikilink`: full path, then file name, then title. When several pages
 * share the name, the one nearest the linking page (`fromRelPath`: most
 * folders in common) is meant, then the first by path — a workspace with a
 * copied space links within its own copy.
 */
export function resolveLinkKeys(
  keys: Iterable<string>,
  faces: ReadonlyMap<string, NameFace>,
  fromRelPath = "",
): Map<string, string> {
  const byPath = new Map<string, string>();
  const byBase = new Map<string, Array<[string, string]>>();
  const byTitle = new Map<string, Array<[string, string]>>();
  const ordered = [...faces].sort(([, a], [, b]) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const add = (m: Map<string, Array<[string, string]>>, k: string, v: [string, string]) => m.set(k, [...(m.get(k) ?? []), v]);
  for (const [id, f] of ordered) {
    const path = f.relPath.replace(/\.md$/i, "").toLowerCase();
    if (!byPath.has(path)) byPath.set(path, id);
    add(byBase, stem(f.relPath).toLowerCase(), [id, f.relPath]);
    add(byTitle, f.title.toLowerCase(), [id, f.relPath]);
  }
  const nearest = (list: Array<[string, string]> | undefined) => {
    let best: [string, string] | undefined;
    for (const c of list ?? []) if (!best || sharedFolders(c[1], fromRelPath) > sharedFolders(best[1], fromRelPath)) best = c;
    return best?.[0];
  };
  const out = new Map<string, string>();
  for (const key of keys) {
    const base = key.split("/").pop() ?? key;
    const hit = byPath.get(key) ?? nearest(byBase.get(base)) ?? nearest(byTitle.get(key));
    if (hit) out.set(key, hit);
  }
  return out;
}

/** Each seed's edges, in link order, from the text the caller is served of it (bounded, see the module comment). */
async function seedEdges(db: Queryable, vaultId: string, seeds: GraphSeed[]): Promise<Map<string, Edge[]>> {
  const out = new Map<string, Edge[]>(seeds.map((s) => [s.docId, []]));
  const liveIds = seeds.filter((s) => s.reading === "live").map((s) => s.docId);
  const approvedIds = seeds.filter((s) => s.reading === "approved").map((s) => s.docId);
  if (liveIds.length > 0) {
    // The live text's edges: its first links, in order, as `note_links` holds
    // them (the indexer's parse of the same text), and its first relationships.
    const [{ rows: heads }, { rows: rels }] = await Promise.all([
      db.query<{ doc_id: string; head: string }>(
        `SELECT doc_id, left(content, $3) AS head FROM note_index WHERE vault_id = $1 AND doc_id = ANY($2::text[])`,
        [vaultId, liveIds, LINK_SCAN_CHARS],
      ),
      // Per seed, the first MAX_EDGES_PER_SEED in index order and no more:
      // the LIMIT inside the lateral stops the index scan there, so a hub's
      // other relationships are never read.
      db.query<{ from_doc: string; target_document_id: string }>(
        `SELECT s.id AS from_doc, r.target_document_id
           FROM unnest($2::text[]) WITH ORDINALITY AS s(id, ord)
           CROSS JOIN LATERAL (
             SELECT target_document_id, relationship_id, value_order FROM note_relationships
              WHERE vault_id = $1 AND from_doc = s.id
              ORDER BY relationship_id, value_order LIMIT $3
           ) r
          ORDER BY s.ord, r.relationship_id, r.value_order`,
        [vaultId, liveIds, MAX_EDGES_PER_SEED],
      ),
    ]);
    const firstLinks = new Map(heads.map((h) => [h.doc_id, parseWikilinks(h.head).slice(0, MAX_EDGES_PER_SEED)]));
    // Each seed's own (seed, title) pairs only: at most MAX_EDGES_PER_SEED rows per seed.
    const pairs = [...firstLinks].flatMap(([docId, list]) => list.map((t) => [docId, t] as const));
    const { rows: indexed } = pairs.length === 0 ? { rows: [] } : await db.query<{ from_doc: string; to_title: string }>(
      // One primary-key probe per pair (a lateral, so it is a parameterized
      // index lookup however small or large the table is).
      `SELECT p.doc AS from_doc, l.to_title
         FROM unnest($2::text[], $3::text[]) AS p(doc, title)
         CROSS JOIN LATERAL (
           SELECT to_title FROM note_links WHERE vault_id = $1 AND from_doc = p.doc AND to_title = p.title LIMIT 1
         ) l`,
      [vaultId, pairs.map((x) => x[0]), pairs.map((x) => x[1])],
    );
    const known = new Set(indexed.map((r) => `${r.from_doc}\u0000${r.to_title}`));
    for (const r of rels) out.get(r.from_doc)!.push({ kind: "relationship", key: r.target_document_id });
    for (const [docId, list] of firstLinks) {
      for (const t of list) if (known.has(`${docId}\u0000${t}`)) out.get(docId)!.push({ kind: "link", key: linkKey(t) });
    }
  }
  if (approvedIds.length > 0) {
    // The approved text's edges only: the draft's links are not what this caller is served.
    const { rows } = await db.query<{ doc_id: string; head: string }>(
      `SELECT DISTINCT ON (doc_id) doc_id, left(content, $2) AS head FROM note_approvals
        WHERE doc_id = ANY($1::text[]) ORDER BY doc_id, id DESC`,
      [approvedIds, LINK_SCAN_CHARS],
    );
    for (const r of rows) {
      const edges = out.get(r.doc_id)!;
      for (const rel of parseKnowledgeMarkdown(r.head).relationships.slice(0, MAX_EDGES_PER_SEED)) {
        edges.push({ kind: "relationship", key: rel.targetDocumentId });
      }
      for (const t of parseWikilinks(r.head).slice(0, MAX_EDGES_PER_SEED)) edges.push({ kind: "link", key: linkKey(t) });
    }
  }
  return out;
}

/**
 * The pages each link key could name, as THIS caller sees them: a page it
 * reads live by its live path and title; a published-only page by the name it
 * was approved under (`publishFace`), looked up by that name, so an
 * unpublished rename neither hides it nor lets another page take its name.
 */
async function candidateFaces(
  db: Queryable,
  vaultId: string,
  keys: string[],
  live: ReadonlySet<string>,
  approved: ReadonlySet<string>,
  publishFace: (liveRelPath: string, approvedRelPath: string | null, approvedHead: string | null) => NameFace,
): Promise<Map<string, NameFace>> {
  const out = new Map<string, NameFace>();
  if (keys.length === 0) return out;
  const bases = [...new Set(keys.map((k) => k.split("/").pop() ?? k))];
  const stemSql = (col: string) => `lower(regexp_replace(regexp_replace(${col}, '^.*/', ''), '\\.[^.]+$', ''))`;
  const [liveRows, approvedRows] = await Promise.all([
    live.size === 0 ? { rows: [] } : db.query<{ id: string; rel_path: string; title: string }>(
      `SELECT n.id, n.rel_path,
              COALESCE(n.title, regexp_replace(regexp_replace(n.rel_path, '^.*/', ''), '\\.[^.]+$', '')) AS title
         FROM notes n
        WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
          AND (lower(regexp_replace(n.rel_path, '\\.md$', '', 'i')) = ANY($3::text[])
               OR ${stemSql("n.rel_path")} = ANY($4::text[])
               OR lower(COALESCE(n.title, '')) = ANY($3::text[]))`,
      [vaultId, [...live], keys, bases],
    ),
    approved.size === 0 ? { rows: [] } : db.query<{
      id: string;
      rel_path: string;
      approved_rel_path: string | null;
      approved_head: string | null;
    }>(
      // By the approved name: the approval's file name, or for an approval that
      // recorded none, a name its approved text could give (exact match below).
      `SELECT n.id, n.rel_path, ap.rel_path AS approved_rel_path,
              CASE WHEN ap.rel_path IS NULL THEN left(ap.content, 8000) END AS approved_head
         FROM notes n
         JOIN LATERAL (
           SELECT a.rel_path, a.content FROM note_approvals a WHERE a.doc_id = n.id ORDER BY a.id DESC LIMIT 1
         ) ap ON true
        WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
          AND ((ap.rel_path IS NOT NULL AND ${stemSql("ap.rel_path")} = ANY($3::text[]))
               OR (ap.rel_path IS NULL
                   -- "untitled": the name publishedFace gives text with no title or heading.
                   AND ('untitled' = ANY($3::text[])
                        OR EXISTS (SELECT 1 FROM unnest($3::text[]) k WHERE strpos(lower(left(ap.content, 8000)), k) > 0))))`,
      [vaultId, [...approved], bases],
    ),
  ]);
  for (const r of liveRows.rows) out.set(r.id, { relPath: r.rel_path, title: r.title });
  for (const r of approvedRows.rows) out.set(r.id, publishFace(r.rel_path, r.approved_rel_path, r.approved_head));
  return out;
}

/** How much of an approval is searched for its frontmatter (and so its `noam_document_id`). */
export const APPROVED_FRONTMATTER_CHARS = 65_536;

/**
 * Typed relationship targets: a document id names a page only when exactly
 * one searchable page carries it (`query.ts traversalCandidates`' rule),
 * counting each page by the text the caller may read of it: a live page by
 * its indexed identity (a note deleted since the readable set was taken does
 * not count), a published-only page by its CURRENT APPROVAL's
 * `noam_document_id`, so a draft that adds, drops or copies one changes
 * nothing for that reader. An approval's id is read off its whole frontmatter
 * (up to {@link APPROVED_FRONTMATTER_CHARS}); one whose frontmatter does not
 * close inside that could hold any id it mentions, so every id it mentions
 * is treated as shared and resolves to nothing.
 */
async function resolveDocumentIds(
  db: Queryable,
  vaultId: string,
  documentIds: string[],
  live: ReadonlySet<string>,
  approved: ReadonlySet<string>,
): Promise<Map<string, string>> {
  if (documentIds.length === 0) return new Map();
  const [liveRows, approvedRows] = await Promise.all([
    live.size === 0 ? { rows: [] } : db.query<{ document_id: string; doc_id: string }>(
      `SELECT ki.document_id, ki.doc_id FROM note_knowledge_identities ki
         JOIN notes n ON n.id = ki.doc_id AND n.vault_id = $1 AND n.deleted_at IS NULL
        WHERE ki.vault_id = $1 AND ki.doc_id = ANY($2::text[]) AND ki.document_id = ANY($3::text[])`,
      [vaultId, [...live], documentIds],
    ),
    approved.size === 0 ? { rows: [] } : db.query<{ doc_id: string; fm: string | null; mentions: string[] }>(
      // fm = the frontmatter block (closing fence included) when it closes in
      // the part read; NULL with a page that opens one = an unknown id. Only
      // pages that mention a looked-up id at all come back.
      `SELECT x.doc_id, x.fm, x.mentions FROM (
         SELECT n.id AS doc_id, f.fm,
                ARRAY(SELECT d FROM unnest($3::text[]) d
                       WHERE strpos(COALESCE(f.fm, CASE WHEN ap.content ~ '^---\r?\n' THEN ap.content END, ''), d) > 0) AS mentions
           FROM notes n
           JOIN LATERAL (SELECT a.content FROM note_approvals a WHERE a.doc_id = n.id ORDER BY a.id DESC LIMIT 1) ap ON true
           CROSS JOIN LATERAL (
             SELECT substring(left(ap.content, $4) from '^---.*?\n---[ \t]*(?:\r?\n|$)') AS fm
           ) f
          WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
       ) x WHERE cardinality(x.mentions) > 0`,
      [vaultId, [...approved], documentIds, APPROVED_FRONTMATTER_CHARS],
    ),
  ]);
  const holders = new Map<string, Set<string>>();
  const unknown = new Set<string>();
  const hold = (documentId: string, docId: string) => holders.set(documentId, (holders.get(documentId) ?? new Set()).add(docId));
  for (const r of liveRows.rows) hold(r.document_id, r.doc_id);
  for (const r of approvedRows.rows) {
    if (r.fm === null) {
      for (const d of r.mentions) unknown.add(d);
      continue;
    }
    const documentId = parseKnowledgeMarkdown(r.fm).documentId;
    if (documentId && documentIds.includes(documentId)) hold(documentId, r.doc_id);
  }
  const out = new Map<string, string>();
  for (const [documentId, docs] of holders) if (docs.size === 1 && !unknown.has(documentId)) out.set(documentId, [...docs][0]!);
  return out;
}

export async function expandOneHop(opts: {
  vaultId: string;
  seeds: GraphSeed[];
  live: ReadonlySet<string>;
  approved: ReadonlySet<string>;
  /** Pages the query already matched, by relevance: preferred within a seed's fan-out. */
  relevance: ReadonlyMap<string, number>;
  perSeed: number;
  max: number;
  publishFace: (liveRelPath: string, approvedRelPath: string | null, approvedHead: string | null) => NameFace;
  db: Queryable;
}): Promise<GraphNeighbor[]> {
  const { db, vaultId, live, approved } = opts;
  // A seed outside the searchable sets is not a direct hit of this caller's: never expand it.
  const seeds = opts.seeds.filter((s) => (s.access === "published" ? approved.has(s.docId) : live.has(s.docId)));
  if (seeds.length === 0 || opts.max <= 0) return [];
  const edges = await seedEdges(db, vaultId, seeds);
  const linkKeys = [...new Set([...edges.values()].flat().filter((e) => e.kind === "link").map((e) => e.key))].filter(Boolean);
  const documentIds = [...new Set([...edges.values()].flat().filter((e) => e.kind === "relationship").map((e) => e.key))];
  const [faces, byDocument] = await Promise.all([
    candidateFaces(db, vaultId, linkKeys, live, approved, opts.publishFace),
    resolveDocumentIds(db, vaultId, documentIds, live, approved),
  ]);

  const seedIds = new Set(seeds.map((s) => s.docId));
  const taken = new Set<string>();
  const out: GraphNeighbor[] = [];
  for (const seed of seeds) {
    const reached: Array<{ docId: string; via: Edge["kind"]; order: number }> = [];
    const seen = new Set<string>();
    const byLink = resolveLinkKeys(linkKeys, faces, seed.relPath);
    for (const [order, e] of (edges.get(seed.docId) ?? []).entries()) {
      const docId = e.kind === "link" ? byLink.get(e.key) : byDocument.get(e.key);
      if (!docId || docId === seed.docId || seedIds.has(docId) || seen.has(docId)) continue;
      // Belt and braces: resolution only ever looks inside these sets.
      if (!live.has(docId) && !approved.has(docId)) continue;
      seen.add(docId);
      reached.push({ docId, via: e.kind, order });
    }
    reached.sort((a, b) => (opts.relevance.get(b.docId) ?? 0) - (opts.relevance.get(a.docId) ?? 0) || a.order - b.order);
    let n = 0;
    for (const r of reached) {
      if (n >= opts.perSeed || out.length >= opts.max) break;
      n++;
      if (taken.has(r.docId)) continue;
      taken.add(r.docId);
      out.push({ docId: r.docId, fromDocId: seed.docId, via: r.via });
    }
    if (out.length >= opts.max) break;
  }
  return out;
}
