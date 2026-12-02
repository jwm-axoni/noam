import { createHash } from "node:crypto";
import { Hono } from "hono";
import { pool } from "../../db/pool.js";
import { HYBRID_MAX_PAGES, hybridSearch, publishedFace } from "../../index/hybrid-search.js";
import { cursorBind, openCursor, sealCursor } from "../../knowledge/query.js";
import { listPublishedReadableDocsInVault } from "../../permissions/vault-docs.js";
import { revisionOf, type DocWriter } from "../../mcp/doc-writer.js";
import { EXCERPT_CONCURRENCY, excerptOf, mapLimit } from "../../portal/excerpt.js";
import { hiddenNotesAmong, hiddenPublishedAmong } from "../../registry/note-kinds.js";
import { NEEDS_REVIEW_PEEK_CAP } from "./governance.js";
import { approvalState } from "./sidebar-lists.js";
import { gate as vaultGate, TITLE_SQL } from "./vault-reads.js";

/**
 * Note search for the web client:
 *
 *   GET /api/vaults/:vaultId/search?q=&cursor=&limit=   vault member
 *     → { items: [{ docId, relPath, snippet: { text, matches: [[start, end], …] },
 *                   approval, freshness, passage: { headingPath, blockId, reading } | null }],
 *         nextCursor, total }
 *
 * Gate and readable set exactly like `/notes-list` (`vault-reads.ts gate`: 401 /
 * 404 unknown vault / 403 non-member, then `listReadableDocsInVault`), plus the
 * pages the caller may read only as PUBLISHED (`listPublishedReadableDocsInVault`
 * minus that set: knowledge base pages for a published-only reader), minus
 * hidden kinds (`registry/note-kinds.ts`) and deleted notes. Every match, the
 * total, every snippet and every rank is computed over those sets only, so a
 * note the caller cannot read never shows up — not as a row, in the count, or
 * as snippet text.
 *
 * Ranking is the shared hybrid retrieval (`index/hybrid-search.ts`, issue
 * #202), fusing, by Reciprocal Rank Fusion, one rank per page from:
 *   - keyword passages: BM25 over `note_chunks`;
 *   - meaning passages: vector similarity over `note_chunks`, when the
 *     workspace's meaning search is ready (else skipped, never an error);
 *   - the note-level match over LIVE pages, on the derived `note_index`
 *     (`search_tsv`, migration 042): `websearch_to_tsquery('simple', q)`
 *     (quoted phrases, `-not`, `or`; whole words), OR a title/path substring
 *     (a half-typed word finds a note by name), OR, when `q` has no searchable
 *     word at all (`++`), a body substring.
 * Quoted phrases and `-exclusions` hold for the passage lists too: the
 * hybrid search narrows every list to the pages that meet them.
 * A title hit adds 1 and a path hit 0.5, so it ranks first as before. Live
 * pages are searched in their live words (this is a HUMAN read, like
 * `/notes-list`: `ai_stale_mode` governs AI reads only, so snippets come from
 * the live text and stale notes are listed, with `freshness` saying so).
 * Published-only pages are searched ONLY through their current approval's
 * passages and shown with their approved text and approved name, approval
 * `approved` and no freshness: nothing of the draft reaches that reader.
 *
 * `total` counts every page any list matched. Ties order by last edit, then
 * id; the keyset cursor is over that fused order (score bucket ×1e9, last
 * edit, id) and reaches the first {@link HYBRID_MAX_PAGES} pages.
 *
 * The snippet is PLAIN TEXT cut from the page's text (frontmatter, markup and
 * code stripped as `portal/excerpt.ts` does), about {@link SNIPPET_CHARS}
 * characters around the first highlighted term; `matches` are [start, end)
 * offsets in UTF-16 code units (JS string indices) into `text`. A note that
 * matched only by title/path, meaning or frontmatter gets the start of its
 * body with no matches. A live note with no index row yet is read through
 * `peekContent`, at most NEEDS_REVIEW_PEEK_CAP per page, like `/notes-list`.
 * `passage` names the best matching passage, when one matched.
 *
 * Legacy: the search that used to own this path (`graph.ts`, `{ results }`,
 * `?k=`) still answers a request that sends `k` and neither `limit` nor
 * `cursor`, over the same hybrid ranking.
 */

export const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 50;
export const SEARCH_MAX_QUERY = 200;
export const SNIPPET_CHARS = 180;
/** Body window searched, ranked and snippeted (matches migration 042's `left(content, 100000)`). */
const BODY_WINDOW = 100_000;

export class SearchCursorError extends Error {}

interface SearchCursor {
  /** Fingerprint of the query, so a cursor cannot page a different query. */
  h: string;
  /** Integer rank bucket. */
  s: string;
  /** Last edit, epoch microseconds. */
  t: string;
  d: string;
  /**
   * The moment the first page's ranking signals were judged at (epoch ms):
   * every later page is scored at the same moment, so recency's decay between
   * requests cannot drop a row below its own cursor and show it twice.
   */
  n?: string;
  /**
   * A hash of every ranked row (id, score bucket, time) as page one cut them:
   * a later page whose ranking differs (a vote, a view, an edit, a delete) is
   * refused, never shown with a row repeated or skipped.
   */
  r?: string;
  /**
   * "1" = before every row: a first page that showed nothing. An explicit
   * marker, since any string `d` could hold is also a possible note id.
   */
  b?: "1";
}

const PG_BIGINT_MAX = 9223372036854775807n;
const CURSOR_D_UNITS = 1024;
const CURSOR_RAW_CHARS = Math.ceil((CURSOR_D_UNITS * 6 + 256) / 3) * 4;
/** The "." and the base64url HMAC-SHA256 a sealed cursor ends with. */
const CURSOR_MAC_CHARS = 1 + 43;

export function queryFingerprint(q: string): string {
  return createHash("sha256").update(q, "utf8").digest("hex").slice(0, 16);
}

/**
 * Signed (`sealCursor`, the `query_knowledge` scheme) for this person and
 * vault, so a client cannot pick its position or its judged-at time, nor
 * replay it as someone else.
 */
export function encodeSearchCursor(c: SearchCursor, userId: string, vaultId: string): string {
  return sealCursor(c, cursorBind(userId, vaultId));
}

/**
 * The ranking a cursor holds still: the ORDER of the ranked rows (their ids,
 * in order), never their scores, so a view or vote that moves a score but no
 * row keeps the cursor good.
 */
export function rankHashOf(rows: ReadonlyArray<{ d: string }>): string {
  // JSON, so ids holding any separator cannot run together: ["a", "b\nc"] is not ["a\nb", "c"].
  return createHash("sha256").update(JSON.stringify(rows.map((r) => r.d)), "utf8").digest("base64url").slice(0, 32);
}

function isBigint(v: unknown): v is string {
  return typeof v === "string" && /^-?\d{1,19}$/.test(v) && BigInt(v) <= PG_BIGINT_MAX && BigInt(v) >= -PG_BIGINT_MAX - 1n;
}

/** Validated like `/notes-list`'s cursor: a bad one (or one from another query) is a 400, never a 500. */
export function decodeSearchCursor(raw: string, q: string, userId: string, vaultId: string): SearchCursor {
  if (raw.length <= CURSOR_RAW_CHARS + CURSOR_MAC_CHARS) {
    try {
      const c = openCursor(raw, cursorBind(userId, vaultId), CURSOR_RAW_CHARS + CURSOR_MAC_CHARS) as Partial<SearchCursor> | null;
      if (
        c &&
        typeof c === "object" &&
        c.h === queryFingerprint(q) &&
        isBigint(c.s) &&
        isBigint(c.t) &&
        typeof c.d === "string" &&
        c.d.length > 0 &&
        c.d.length <= CURSOR_D_UNITS &&
        !c.d.includes("\u0000") &&
        (c.n === undefined || (typeof c.n === "string" && /^\d{1,15}$/.test(c.n))) &&
        (c.r === undefined || (typeof c.r === "string" && /^[A-Za-z0-9_-]{32}$/.test(c.r))) &&
        (c.b === undefined || c.b === "1")
      ) {
        return {
          h: c.h,
          s: c.s,
          t: c.t,
          d: c.d,
          ...(c.n !== undefined ? { n: c.n } : {}),
          ...(c.r !== undefined ? { r: c.r } : {}),
          ...(c.b !== undefined ? { b: c.b } : {}),
        };
      }
    } catch {
      // fall through
    }
  }
  throw new SearchCursorError("Invalid cursor");
}

// ── snippets (pure) ─────────────────────────────────────────────────────────

export interface Snippet {
  text: string;
  matches: Array<[number, number]>;
}

const WORD = /[\p{L}\p{N}]+/gu;

/**
 * What to highlight for `q`: its words (websearch syntax: negated `-terms`
 * dropped, a bare `or` between words is the operator), matched as whole words
 * like the 'simple' parser; with no word at all, `q` itself as a substring.
 */
export function highlightTerms(q: string): { terms: string[]; whole: boolean } {
  const positive = q.replace(/(^|\s)-("[^"]*"?|\S+)/g, " ");
  const words = positive.match(WORD) ?? [];
  const kept = words.length > 1 ? words.filter((w) => w.toLowerCase() !== "or") : words;
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const w of kept) {
    const k = w.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      terms.push(w);
    }
  }
  if (terms.length > 0) return { terms, whole: true };
  const raw = q.trim();
  return { terms: raw ? [raw] : [], whole: false };
}

function termRegex(term: string, whole: boolean): RegExp {
  const esc = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(whole ? `(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])` : esc, "giu");
}

/**
 * ~`max` characters of `plain` around the first occurrence of any term, cut at
 * spaces where possible, with "…" where text was cut, and every occurrence of
 * every term inside it as sorted, merged [start, end) offsets.
 */
const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;

export function buildSnippet(plain: string, q: string, max: number = SNIPPET_CHARS): Snippet {
  if (plain.length === 0) return { text: "", matches: [] };
  const { terms, whole } = highlightTerms(q);
  const regexes = terms.map((t) => termRegex(t, whole));
  let first = -1;
  for (const re of regexes) {
    re.lastIndex = 0;
    const m = re.exec(plain);
    if (m && (first === -1 || m.index < first)) first = m.index;
  }
  let start = 0;
  if (first > 0) {
    start = Math.max(0, first - Math.floor(max / 3));
    if (start > 0) {
      const space = plain.indexOf(" ", start);
      if (space !== -1 && space < first) start = space + 1;
    }
  }
  // Never cut through a surrogate pair (emoji, rare CJK): a lone half is not text.
  if (start > 0 && isLowSurrogate(plain.charCodeAt(start))) start++;
  let end = Math.min(plain.length, start + max);
  if (end < plain.length) {
    const space = plain.lastIndexOf(" ", end);
    if (space > start && space > first) end = space;
  }
  if (end < plain.length && end > start && isHighSurrogate(plain.charCodeAt(end - 1))) end--;
  const body = plain.slice(start, end).trim();
  const lead = start > 0 ? "…" : "";
  const text = `${lead}${body}${end < plain.length ? "…" : ""}`;
  const found: Array<[number, number]> = [];
  for (const re of regexes) {
    re.lastIndex = 0;
    for (let m = re.exec(body); m; m = re.exec(body)) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      found.push([lead.length + m.index, lead.length + m.index + m[0].length]);
    }
  }
  found.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const matches: Array<[number, number]> = [];
  for (const r of found) {
    const prev = matches.at(-1);
    if (prev && r[0] <= prev[1]) prev[1] = Math.max(prev[1], r[1]);
    else matches.push([r[0], r[1]]);
  }
  return { text, matches };
}

/** Plain text of a note's markdown, frontmatter and markup stripped (never truncated). */
export function plainTextOf(markdown: string): string {
  return excerptOf(markdown, Number.MAX_SAFE_INTEGER) ?? "";
}

// ── route ───────────────────────────────────────────────────────────────────

export interface SearchDeps {
  docWriter: Pick<DocWriter, "peekContent">;
}

interface MatchRow {
  id: string;
  rank: number;
  name: string;
}

interface DetailRow {
  id: string;
  rel_path: string;
  freshness: string | null;
  approval_revision: string | null;
  approved_content: string | null;
  approved_rel_path: string | null;
  live_revision: string | null;
  content: string | null;
}

const LIKE_ESCAPE = `ESCAPE '\\'`;

export function createSearchRoutes(deps: SearchDeps): Hono {
  const routes = new Hono();

  routes.get("/vaults/:vaultId/search", async (c, next) => {
    // The legacy semantic search (graph.ts) keeps its `?k=` callers.
    if (c.req.query("k") !== undefined && c.req.query("limit") === undefined && c.req.query("cursor") === undefined) {
      return next();
    }
    const g = await vaultGate(c);
    if (!g.ok) return g.res;

    const q = (c.req.query("q") ?? "").trim();
    if (q === "") return c.json({ error: "q is required", code: "query_required" }, 400);
    if (q.length > SEARCH_MAX_QUERY || q.includes("\u0000")) {
      return c.json(
        { error: `q must be at most ${SEARCH_MAX_QUERY} characters and contain no NUL character`, code: "invalid_query" },
        400,
      );
    }
    const limitRaw = c.req.query("limit");
    let limit = SEARCH_DEFAULT_LIMIT;
    if (limitRaw !== undefined && limitRaw !== "") {
      if (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > SEARCH_MAX_LIMIT) {
        return c.json({ error: `limit must be an integer from 1 to ${SEARCH_MAX_LIMIT}`, code: "invalid_limit" }, 400);
      }
      limit = Number(limitRaw);
    }
    const cursorRaw = c.req.query("cursor");
    let cursor: SearchCursor | null = null;
    if (cursorRaw) {
      try {
        cursor = decodeSearchCursor(cursorRaw, q, g.userId, g.vaultId);
      } catch (err) {
        if (err instanceof SearchCursorError) return c.json({ error: err.message, code: "invalid_cursor" }, 400);
        throw err;
      }
    }

    // Every page of one search is ranked as of its first page.
    const now = cursor?.n !== undefined ? Number(cursor.n) : Date.now();

    let ids = g.readable;
    const liveSet = new Set(ids);
    let published = [...(await listPublishedReadableDocsInVault(g.userId, g.vaultId))].filter((id) => !liveSet.has(id));
    // Hidden kinds: a live page's kind from its live text, a published-only
    // page's from its approved text (a draft adding `noam_kind` changes nothing
    // for that reader until it is approved).
    if (ids.length > 0) {
      const hidden = await hiddenNotesAmong(ids, g.vaultId);
      if (hidden.size > 0) ids = ids.filter((id) => !hidden.has(id));
    }
    if (published.length > 0) {
      const hidden = await hiddenPublishedAmong(published, g.vaultId);
      if (hidden.size > 0) published = published.filter((id) => !hidden.has(id));
    }
    if (ids.length + published.length === 0) return c.json({ items: [], nextCursor: null, total: 0 });

    // 1. The note-level match over LIVE pages (note_index is live text):
    //    words, title/path substring, the substring fallback. Every match,
    //    ranked; `name` = the title/path bonus.
    const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    const body = `left(ni.content, ${BODY_WINDOW})`;
    const hasWords = "numnode(q.tsq) > 0";
    const { rows: matched } = ids.length === 0 ? { rows: [] as MatchRow[] } : await pool.query<MatchRow>(
      `WITH q AS (SELECT websearch_to_tsquery('simple', $3) AS tsq),
       cand AS (
         SELECT n.id, n.rel_path, n.vault_id, ${TITLE_SQL} AS title,
                COALESCE(n.last_edited_at, n.updated_at) AS at
           FROM notes n
          WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
       )
       SELECT (c.id COLLATE "C") AS id,
              CASE WHEN ${hasWords} AND ni.search_tsv @@ q.tsq THEN ts_rank_cd(ni.search_tsv, q.tsq, 32) ELSE 0 END
                + CASE WHEN NOT ${hasWords} AND ${body} ILIKE $4 ${LIKE_ESCAPE} THEN 0.1 ELSE 0 END AS rank,
              CASE WHEN c.title ILIKE $4 ${LIKE_ESCAPE} THEN 1
                   WHEN c.rel_path ILIKE $4 ${LIKE_ESCAPE} THEN 0.5 ELSE 0 END AS name
         FROM cand c CROSS JOIN q
         LEFT JOIN note_index ni ON ni.doc_id = c.id AND ni.vault_id = c.vault_id
        WHERE (${hasWords} AND ni.search_tsv @@ q.tsq)
           OR (NOT ${hasWords} AND ${body} ILIKE $4 ${LIKE_ESCAPE})
           OR c.title ILIKE $4 ${LIKE_ESCAPE}
           OR c.rel_path ILIKE $4 ${LIKE_ESCAPE}
        ORDER BY 2 DESC, c.at DESC, c.id DESC`,
      [g.vaultId, ids, q, like],
    );

    // 2. Hybrid passages (keyword + vector over note_chunks), live pages in
    //    their live words, published-only pages in their approved words, fused
    //    with the note-level list; a title (path) hit ranks first, as before.
    const result = await hybridSearch({
      orgId: g.orgId,
      vaultId: g.vaultId,
      query: q,
      k: HYBRID_MAX_PAGES,
      live: ids,
      approved: published,
      pageLists: [matched.map((m) => m.id)],
      // A row shows its best passage only: one per page reaches 1000 pages.
      passagesPerPage: 1,
      // A person typed this: `-word` and `"a phrase"` hold for passages too.
      operators: true,
      graph: true,
      signals: true,
      now,
      boost: new Map(matched.filter((m) => Number(m.name) > 0).map((m) => [m.id, Number(m.name)])),
    });
    const ranked = result.pages;
    const total = result.total;
    if (ranked.length === 0) return c.json({ items: [], nextCursor: null, total });

    // 3. Keyset over the fused order: (score bucket, last edit, id), all desc.
    //    A published-only page's "last edit" is its current approval's time:
    //    its live edit time would tell that reader an unpublished draft moved.
    const publishedIds = ranked.filter((p) => p.access === "published").map((p) => p.docId);
    const { rows: times } = await pool.query<{ id: string; at_us: string }>(
      `SELECT n.id,
              (floor(extract(epoch FROM
                 CASE WHEN n.id = ANY($2::text[])
                      THEN (SELECT a.approved_at FROM note_approvals a WHERE a.doc_id = n.id ORDER BY a.id DESC LIMIT 1)
                      ELSE COALESCE(n.last_edited_at, n.updated_at) END) * 1000000))::bigint::text AS at_us
         FROM notes n WHERE n.id = ANY($1::text[]) AND n.deleted_at IS NULL`,
      [ranked.map((p) => p.docId), publishedIds],
    );
    const atOf = new Map(times.map((t) => [t.id, t.at_us]));
    const keyed = ranked
      .filter((p) => atOf.has(p.docId))
      .map((p) => ({ page: p, s: BigInt(Math.round(p.score * 1e9)), t: BigInt(atOf.get(p.docId)!), d: p.docId }))
      .sort((x, y) => (x.s !== y.s ? (x.s > y.s ? -1 : 1) : x.t !== y.t ? (x.t > y.t ? -1 : 1) : x.d > y.d ? -1 : x.d < y.d ? 1 : 0));
    // A later page must see the order page one cut, row for row.
    if (cursor && cursor.r !== rankHashOf(keyed)) {
      return c.json({ error: "The results changed since the first page; search again", code: "invalid_cursor" }, 400);
    }
    // Same order, so the next page starts right after the cursor's row by
    // POSITION: its score may have moved (a view), its place has not. The
    // keyset below is only for a cursor that names no row of this list; a
    // start-of-results cursor (`b`) starts at the top.
    const cursorAt = cursor && !cursor.b ? keyed.findIndex((r) => r.d === cursor.d) : -1;
    const after = cursorAt >= 0
      ? keyed.slice(cursorAt + 1)
      : cursor && !cursor.b
      ? keyed.filter((r) => {
          const cs = BigInt(cursor.s);
          const ct = BigInt(cursor.t);
          return r.s < cs || (r.s === cs && (r.t < ct || (r.t === ct && r.d < cursor.d)));
        })
      : keyed;
    const page = after.slice(0, limit);
    if (page.length === 0) return c.json({ items: [], nextCursor: null, total });

    // 4. What each row shows: live pages from the indexed live text, published-
    //    only pages from their approved text and approved name, never the draft.
    const pageIds = page.map((r) => r.d);
    const { rows: details } = await pool.query<DetailRow>(
      `SELECT n.id, n.rel_path,
              CASE WHEN pol.org_id IS NOT NULL THEN f.state END AS freshness,
              ap.revision AS approval_revision, ap.content AS approved_content, ap.rel_path AS approved_rel_path,
              ks.source_revision AS live_revision,
              left(ni.content, ${BODY_WINDOW}) AS content
         FROM notes n
         JOIN vaults v ON v.id = n.vault_id
         LEFT JOIN governance_policies pol ON pol.org_id = v.organization_id
         LEFT JOIN note_freshness f ON f.doc_id = n.id
         LEFT JOIN note_knowledge_state ks ON ks.doc_id = n.id
         LEFT JOIN note_index ni ON ni.doc_id = n.id AND ni.vault_id = n.vault_id
         LEFT JOIN LATERAL (
           SELECT a.revision, a.content, a.rel_path FROM note_approvals a WHERE a.doc_id = n.id ORDER BY a.id DESC LIMIT 1
         ) ap ON true
        WHERE n.id = ANY($1::text[]) AND n.deleted_at IS NULL`,
      [pageIds],
    );
    const detail = new Map(details.map((r) => [r.id, r]));

    // Un-indexed live notes (they can only have matched by title/path or a
    // passage): snippet and live revision from their CRDT, capped per page.
    const toPeek = page
      .filter((r) => r.page.access === "live" && detail.get(r.d)?.content == null)
      .slice(0, NEEDS_REVIEW_PEEK_CAP);
    const lives = await mapLimit(toPeek, EXCERPT_CONCURRENCY, (r) => deps.docWriter.peekContent(g.vaultId, r.d));
    const peeked = new Map(toPeek.map((r, i) => [r.d, lives[i]]));

    const items = page.flatMap(({ page: p, d }) => {
      const r = detail.get(d);
      if (!r) return [];
      const best = p.passages[0];
      const passage = best ? { headingPath: best.headingPath, blockId: best.blockId, reading: best.reading } : null;
      if (p.access === "published") {
        return [
          {
            docId: d,
            relPath: publishedFace(r.rel_path, r.approved_rel_path, r.approved_content).relPath,
            snippet: buildSnippet(plainTextOf((r.approved_content ?? "").slice(0, BODY_WINDOW)), q),
            approval: "approved" as const,
            // Freshness describes the draft, which this reader cannot see.
            freshness: null,
            passage,
          },
        ];
      }
      const peek = peeked.get(d) ?? null;
      const text = r.content ?? (peek === null ? null : peek.slice(0, BODY_WINDOW));
      const liveRevision = r.live_revision ?? (peek === null ? null : revisionOf(peek));
      return [
        {
          docId: d,
          relPath: r.rel_path,
          snippet: buildSnippet(text === null ? "" : plainTextOf(text), q),
          approval: approvalState(r.approval_revision, liveRevision),
          freshness: r.freshness,
          passage,
        },
      ];
    });
    // The next page starts after the last row SHOWN: a row that went between
    // the time and detail queries is not named, and the ranking the next
    // page must match is the one without it.
    const shown = new Set(items.map((i) => i.docId));
    const dropped = new Set(page.filter((r) => !shown.has(r.d)).map((r) => r.d));
    const last = [...page].reverse().find((r) => shown.has(r.d));
    const at: Pick<SearchCursor, "s" | "t" | "d" | "b"> = last
      ? { s: last.s.toString(), t: last.t.toString(), d: last.d }
      : cursor
        ? { s: cursor.s, t: cursor.t, d: cursor.d, ...(cursor.b ? { b: cursor.b } : {}) }
        : // Nothing shown on a first page: start before every row (`b`; `d` is unused then).
          { s: PG_BIGINT_MAX.toString(), t: "0", d: "-", b: "1" };
    const nextCursor =
      after.length > limit
        ? encodeSearchCursor(
            { h: queryFingerprint(q), ...at, n: String(now), r: rankHashOf(keyed.filter((r) => !dropped.has(r.d))) },
            g.userId,
            g.vaultId,
          )
        : null;
    return c.json({ items, nextCursor, total });
  });

  return routes;
}
