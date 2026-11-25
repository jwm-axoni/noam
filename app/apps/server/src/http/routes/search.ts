import { createHash } from "node:crypto";
import { Hono } from "hono";
import { pool } from "../../db/pool.js";
import { revisionOf, type DocWriter } from "../../mcp/doc-writer.js";
import { EXCERPT_CONCURRENCY, excerptOf, mapLimit } from "../../portal/excerpt.js";
import { hiddenNotesAmong } from "../../registry/note-kinds.js";
import { NEEDS_REVIEW_PEEK_CAP } from "./governance.js";
import { approvalState } from "./sidebar-lists.js";
import { gate as vaultGate, TITLE_SQL } from "./vault-reads.js";

/**
 * Full-text note search for the web client:
 *
 *   GET /api/vaults/:vaultId/search?q=&cursor=&limit=   vault member
 *     → { items: [{ docId, relPath, snippet: { text, matches: [[start, end], …] },
 *                   approval, freshness }], nextCursor, total }
 *
 * Gate and readable set exactly like `/notes-list` (`vault-reads.ts gate`: 401 /
 * 404 unknown vault / 403 non-member, then `listReadableDocsInVault`), minus
 * hidden kinds (`registry/note-kinds.ts`) and deleted notes. Every match, the
 * total, every snippet and every rank is computed over that set only, so a note
 * the caller cannot read never shows up — not as a row, in the count, or as
 * snippet text.
 *
 * ONE index: the server's derived `note_index` (written by `index/indexer.ts`),
 * through its stored `search_tsv` column (migration 042: `to_tsvector('simple',
 * title || body)`). A note matches when ANY of:
 *   - its body/title matches `websearch_to_tsquery('simple', q)` (quoted
 *     phrases, `-not`, `or`; whole words, no stemming, any language);
 *   - its title or path contains `q` as a case-insensitive substring (so a
 *     half-typed word still finds a note by name);
 *   - `q` has no searchable word at all (punctuation only, e.g. `C++` → `c`
 *     still has one, but `++` has none): its body contains `q` as a substring.
 * Rank = `ts_rank_cd(…, 32)` (normalised into [0, 1)) + 1 for a title hit, or
 * 0.5 for a path-only hit (+ 0.1 for the substring fallback), bucketed to an
 * integer (×1e6) so the keyset compares exactly; ties by last edit, then id.
 *
 * `total` is exact: ordering by rank already ranks every match, so the count
 * costs nothing extra (the candidate set is the readable set, which the gate
 * has already materialised; `/notes-list` totals the same way).
 *
 * The snippet is PLAIN TEXT cut from the indexed body (frontmatter, markup and
 * code stripped as `portal/excerpt.ts` does), about {@link SNIPPET_CHARS}
 * characters around the first highlighted term; `matches` are [start, end)
 * offsets in UTF-16 code units (JS string indices) into `text`. A note that
 * matched only by title/path (or only inside its frontmatter) gets the start of
 * its body with no matches. A note with no index row yet is read through
 * `peekContent`, at most NEEDS_REVIEW_PEEK_CAP per page, like `/notes-list`.
 *
 * Governance: like `/notes-list`, this is a HUMAN read — `ai_stale_mode`
 * (approved_text_flag / hidden) governs AI reads only (`governance/ai.ts`), so
 * snippets are cut from the live indexed text and stale notes are listed, with
 * `freshness` saying so.
 *
 * Legacy: the semantic search that used to own this path (`graph.ts`,
 * `{ results }`, `?k=`) still answers a request that sends `k` and neither
 * `limit` nor `cursor`.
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
}

const PG_BIGINT_MAX = 9223372036854775807n;
const CURSOR_D_UNITS = 1024;
const CURSOR_RAW_CHARS = Math.ceil((CURSOR_D_UNITS * 6 + 256) / 3) * 4;

export function queryFingerprint(q: string): string {
  return createHash("sha256").update(q, "utf8").digest("hex").slice(0, 16);
}

export function encodeSearchCursor(c: SearchCursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

function isBigint(v: unknown): v is string {
  return typeof v === "string" && /^-?\d{1,19}$/.test(v) && BigInt(v) <= PG_BIGINT_MAX && BigInt(v) >= -PG_BIGINT_MAX - 1n;
}

/** Validated like `/notes-list`'s cursor: a bad one (or one from another query) is a 400, never a 500. */
export function decodeSearchCursor(raw: string, q: string): SearchCursor {
  if (raw.length <= CURSOR_RAW_CHARS) {
    try {
      const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<SearchCursor> | null;
      if (
        c &&
        typeof c === "object" &&
        c.h === queryFingerprint(q) &&
        isBigint(c.s) &&
        isBigint(c.t) &&
        typeof c.d === "string" &&
        c.d.length > 0 &&
        c.d.length <= CURSOR_D_UNITS &&
        !c.d.includes("\u0000")
      ) {
        return { h: c.h, s: c.s, t: c.t, d: c.d };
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

interface SearchRow {
  id: string | null;
  rel_path: string;
  score: string;
  at_us: string;
  freshness: string | null;
  approval_revision: string | null;
  live_revision: string | null;
  content: string | null;
  total: number;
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
        cursor = decodeSearchCursor(cursorRaw, q);
      } catch (err) {
        if (err instanceof SearchCursorError) return c.json({ error: err.message, code: "invalid_cursor" }, 400);
        throw err;
      }
    }

    let ids = g.readable;
    if (ids.length > 0) {
      const hidden = await hiddenNotesAmong(ids, g.vaultId);
      if (hidden.size > 0) ids = ids.filter((id) => !hidden.has(id));
    }
    if (ids.length === 0) return c.json({ items: [], nextCursor: null, total: 0 });

    const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    const params: unknown[] = [g.vaultId, ids, q, like, limit + 1];
    if (cursor) params.push(cursor.s, cursor.t, cursor.d);
    const keyset = cursor ? "WHERE (h.score, h.at_us, h.id) < ($6::bigint, $7::bigint, $8::text)" : "";
    const order = "h.score DESC, h.at_us DESC, h.id DESC";
    const body = `left(ni.content, ${BODY_WINDOW})`;
    const hasWords = "numnode(q.tsq) > 0";
    const { rows } = await pool.query<SearchRow>(
      `WITH q AS (SELECT websearch_to_tsquery('simple', $3) AS tsq),
       cand AS (
         SELECT n.id, n.rel_path, n.vault_id, ${TITLE_SQL} AS title,
                COALESCE(n.last_edited_at, n.updated_at) AS at
           FROM notes n
          WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
       ),
       hits AS (
         SELECT (c.id COLLATE "C") AS id, c.rel_path, c.vault_id,
                (floor(extract(epoch FROM c.at) * 1000000))::bigint AS at_us,
                round((
                  CASE WHEN ${hasWords} AND ni.search_tsv @@ q.tsq THEN ts_rank_cd(ni.search_tsv, q.tsq, 32) ELSE 0 END
                  + CASE WHEN NOT ${hasWords} AND ${body} ILIKE $4 ${LIKE_ESCAPE} THEN 0.1 ELSE 0 END
                  + CASE WHEN c.title ILIKE $4 ${LIKE_ESCAPE} THEN 1
                         WHEN c.rel_path ILIKE $4 ${LIKE_ESCAPE} THEN 0.5 ELSE 0 END
                )::numeric * 1000000)::bigint AS score
           FROM cand c CROSS JOIN q
           LEFT JOIN note_index ni ON ni.doc_id = c.id AND ni.vault_id = c.vault_id
          WHERE (${hasWords} AND ni.search_tsv @@ q.tsq)
             OR (NOT ${hasWords} AND ${body} ILIKE $4 ${LIKE_ESCAPE})
             OR c.title ILIKE $4 ${LIKE_ESCAPE}
             OR c.rel_path ILIKE $4 ${LIKE_ESCAPE}
       ),
       page AS (
         SELECT h.* FROM hits h ${keyset} ORDER BY ${order} LIMIT $5
       )
       SELECT t.total, p.id, p.rel_path, p.score::text AS score, p.at_us::text AS at_us,
              CASE WHEN pol.org_id IS NOT NULL THEN f.state END AS freshness,
              ap.revision AS approval_revision,
              ks.source_revision AS live_revision,
              ${body} AS content
         FROM (SELECT count(*)::int AS total FROM hits) t
         LEFT JOIN page p ON true
         LEFT JOIN vaults v ON v.id = p.vault_id
         LEFT JOIN governance_policies pol ON pol.org_id = v.organization_id
         LEFT JOIN note_freshness f ON f.doc_id = p.id
         LEFT JOIN note_knowledge_state ks ON ks.doc_id = p.id
         LEFT JOIN note_index ni ON ni.doc_id = p.id AND ni.vault_id = p.vault_id
         LEFT JOIN LATERAL (
           SELECT a.revision FROM note_approvals a WHERE a.doc_id = p.id ORDER BY a.id DESC LIMIT 1
         ) ap ON true
        ORDER BY p.score DESC, p.at_us DESC, p.id DESC`,
      params,
    );
    // One row carries the total even when the page is empty (a cursor past the end).
    const total = rows[0]?.total ?? 0;
    const hits = rows.filter((r): r is SearchRow & { id: string } => r.id !== null);
    const page = hits.slice(0, limit);

    // Un-indexed notes (they can only have matched by title/path): snippet and
    // live revision from their CRDT, capped per page like /notes-list.
    const toPeek = page.filter((r) => r.content === null).slice(0, NEEDS_REVIEW_PEEK_CAP);
    const lives = await mapLimit(toPeek, EXCERPT_CONCURRENCY, (r) => deps.docWriter.peekContent(g.vaultId, r.id));
    const peeked = new Map(toPeek.map((r, i) => [r.id, lives[i]]));

    const items = page.map((r) => {
      const peek = peeked.get(r.id) ?? null;
      const text = r.content ?? (peek === null ? null : peek.slice(0, BODY_WINDOW));
      const liveRevision = r.live_revision ?? (peek === null ? null : revisionOf(peek));
      return {
        docId: r.id,
        relPath: r.rel_path,
        snippet: buildSnippet(text === null ? "" : plainTextOf(text), q),
        approval: approvalState(r.approval_revision, liveRevision),
        freshness: r.freshness,
      };
    });
    const last = page.at(-1);
    const nextCursor =
      hits.length > limit && last
        ? encodeSearchCursor({ h: queryFingerprint(q), s: last.score, t: last.at_us, d: last.id })
        : null;
    return c.json({ items, nextCursor, total });

  });

  return routes;
}
