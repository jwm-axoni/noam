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
 *   - a published-only neighbor is reached by a wikilink only, matched by the
 *     name it was approved under (`publishedFace`); it is never a typed
 *     relationship target (see {@link resolveDocumentIds}), so an unpublished
 *     rename or a draft claiming an id moves nothing.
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
  /** Keys more than {@link LINK_CANDIDATES_PER_NAME} pages answer to: only a full path resolves them. */
  crowded: ReadonlySet<string> = new Set(),
): Map<string, string> {
  const byPath = new Map<string, string>();
  const byBase = new Map<string, Array<[string, string]>>();
  const byTitle = new Map<string, Array<[string, string]>>();
  const ordered = [...faces].sort(([, a], [, b]) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const add = (m: Map<string, Array<[string, string]>>, k: string, v: [string, string]) => {
    const list = m.get(k);
    if (list) list.push(v);
    else m.set(k, [v]);
  };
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
    const hit = byPath.get(key) ?? (crowded.has(key) ? undefined : (nearest(byBase.get(base)) ?? nearest(byTitle.get(key))));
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
      // One primary-key probe per pair, (from_doc, to_title) and nothing else:
      // a seed id is already this vault's, and a vault filter here let the
      // planner walk the whole vault's links per pair instead.
      `SELECT p.doc AS from_doc, l.to_title
         FROM unnest($1::text[], $2::text[]) AS p(doc, title)
         CROSS JOIN LATERAL (
           SELECT to_title FROM note_links WHERE from_doc = p.doc AND to_title = p.title LIMIT 1
         ) l`,
      [pairs.map((x) => x[0]), pairs.map((x) => x[1])],
    );
    const known = new Set(indexed.map((r) => `${r.from_doc}\u0000${r.to_title}`));
    for (const r of rels) out.get(r.from_doc)!.push({ kind: "relationship", key: r.target_document_id });
    for (const [docId, list] of firstLinks) {
      for (const t of list) if (known.has(`${docId}\u0000${t}`)) out.get(docId)!.push({ kind: "link", key: linkKey(t) });
    }
  }
  if (approvedIds.length > 0) {
    // The approved text's edges only: the draft's links are not what this caller is served.
    // The CURRENT approval only: one `note_approvals_doc_idx` probe per seed,
    // never its history, and only its head.
    const { rows } = await db.query<{ doc_id: string; head: string }>(
      `SELECT s.id AS doc_id, ap.head
         FROM unnest($1::text[]) AS s(id)
         CROSS JOIN LATERAL (
           SELECT left(a.content, $2) AS head FROM note_approvals a WHERE a.doc_id = s.id ORDER BY a.id DESC LIMIT 1
         ) ap`,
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
 * At most this many pages are fetched for one link name. A name that more
 * pages answer to (10 000 `README`s) is crowded: it is not guessed at, and
 * only a link naming the full path resolves.
 */
export const LINK_CANDIDATES_PER_NAME = 16;

/**
 * The pages each link key could name, as THIS caller sees them: a page it
 * reads live by its live path and title; a published-only page by the name it
 * was approved under (`publishFace`), looked up by that name, so an
 * unpublished rename neither hides it nor lets another page take its name.
 *
 * Per NAME, never per link: each file name and each title is ranked once
 * among the pages that hold it, and its first {@link LINK_CANDIDATES_PER_NAME}
 * + 1 are handed back (one more, to know it is crowded), so the work grows
 * with the pages that share a name, not with them times the links naming it.
 * A page whose full path a link names is handed back whatever the cap.
 * Crowded is decided per key from both kinds of page together (see
 * {@link crowdedKeys}).
 */
async function candidateFaces(
  db: Queryable,
  vaultId: string,
  keys: string[],
  live: ReadonlySet<string>,
  approved: ReadonlySet<string>,
  publishFace: (liveRelPath: string, approvedRelPath: string | null, approvedHead: string | null) => NameFace,
): Promise<{ faces: Map<string, NameFace>; crowded: Set<string> }> {
  const faces = new Map<string, NameFace>();
  if (keys.length === 0) return { faces, crowded: new Set() };
  const baseOf = (k: string) => k.split("/").pop() ?? k;
  const bases = [...new Set(keys.map(baseOf))];
  const stemSql = (col: string) => `lower(regexp_replace(regexp_replace(${col}, '^.*/', ''), '\\.[^.]+$', ''))`;
  const cap = LINK_CANDIDATES_PER_NAME;
  const [liveRows, approvedRows] = await Promise.all([
    live.size === 0 ? { rows: [] } : db.query<{ id: string; rel_path: string; title: string; s: string; t: string; rs: string; rt: string }>(
      `WITH c AS (
         SELECT n.id, n.rel_path,
                COALESCE(n.title, regexp_replace(regexp_replace(n.rel_path, '^.*/', ''), '\\.[^.]+$', '')) AS title,
                lower(regexp_replace(n.rel_path, '\\.md$', '', 'i')) AS p, ${stemSql("n.rel_path")} AS s,
                lower(COALESCE(n.title, '')) AS t
           FROM notes n
          WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
            AND (lower(regexp_replace(n.rel_path, '\\.md$', '', 'i')) = ANY($3::text[])
                 OR ${stemSql("n.rel_path")} = ANY($4::text[])
                 OR lower(COALESCE(n.title, '')) = ANY($3::text[]))
       ),
       r AS (
         SELECT c.*, row_number() OVER (PARTITION BY c.s ORDER BY c.rel_path) AS rs,
                     row_number() OVER (PARTITION BY c.t ORDER BY c.rel_path) AS rt
           FROM c
       )
       SELECT id, rel_path, title, s, t, rs, rt FROM r
        WHERE p = ANY($3::text[]) OR (s = ANY($4::text[]) AND rs <= $5 + 1) OR (t = ANY($3::text[]) AND rt <= $5 + 1)`,
      [vaultId, [...live], keys, bases, cap],
    ),
    approved.size === 0 ? { rows: [] } : db.query<{
      id: string;
      rel_path: string;
      approved_rel_path: string | null;
      approved_head: string | null;
      grp: string;
      rn: string;
    }>(
      // By the approved name: the approval's file name in the page's live
      // folder (publishedRelPath), or for an approval that recorded none, a
      // name its approved text could give ("untitled" when it gives none).
      `WITH a AS MATERIALIZED (
         SELECT n.id, n.rel_path, ap.rel_path AS approved_rel_path,
                CASE WHEN ap.rel_path IS NULL THEN left(ap.content, 8000) END AS approved_head
           FROM notes n
           JOIN LATERAL (
             SELECT a.rel_path, a.content FROM note_approvals a WHERE a.doc_id = n.id ORDER BY a.id DESC LIMIT 1
           ) ap ON true
          WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
       ),
       named AS (
         SELECT a.id, a.rel_path, a.approved_rel_path, ${stemSql("a.approved_rel_path")} AS s,
                lower(regexp_replace(regexp_replace(a.rel_path, '[^/]*$', '') || regexp_replace(a.approved_rel_path, '^.*/', ''),
                                     '\\.md$', '', 'i')) AS p
           FROM a WHERE a.approved_rel_path IS NOT NULL
       ),
       nr AS (
         SELECT named.*, row_number() OVER (PARTITION BY named.s ORDER BY named.rel_path) AS rn
           FROM named WHERE named.s = ANY($4::text[]) OR named.p = ANY($3::text[])
       )
       SELECT id, rel_path, approved_rel_path, NULL::text AS approved_head, s AS grp, rn FROM nr
        WHERE p = ANY($3::text[]) OR (s = ANY($4::text[]) AND rn <= $5 + 1)
       UNION ALL
       SELECT l.id, l.rel_path, NULL, l.approved_head, b.base, l.rn
         FROM unnest($4::text[]) AS b(base)
         CROSS JOIN LATERAL (
           SELECT a.id, a.rel_path, a.approved_head, row_number() OVER (ORDER BY a.rel_path) AS rn
             FROM a
            WHERE a.approved_rel_path IS NULL
              AND (b.base = 'untitled' OR strpos(lower(a.approved_head), b.base) > 0)
            ORDER BY a.rel_path LIMIT $5 + 1
         ) l`,
      [vaultId, [...approved], keys, bases, cap],
    ),
  ]);
  // A name more than `cap` pages of one kind answer to (the cap + 1-th row came back).
  const overBase = new Set<string>();
  const overTitle = new Set<string>();
  const keySet = new Set(keys);
  const baseSet = new Set(bases);
  for (const r of liveRows.rows) {
    faces.set(r.id, { relPath: r.rel_path, title: r.title });
    if (Number(r.rs) > cap && baseSet.has(r.s)) overBase.add(r.s);
    if (Number(r.rt) > cap && keySet.has(r.t)) overTitle.add(r.t);
  }
  for (const r of approvedRows.rows) {
    faces.set(r.id, publishFace(r.rel_path, r.approved_rel_path, r.approved_head));
    if (Number(r.rn) > cap) overBase.add(r.grp);
  }
  return { faces, crowded: crowdedKeys(keys, faces, overBase, overTitle) };
}

/**
 * Keys whose deciding name is crowded, each key on its own: the file-name
 * tier when any page has that file name, else the title tier (the order
 * {@link resolveLinkKeys} falls through them). Crowded = more than
 * {@link LINK_CANDIDATES_PER_NAME} pages answer to it, live and published-only
 * counted together, or one kind alone already said so (`over*`). A full path
 * still resolves a crowded key: the resolver checks it first.
 */
function crowdedKeys(
  keys: string[],
  faces: ReadonlyMap<string, NameFace>,
  overBase: ReadonlySet<string>,
  overTitle: ReadonlySet<string>,
): Set<string> {
  const byStem = new Map<string, number>();
  const byTitle = new Map<string, number>();
  for (const f of faces.values()) {
    const s = stem(f.relPath).toLowerCase();
    byStem.set(s, (byStem.get(s) ?? 0) + 1);
    const t = f.title.toLowerCase();
    byTitle.set(t, (byTitle.get(t) ?? 0) + 1);
  }
  const cap = LINK_CANDIDATES_PER_NAME;
  const crowded = new Set<string>();
  for (const key of keys) {
    const base = key.split("/").pop() ?? key;
    const stems = byStem.get(base) ?? 0;
    const full = stems > 0 || overBase.has(base)
      ? overBase.has(base) || stems > cap
      : overTitle.has(key) || (byTitle.get(key) ?? 0) > cap;
    if (full) crowded.add(key);
  }
  return crowded;
}

/**
 * Typed relationship targets: a document id names a page only when exactly
 * one page the caller reads LIVE carries it in its indexed identity (a note
 * deleted since the readable set was taken does not count). That is
 * `query_knowledge`'s traversal rule, whose readable set is live pages only:
 * a page read only as published is never a relationship target and its ids
 * are not counted, so no draft (and no approval) is read to resolve one.
 */
async function resolveDocumentIds(
  db: Queryable,
  vaultId: string,
  documentIds: string[],
  live: ReadonlySet<string>,
): Promise<Map<string, string>> {
  if (documentIds.length === 0 || live.size === 0) return new Map();
  const { rows } = await db.query<{ document_id: string; doc_id: string }>(
    `SELECT ki.document_id, ki.doc_id FROM note_knowledge_identities ki
       JOIN notes n ON n.id = ki.doc_id AND n.vault_id = $1 AND n.deleted_at IS NULL
      WHERE ki.vault_id = $1 AND ki.doc_id = ANY($2::text[]) AND ki.document_id = ANY($3::text[])`,
    [vaultId, [...live], documentIds],
  );
  const holders = new Map<string, Set<string>>();
  for (const r of rows) holders.set(r.document_id, (holders.get(r.document_id) ?? new Set()).add(r.doc_id));
  const out = new Map<string, string>();
  for (const [documentId, docs] of holders) if (docs.size === 1) out.set(documentId, [...docs][0]!);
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
  const [{ faces, crowded }, byDocument] = await Promise.all([
    candidateFaces(db, vaultId, linkKeys, live, approved, opts.publishFace),
    resolveDocumentIds(db, vaultId, documentIds, live),
  ]);

  const seedIds = new Set(seeds.map((s) => s.docId));
  const taken = new Set<string>();
  const out: GraphNeighbor[] = [];
  for (const seed of seeds) {
    const reached: Array<{ docId: string; via: Edge["kind"]; order: number }> = [];
    const seen = new Set<string>();
    const byLink = resolveLinkKeys(linkKeys, faces, seed.relPath, crowded);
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
