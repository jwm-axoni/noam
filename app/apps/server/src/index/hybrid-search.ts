import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { publishedRelPath } from "../knowledge/base.js";
import { pagesMeetingOperators, queryLexemes, queryOperators, searchChunksRanked, type ChunkSearchHit } from "./chunk-search.js";
import type { ChunkReading } from "./chunks.js";
import { searchChunkVectors, type QueryEmbedGrant, type VectorOff, type VectorStrategy } from "./chunk-vector-search.js";
import type { AsyncEmbedder } from "./embedders/types.js";
import type { EmbedderFactory } from "./embedding-settings.js";
import type { SemanticReason } from "./embedding-status.js";

/**
 * Hybrid retrieval (issue #202, epic #198): the ONE ranking behind the web
 * search, MCP `search_notes` and the Ask.
 *
 * Readable set FIRST, always. The caller passes the pages it may search and
 * in which reading, exactly as for `chunk-search.ts`:
 *
 *   live      pages it reads live;
 *   approved  pages it may read ONLY as published (a knowledge base page for
 *             a published-only reader): searched through their CURRENT
 *             approval's chunks only, so draft words never rank them and a
 *             page never approved is never found;
 *   approvedFirst  a live page with an approval is searched in its approved
 *             reading instead (what the Ask and agents answer from).
 *
 * Every entry point computes those sets with its own gates (the resolver's
 * readable-set duals, MCP scopes and egress, `hiddenStaleDocs`, hidden kinds)
 * before calling here; nothing here widens them, and every list below is
 * computed over them only.
 *
 * Ranked lists, each at PAGE level (a page's place is its best chunk's):
 *
 *   keyword  BM25 over `note_chunks` (`searchChunks`);
 *   vector   cosine over `note_chunks` with the workspace's active embedder
 *            (`searchChunkVectors`: exact scan for small candidate sets, the
 *            HNSW index with an iterative scan for large ones), only while
 *            meaning search is ready; otherwise it is skipped and `vector`
 *            says why. An embedder failure skips it too: retrieval never
 *            fails because of the vector side. So does `mayEmbedQuery`
 *            saying no: the query text may carry managed content an EXTERNAL
 *            embedder may not receive (`mcp/service.ts mayEmbedQueryFor`);
 *   page lists  extra ranked doc ids an entry point already has (the web's
 *            note-level match, or the note index for pages whose chunks are
 *            not written yet). Live text only, so they are restricted to the
 *            live set, and under approvedFirst to pages with no approval.
 *
 * With `operators` (the web search, where a person types search syntax),
 * explicit operators in the query (`-word`, `-"a phrase"`, `"a phrase"`,
 * `chunk-search.ts queryOperators`) narrow the pages EVERY list is computed
 * over, before any list runs; the rest of the query ranks as a question. The
 * Ask and MCP send questions, whose quotes (a page's name, a selection) are
 * words to rank by, not filters.
 *
 * Fused by Reciprocal Rank Fusion: score = Σ 1 / ({@link RRF_K} + rank) over
 * the lists the page is in, plus an optional per-page boost. One long page
 * cannot crowd others out twice over: each passage list caps it at
 * `passagesPerPage` chunks IN SQL before its limit (so a page with 60 matching
 * sections still leaves the other pages in the first 50 chunks), and fusing
 * pages, not chunks, gives it one rank per list. Each page carries its best
 * passages (at most {@link PASSAGES_PER_PAGE}, by the same fusion over its
 * chunks) with their heading path, block id and the revision of the text they
 * were cut from. `total` counts every page a list matched, keyword matches
 * past the depth included.
 */

type Queryable = Pick<pg.Pool, "query">;
type MaybePool = Queryable & Partial<Pick<pg.Pool, "connect">>;

export const RRF_K = 60;
export const PASSAGES_PER_PAGE = 3;
export const HYBRID_MAX_PAGES = 1000;
/**
 * DISTINCT pages the keyword list reaches (k × 3, within these bounds). Each
 * page holds at most `passagesPerPage` of its chunks (capped in SQL before the
 * limit), so fetching `pages × passagesPerPage` chunks reaches at least that
 * many pages whenever they exist, however many chunks each one matches.
 */
const MIN_PAGE_DEPTH = 50;
const MAX_PAGE_DEPTH = HYBRID_MAX_PAGES;
/**
 * Pages the vector list reaches: nearest neighbours always exist, so past the
 * first hundred they only add noise (an RRF weight under 1/160) and inflate
 * `total` with pages nothing matched.
 */
const VECTOR_PAGE_DEPTH = 100;

let queryFactory: EmbedderFactory | undefined;

/**
 * The query embedder every entry point uses when none is passed (tests and
 * the eval stand in the hashed embedder here, as the worker's `factory`).
 * Undefined = the settings' own (`defaultEmbedderFactory`).
 */
export function setQueryEmbedderFactory(factory: EmbedderFactory | undefined): void {
  queryFactory = factory;
}

export type VectorState = "on" | VectorOff | "embedder_error";

export interface HybridPassage {
  chunkId: string;
  reading: ChunkReading;
  ordinal: number;
  headingPath: string;
  blockId: string | null;
  text: string;
  /** sha256 of the whole text the chunk was cut from (live: `read_note`'s revision; approved: the approval's). */
  revision: string;
  keywordRank: number | null;
  vectorRank: number | null;
}

export interface HybridPage {
  docId: string;
  /** The reading the page was searched in. */
  reading: ChunkReading;
  /** `published` = the caller may read only its approved text. */
  access: "live" | "published";
  score: number;
  keywordRank: number | null;
  vectorRank: number | null;
  passages: HybridPassage[];
}

export interface HybridResult {
  pages: HybridPage[];
  /** Pages matched before the cut to `k`. */
  total: number;
  vector: VectorState;
  strategy: VectorStrategy | null;
}

const rrf = (rank: number | null | undefined) => (rank ? 1 / (RRF_K + rank) : 0);
const chunkKey = (h: { docId: string; reading: string; chunkId: string }) => `${h.docId}\u0000${h.reading}\u0000${h.chunkId}`;

/** 1-based rank of each page by its best chunk. */
function pageRanks(hits: ChunkSearchHit[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const h of hits) if (!out.has(h.docId)) out.set(h.docId, out.size + 1);
  return out;
}

export async function hybridSearch(opts: {
  orgId: string;
  vaultId: string;
  query: string;
  /** Pages to return (≤ {@link HYBRID_MAX_PAGES}). */
  k: number;
  live: Iterable<string>;
  approved?: Iterable<string>;
  approvedFirst?: boolean;
  pageLists?: string[][];
  boost?: ReadonlyMap<string, number>;
  passagesPerPage?: number;
  /** Honor `-word`, `-"phrase"` and `"phrase"` as constraints (see the module comment). */
  operators?: boolean;
  factory?: EmbedderFactory;
  strategy?: "auto" | VectorStrategy;
  exactScanMaxDocs?: number;
  /** Tests: the vector side's index scan budget. */
  annMaxFetch?: number;
  /** Passed to the vector side: may this query's text go to an external embedder? (`searchChunkVectors`) */
  mayEmbedQuery?: (embedder: AsyncEmbedder) => Promise<QueryEmbedGrant | null>;
  db?: MaybePool;
}): Promise<HybridResult> {
  const db = opts.db ?? defaultPool;
  const k = Math.min(Math.max(0, Math.floor(opts.k)), HYBRID_MAX_PAGES);
  let approvedOnly = new Set(opts.approved ?? []);
  let live = new Set([...opts.live].filter((id) => !approvedOnly.has(id)));
  if (k === 0 || live.size + approvedOnly.size === 0 || opts.query.trim() === "") {
    return { pages: [], total: 0, vector: "disabled", strategy: null };
  }
  // Explicit operators (`-word`, `"a phrase"`) narrow the pages every list
  // is computed over; the rest of the query ranks as a question. An excluded
  // word is never a word to rank by or to embed.
  const ops = opts.operators ? queryOperators(opts.query) : { positive: opts.query, requiredAny: [], excluded: [] };
  const constrained = ops.requiredAny.length + ops.excluded.length > 0;
  if (constrained) {
    const meet = await pagesMeetingOperators({
      vaultId: opts.vaultId,
      live: [...live],
      approved: [...approvedOnly],
      approvedFirst: opts.approvedFirst === true,
      requiredAny: ops.requiredAny,
      excluded: ops.excluded,
      db,
    });
    live = new Set([...live].filter((id) => meet.has(id)));
    approvedOnly = new Set([...approvedOnly].filter((id) => meet.has(id)));
  }
  const text = ops.positive;
  // A query with no searchable word ("++", "?!", "-beta") has no meaning to
  // look up: only the caller's page lists can match it.
  const words = text === "" ? [] : await queryLexemes(text, db);
  // Each list is capped per page IN SQL before its limit, so one long page
  // holds at most `perPage` of its rows and the rest reach `pageDepth` pages.
  const perPage = Math.max(1, Math.floor(opts.passagesPerPage ?? PASSAGES_PER_PAGE));
  const pageDepth = Math.min(MAX_PAGE_DEPTH, Math.max(MIN_PAGE_DEPTH, k * 3));
  const sets = {
    vaultId: opts.vaultId,
    query: text,
    k: pageDepth * perPage,
    perPage,
    live,
    approved: approvedOnly,
    approvedFirst: opts.approvedFirst === true,
    db,
  };

  const vectorPages = Math.min(pageDepth, VECTOR_PAGE_DEPTH);
  const none = { hits: [] as ChunkSearchHit[], off: "disabled" as const, strategy: undefined };
  const [keyword, vectors] = await Promise.all([
    words.length === 0 ? { hits: [], matchedDocs: [] } : searchChunksRanked(sets),
    words.length === 0 ? none : searchChunkVectors({
      ...sets,
      k: vectorPages * perPage,
      // Distinct pages capped in SQL: each keeps up to `perPage` passages.
      maxPages: vectorPages,
      orgId: opts.orgId,
      factory: opts.factory ?? queryFactory,
      strategy: opts.strategy,
      exactScanMaxDocs: opts.exactScanMaxDocs,
      annMaxFetch: opts.annMaxFetch,
      mayEmbedQuery: opts.mayEmbedQuery,
    }).catch((err) => {
      console.warn("[search] vector side skipped:", (err as Error)?.message ?? err);
      return { hits: [] as ChunkSearchHit[], off: "embedder_error" as const, strategy: undefined };
    }),
  ]);
  const allowed = (id: string) => live.has(id) || approvedOnly.has(id);
  const kwHits = keyword.hits.filter((h) => allowed(h.docId));
  const vecHits = vectors.hits.filter((h) => allowed(h.docId));

  // Page lists are live text: only live pages, and under approvedFirst only
  // pages with no approval (an approved page is matched in its approved words).
  let lists = (opts.pageLists ?? []).map((l) => l.filter((id) => live.has(id)));
  if (opts.approvedFirst && lists.some((l) => l.length > 0)) {
    const ids = [...new Set(lists.flat())];
    const { rows } = await db.query<{ doc_id: string }>(
      "SELECT DISTINCT doc_id FROM note_approvals WHERE doc_id = ANY($1::text[])",
      [ids],
    );
    const approvedLive = new Set(rows.map((r) => r.doc_id));
    lists = lists.map((l) => l.filter((id) => !approvedLive.has(id)));
  }
  // Nothing to rank by but exclusions (`-beta`): every page left is a match.
  // Page lists are live text, so the published-only pages left join as their
  // own list, newest approval first (they already passed on approved text).
  if (constrained && words.length === 0 && approvedOnly.size > 0) {
    const { rows } = await db.query<{ doc_id: string }>(
      `SELECT doc_id FROM note_approvals WHERE doc_id = ANY($1::text[])
        GROUP BY doc_id ORDER BY max(approved_at) DESC, doc_id LIMIT $2`,
      [[...approvedOnly], HYBRID_MAX_PAGES],
    );
    lists = [...lists, rows.map((r) => r.doc_id)];
  }

  const kwPage = pageRanks(kwHits);
  const vecPage = pageRanks(vecHits);
  const listRanks = lists.map((l) => {
    const m = new Map<string, number>();
    for (const id of l) if (!m.has(id)) m.set(id, m.size + 1);
    return m;
  });

  // Passages per page, by the same fusion over its chunks.
  const kwChunk = new Map(kwHits.map((h, i) => [chunkKey(h), i + 1]));
  const vecChunk = new Map(vecHits.map((h, i) => [chunkKey(h), i + 1]));
  const byDoc = new Map<string, Map<string, ChunkSearchHit>>();
  for (const h of [...kwHits, ...vecHits]) {
    const m = byDoc.get(h.docId) ?? new Map<string, ChunkSearchHit>();
    m.set(chunkKey(h), h);
    byDoc.set(h.docId, m);
  }

  const docs = new Set<string>([...kwPage.keys(), ...vecPage.keys(), ...listRanks.flatMap((m) => [...m.keys()])]);
  const pages: HybridPage[] = [];
  for (const docId of docs) {
    const chunks = [...(byDoc.get(docId)?.values() ?? [])]
      .map((h) => {
        const key = chunkKey(h);
        return { h, kr: kwChunk.get(key) ?? null, vr: vecChunk.get(key) ?? null };
      })
      .sort((a, b) => rrf(b.kr) + rrf(b.vr) - (rrf(a.kr) + rrf(a.vr)) || a.h.ordinal - b.h.ordinal);
    const kr = kwPage.get(docId) ?? null;
    const vr = vecPage.get(docId) ?? null;
    const score = rrf(kr) + rrf(vr) + listRanks.reduce((s, m) => s + rrf(m.get(docId)), 0) + (opts.boost?.get(docId) ?? 0);
    const published = approvedOnly.has(docId);
    pages.push({
      docId,
      reading: chunks[0]?.h.reading ?? (published ? "approved" : "live"),
      access: published ? "published" : "live",
      score,
      keywordRank: kr,
      vectorRank: vr,
      passages: chunks.slice(0, perPage).map(({ h, kr, vr }) => ({
        chunkId: h.chunkId,
        reading: h.reading,
        ordinal: h.ordinal,
        headingPath: h.headingPath,
        blockId: h.blockId,
        text: h.text,
        revision: h.revision,
        keywordRank: kr,
        vectorRank: vr,
      })),
    });
  }
  pages.sort((a, b) => b.score - a.score || (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0));
  return {
    pages: pages.slice(0, k),
    // Every page any list matched, including keyword matches past the depth.
    total: new Set([...docs, ...keyword.matchedDocs.filter(allowed)]).size,
    vector: vectors.off ?? "on",
    strategy: vectors.off ? null : (vectors.strategy ?? null),
  };
}

/**
 * Pages of `docIds` with no live passages yet (never chunked: a backfill still
 * running, or a row written straight into the note index) whose note-index
 * text matches any of the query's words, best first (`ts_rank_cd`). The
 * fallback page list for them; a chunked page is ranked by its passages
 * alone. It reads `note_index`, the LIVE text, so callers pass live pages only.
 */
export async function noteTextRanks(opts: {
  vaultId: string;
  query: string;
  docIds: Iterable<string>;
  k: number;
  db?: Queryable;
}): Promise<string[]> {
  const db = opts.db ?? defaultPool;
  const ids = [...new Set(opts.docIds)];
  if (ids.length === 0 || opts.k <= 0) return [];
  const terms = await queryLexemes(opts.query, db);
  if (terms.length === 0) return [];
  const { rows } = await db.query<{ doc_id: string }>(
    `SELECT ni.doc_id
       FROM note_index ni
       JOIN notes n ON n.id = ni.doc_id AND n.vault_id = $1 AND n.deleted_at IS NULL
      WHERE ni.vault_id = $1 AND ni.doc_id = ANY($2::text[]) AND ni.search_tsv @@ $3::tsquery
        AND NOT EXISTS (SELECT 1 FROM note_chunk_state s WHERE s.doc_id = ni.doc_id AND s.reading = 'live')
      ORDER BY ts_rank_cd(ni.search_tsv, $3::tsquery, 32) DESC, ni.doc_id
      LIMIT $4`,
    [opts.vaultId, ids, terms.map((t) => `'${t}'`).join(" | "), Math.min(opts.k, HYBRID_MAX_PAGES)],
  );
  return rows.map((r) => r.doc_id);
}

/**
 * A published-only reader's name for a page: the file name it was approved
 * under, in its live folder (`publishedRelPath`, as on the knowledge base
 * routes). An approval older than `note_approvals.rel_path` has no recorded
 * name, and the live one may be an unpublished rename, so the name is read
 * off the APPROVED text instead (frontmatter `title:`, else its first `# `
 * heading, else "Untitled"); nothing of the live title or file name is used.
 */
export function publishedFace(
  liveRelPath: string,
  approvedRelPath: string | null,
  approvedContent: string | null,
): { title: string; relPath: string } {
  if (approvedRelPath) {
    const relPath = publishedRelPath(liveRelPath, approvedRelPath);
    return { title: stemOf(relPath), relPath };
  }
  const title = approvedNameOf(approvedContent ?? "");
  const slash = liveRelPath.lastIndexOf("/");
  return { title, relPath: `${slash < 0 ? "" : liveRelPath.slice(0, slash + 1)}${title}.md` };
}

function approvedNameOf(content: string): string {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content);
  const fromFm = fm ? /^title:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(fm[1])?.[1] : undefined;
  const body = fm ? content.slice(fm[0].length) : content;
  const h1 = /^#[ \t]+(.+?)[ \t#]*$/m.exec(body)?.[1];
  const name = (fromFm ?? h1 ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").trim().slice(0, 120);
  return name || "Untitled";
}

/**
 * What a result row shows for each page: a live reader sees its title and
 * path; a published-only reader sees the name it had when it was approved
 * ({@link publishedFace}), so a rename since publishing is never revealed.
 */
export async function pageFaces(
  pages: Array<Pick<HybridPage, "docId" | "access">>,
  db: Queryable = defaultPool,
): Promise<Map<string, { title: string; relPath: string }>> {
  if (pages.length === 0) return new Map();
  const { rows } = await db.query<{
    id: string;
    rel_path: string;
    live_title: string | null;
    approved_rel_path: string | null;
    approved_head: string | null;
  }>(
    `SELECT n.id, n.rel_path, coalesce(ni.title, n.title) AS live_title,
            ap.rel_path AS approved_rel_path,
            CASE WHEN ap.rel_path IS NULL THEN left(ap.content, 8000) END AS approved_head
       FROM notes n
       LEFT JOIN note_index ni ON ni.doc_id = n.id
       LEFT JOIN LATERAL (
         SELECT a.rel_path, a.content FROM note_approvals a WHERE a.doc_id = n.id ORDER BY a.id DESC LIMIT 1
       ) ap ON true
      WHERE n.id = ANY($1::text[]) AND n.deleted_at IS NULL`,
    [pages.map((p) => p.docId)],
  );
  const access = new Map(pages.map((p) => [p.docId, p.access]));
  const out = new Map<string, { title: string; relPath: string }>();
  for (const r of rows) {
    if (access.get(r.id) === "published") {
      out.set(r.id, publishedFace(r.rel_path, r.approved_rel_path, r.approved_head));
    } else {
      out.set(r.id, { title: r.live_title ?? stemOf(r.rel_path), relPath: r.rel_path });
    }
  }
  return out;
}

function stemOf(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  return base.replace(/\.[^.]+$/, "");
}
