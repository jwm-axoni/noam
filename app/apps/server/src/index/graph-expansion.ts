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
 * Published-only readings never see the draft:
 *
 *   - a seed the caller may read only as published follows the links of its
 *     CURRENT APPROVAL's text, never `note_links` / `note_relationships`
 *     (both are derived from the live draft);
 *   - a published-only neighbor is matched by the name it was approved under
 *     (`publishedFace`), its identity by its approved text's
 *     `noam_document_id`, and it must have an approval.
 *
 * Bounded: at most `perSeed` neighbors per seed, those the query already
 * matched first, then in link order.
 */

type Queryable = Pick<pg.Pool, "query">;

export interface GraphSeed {
  docId: string;
  /** `published` = follow the approved text's links only. */
  access: "live" | "published";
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

/** Each seed's edges, in link order, from the text the caller may read of it. */
async function seedEdges(db: Queryable, vaultId: string, seeds: GraphSeed[]): Promise<Map<string, Edge[]>> {
  const out = new Map<string, Edge[]>(seeds.map((s) => [s.docId, []]));
  const liveIds = seeds.filter((s) => s.access === "live").map((s) => s.docId);
  const publishedIds = seeds.filter((s) => s.access === "published").map((s) => s.docId);
  if (liveIds.length > 0) {
    // The live draft's edges: the indexer's `note_links` and `note_relationships`.
    // Link order = first appearance in the indexed text, so fan-out keeps the
    // links a page leads with.
    const [{ rows: links }, { rows: rels }] = await Promise.all([
      db.query<{ from_doc: string; to_title: string; at: number | null }>(
        `SELECT l.from_doc, l.to_title,
                nullif(strpos(ni.content, '[[' || l.to_title), 0) AS at
           FROM note_links l
           LEFT JOIN note_index ni ON ni.doc_id = l.from_doc
          WHERE l.vault_id = $1 AND l.from_doc = ANY($2::text[])`,
        [vaultId, liveIds],
      ),
      db.query<{ from_doc: string; target_document_id: string }>(
        `SELECT from_doc, target_document_id FROM note_relationships
          WHERE vault_id = $1 AND from_doc = ANY($2::text[])
          ORDER BY from_doc, relationship_id, value_order`,
        [vaultId, liveIds],
      ),
    ]);
    for (const r of rels) out.get(r.from_doc)!.push({ kind: "relationship", key: r.target_document_id });
    links.sort((a, b) => (a.at ?? Number.MAX_SAFE_INTEGER) - (b.at ?? Number.MAX_SAFE_INTEGER) || (a.to_title < b.to_title ? -1 : 1));
    for (const l of links) out.get(l.from_doc)!.push({ kind: "link", key: linkKey(l.to_title) });
  }
  if (publishedIds.length > 0) {
    // The approved text's edges only: the draft's links are not this reader's.
    const { rows } = await db.query<{ doc_id: string; content: string }>(
      `SELECT DISTINCT ON (doc_id) doc_id, content FROM note_approvals
        WHERE doc_id = ANY($1::text[]) ORDER BY doc_id, id DESC`,
      [publishedIds],
    );
    for (const r of rows) {
      const edges = out.get(r.doc_id)!;
      for (const rel of parseKnowledgeMarkdown(r.content).relationships) {
        edges.push({ kind: "relationship", key: rel.targetDocumentId });
      }
      for (const t of parseWikilinks(r.content)) edges.push({ kind: "link", key: linkKey(t) });
    }
  }
  return out;
}

/**
 * The pages each searchable page is known by, as THIS caller sees it: a live
 * page by its live path and title, a published-only page by the name it was
 * approved under (`publishFace`). Only pages whose live path or title could
 * match one of `keys` are read (a published-only page renamed since its
 * approval is simply not found under either name: fail closed).
 */
async function candidateFaces(
  db: Queryable,
  vaultId: string,
  keys: string[],
  live: ReadonlySet<string>,
  approved: ReadonlySet<string>,
  publishFace: (liveRelPath: string, approvedRelPath: string | null, approvedHead: string | null) => NameFace,
): Promise<Map<string, NameFace>> {
  const pool = [...live, ...approved];
  if (keys.length === 0 || pool.length === 0) return new Map();
  const bases = keys.map((k) => k.split("/").pop() ?? k);
  const { rows } = await db.query<{
    id: string;
    rel_path: string;
    title: string;
    approved_rel_path: string | null;
    approved_head: string | null;
  }>(
    `SELECT n.id, n.rel_path,
            COALESCE(n.title, regexp_replace(regexp_replace(n.rel_path, '^.*/', ''), '\\.[^.]+$', '')) AS title,
            ap.rel_path AS approved_rel_path,
            CASE WHEN ap.rel_path IS NULL THEN left(ap.content, 8000) END AS approved_head
       FROM notes n
       LEFT JOIN LATERAL (
         SELECT a.rel_path, a.content FROM note_approvals a
          WHERE a.doc_id = n.id AND n.id = ANY($5::text[]) ORDER BY a.id DESC LIMIT 1
       ) ap ON true
      WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
        AND (lower(regexp_replace(n.rel_path, '\\.md$', '', 'i')) = ANY($3::text[])
             OR lower(regexp_replace(regexp_replace(n.rel_path, '^.*/', ''), '\\.[^.]+$', '')) = ANY($4::text[])
             OR lower(COALESCE(n.title, '')) = ANY($3::text[]))`,
    [vaultId, pool, keys, bases, [...approved]],
  );
  const out = new Map<string, NameFace>();
  for (const r of rows) {
    if (approved.has(r.id)) {
      // Never approved: not a page this reader has.
      if (r.approved_rel_path === null && r.approved_head === null) continue;
      out.set(r.id, publishFace(r.rel_path, r.approved_rel_path, r.approved_head));
    } else {
      out.set(r.id, { relPath: r.rel_path, title: r.title });
    }
  }
  return out;
}

/**
 * Typed relationship targets: a document id names a page only when exactly
 * one searchable page carries it (`query.ts traversalCandidates`' rule). A
 * published-only target must carry it in its APPROVED text too.
 */
async function resolveDocumentIds(
  db: Queryable,
  vaultId: string,
  documentIds: string[],
  live: ReadonlySet<string>,
  approved: ReadonlySet<string>,
): Promise<Map<string, string>> {
  const pool = [...live, ...approved];
  if (documentIds.length === 0 || pool.length === 0) return new Map();
  const { rows } = await db.query<{ document_id: string; doc_id: string }>(
    `SELECT document_id, min(doc_id) AS doc_id FROM note_knowledge_identities
      WHERE vault_id = $1 AND doc_id = ANY($2::text[]) AND document_id = ANY($3::text[])
      GROUP BY document_id HAVING count(*) = 1`,
    [vaultId, pool, documentIds],
  );
  const out = new Map(rows.map((r) => [r.document_id, r.doc_id]));
  const published = rows.filter((r) => approved.has(r.doc_id)).map((r) => r.doc_id);
  if (published.length > 0) {
    const { rows: ap } = await db.query<{ doc_id: string; content: string }>(
      `SELECT DISTINCT ON (doc_id) doc_id, content FROM note_approvals
        WHERE doc_id = ANY($1::text[]) ORDER BY doc_id, id DESC`,
      [published],
    );
    const approvedIdentity = new Map(ap.map((r) => [r.doc_id, parseKnowledgeMarkdown(r.content).documentId]));
    for (const [documentId, docId] of out) {
      if (approved.has(docId) && approvedIdentity.get(docId) !== documentId) out.delete(documentId);
    }
  }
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
