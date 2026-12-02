import type pg from "pg";
import { linkKey } from "./graph-expansion.js";

/**
 * Ranking signals (issue #203): small, capped adjustments applied AFTER
 * relevance, to pages a search already retrieved. Relevance decides first: a
 * page nothing matched is never retrieved because of a signal, and every
 * signal together moves a page's score by at most {@link SIGNAL_CAP} of itself
 * (a multiplier in [1 − cap, 1 + cap]), so it reorders near-ties only.
 *
 * Each signal is a value in [−1, 1] per page, weighted ({@link SignalWeights}):
 *
 *   verified   +1 when the text the caller is SERVED is approved and the
 *              governance sweep does not flag the page: an approved reading,
 *              or a live reading whose text is the current approval. A
 *              published-only page is +1 (it is only ever served approved).
 *   stale      −1 when the sweep says stale or overdue (only in an org with a
 *              policy), the label the result already carries. Never for a
 *              published-only page: its freshness describes the draft, which
 *              that reader cannot see.
 *   feedback   workspace-wide helpful votes: (yes − no) / (yes + no + 3); a
 *              "no" weighs fully, a "yes" half (a small boost, a real penalty).
 *   usage      workspace-wide views over 180 days, each day decayed by
 *              e^(−age/90), log-scaled and capped at 1 (100 decayed views).
 *   structure  incoming links and typed relationships FROM PAGES THE CALLER
 *              READS LIVE (`note_links` / `note_relationships` are the live
 *              text's), matched by the name the caller sees the page by,
 *              log-scaled and capped at 1 (20 pages).
 *   recency    only for a time-oriented query ({@link isTimeQuery}):
 *              e^(−age/30) of the page's last edit, or for a published-only
 *              reading its current approval's time (the draft's edits are
 *              not that reader's to see).
 *
 * Aggregates only, never one person's history, and every read is keyed by
 * the candidate pages, which are already in the caller's readable set.
 * Agents get the same ranking as people.
 */

type Queryable = Pick<pg.Pool, "query">;

export interface SignalWeights {
  verified: number;
  stale: number;
  feedback: number;
  usage: number;
  structure: number;
  recency: number;
}

/**
 * Total adjustment cap, as a share of the page's relevance score. Two pages a
 * list ranks side by side near the top differ by more than twice this (RRF:
 * 1/61 vs 1/62 is 1.6%), so the most a signal does is break a near-tie.
 */
export const SIGNAL_CAP = 0.005;

/**
 * The weights kept after the ablation in #203 (`RETRIEVAL_EVAL_ABLATION=1
 * pnpm run eval:retrieval`, every config on one seeded workspace): kept are the
 * signals that alone improved the eval or left every kind of question as it
 * was (usage: MCP MRR 0.72 → 0.74, exact 0.96 → 1.00; feedback and recency:
 * unchanged). `verified` and `structure` raised paraphrase MRR (+0.02/+0.03)
 * but cost a linked question (0.53 → 0.46), and `stale` cost paraphrase MRR
 * (0.56 → 0.55): those three are implemented, tested and weighted 0 until
 * they earn their place. A zero weight is not read.
 */
export const DEFAULT_SIGNAL_WEIGHTS: SignalWeights = {
  verified: 0,
  stale: 0,
  feedback: 0.002,
  usage: 0.002,
  structure: 0,
  recency: 0.003,
};

export const NO_SIGNALS: SignalWeights = { verified: 0, stale: 0, feedback: 0, usage: 0, structure: 0, recency: 0 };

const TIME_QUERY =
  /\b(latest|newest|recent(ly)?|most recent|this (week|month|quarter|year)|last (week|month|quarter|year)|today|yesterday|new|updated?|changed?|changes|current)\b/i;

/** A question about when, not what: only these let recency count. */
export function isTimeQuery(query: string): boolean {
  return TIME_QUERY.test(query);
}

export interface SignalPage {
  docId: string;
  access: "live" | "published";
  /** The text the search matched and the caller is served. */
  reading: "live" | "approved";
  /** The name this caller sees the page by (published-only: its approved name). */
  relPath: string;
  title: string;
}

export interface PageSignals {
  verified: number;
  stale: number;
  feedback: number;
  usage: number;
  structure: number;
  recency: number;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** The multiplier a page's signals give its score: 1 + clamp(Σ wᵢ·sᵢ, −cap, cap). */
export function signalFactor(s: PageSignals, w: SignalWeights, cap = SIGNAL_CAP): number {
  const sum = w.verified * s.verified + w.stale * s.stale + w.feedback * s.feedback + w.usage * s.usage + w.structure * s.structure + w.recency * s.recency;
  return 1 + clamp(sum, -cap, cap);
}

export async function readSignals(opts: {
  vaultId: string;
  orgId: string;
  query: string;
  pages: SignalPage[];
  /** Pages the caller reads live: the only ones whose links count toward structure. */
  live: ReadonlySet<string>;
  weights: SignalWeights;
  /** The moment usage and recency are judged at (epoch ms; default now). */
  now?: number;
  db: Queryable;
}): Promise<Map<string, PageSignals>> {
  const { db, pages, weights: w } = opts;
  const now = new Date(opts.now ?? Date.now());
  const out = new Map<string, PageSignals>(
    pages.map((p) => [p.docId, { verified: 0, stale: 0, feedback: 0, usage: 0, structure: 0, recency: 0 }]),
  );
  if (pages.length === 0) return out;
  const ids = pages.map((p) => p.docId);
  const liveIds = pages.filter((p) => p.access === "live").map((p) => p.docId);
  const publishedIds = pages.filter((p) => p.access === "published").map((p) => p.docId);
  const tasks: Array<Promise<void>> = [];

  if (w.verified !== 0 || w.stale !== 0) {
    for (const id of publishedIds) out.get(id)!.verified = 1;
    const approvedReading = new Set(pages.filter((p) => p.reading === "approved").map((p) => p.docId));
    if (liveIds.length > 0) {
      tasks.push(
        db
          .query<{ doc_id: string; approved: boolean; flagged: boolean }>(
            `SELECT n.id AS doc_id,
                    (ap.revision IS NOT NULL AND ap.revision = ks.source_revision) AS approved,
                    (pol.org_id IS NOT NULL AND f.state IN ('stale', 'overdue')) AS flagged
               FROM notes n
               LEFT JOIN note_knowledge_state ks ON ks.doc_id = n.id
               LEFT JOIN LATERAL (
                 SELECT a.revision FROM note_approvals a WHERE a.doc_id = n.id ORDER BY a.id DESC LIMIT 1
               ) ap ON true
               LEFT JOIN note_freshness f ON f.doc_id = n.id
               LEFT JOIN governance_policies pol ON pol.org_id = $2
              WHERE n.id = ANY($1::text[])`,
            [liveIds, opts.orgId],
          )
          .then(({ rows }) => {
            for (const r of rows) {
              const s = out.get(r.doc_id)!;
              s.verified = !r.flagged && (approvedReading.has(r.doc_id) || r.approved) ? 1 : 0;
              s.stale = r.flagged ? -1 : 0;
            }
          }),
      );
    }
  }

  if (w.feedback !== 0) {
    tasks.push(
      db
        .query<{ doc_id: string; yes: number; no: number }>(
          `SELECT doc_id, count(*) FILTER (WHERE helpful)::int AS yes, count(*) FILTER (WHERE NOT helpful)::int AS no
             FROM page_feedback WHERE vault_id = $1 AND doc_id = ANY($2::text[]) GROUP BY doc_id`,
          [opts.vaultId, ids],
        )
        .then(({ rows }) => {
          for (const r of rows) out.get(r.doc_id)!.feedback = (0.5 * r.yes - r.no) / (r.yes + r.no + 3);
        }),
    );
  }

  if (w.usage !== 0) {
    tasks.push(
      db
        .query<{ doc_id: string; v: number }>(
          `SELECT doc_id, sum(views * exp(-($3::timestamptz::date - day) / 90.0))::float8 AS v
             FROM page_view_days
            WHERE vault_id = $1 AND doc_id = ANY($2::text[])
              AND day > $3::timestamptz::date - 180 AND day <= $3::timestamptz::date
            GROUP BY doc_id`,
          [opts.vaultId, ids, now],
        )
        .then(({ rows }) => {
          for (const r of rows) out.get(r.doc_id)!.usage = Math.min(1, Math.log1p(r.v) / Math.log1p(100));
        }),
    );
  }

  if (w.structure !== 0 && opts.live.size > 0) {
    // Each page under the names this caller sees it by (path, file name, title).
    const names = pages.map((p) => ({
      id: p.docId,
      path: linkKey(p.relPath),
      base: linkKey((p.relPath.split("/").pop() ?? p.relPath)),
      title: linkKey(p.title),
    }));
    tasks.push(
      db
        .query<{ doc_id: string; n: number }>(
          `WITH c AS (
             SELECT * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS c(id, path, base, title)
           ), l AS (
             SELECT l.from_doc, lower(regexp_replace(trim(split_part(split_part(l.to_title, '|', 1), '#', 1)), '(\\.md)+$', '', 'i')) AS t
               FROM note_links l
              WHERE l.vault_id = $1 AND l.from_doc = ANY($6::text[])
           ), hits AS (
             SELECT c.id, l.from_doc FROM c JOIN l ON l.t IN (c.path, c.base, c.title)
                 OR regexp_replace(l.t, '^.*/', '') = c.base
             UNION
             SELECT ki.doc_id, r.from_doc FROM note_relationships r
               JOIN note_knowledge_identities ki ON ki.vault_id = $1 AND ki.document_id = r.target_document_id
              WHERE r.vault_id = $1 AND r.from_doc = ANY($6::text[]) AND ki.doc_id = ANY($2::text[])
           )
           SELECT id AS doc_id, count(DISTINCT from_doc)::int AS n FROM hits WHERE from_doc <> id GROUP BY id`,
          [
            opts.vaultId,
            names.map((n) => n.id),
            names.map((n) => n.path),
            names.map((n) => n.base),
            names.map((n) => n.title),
            [...opts.live],
          ],
        )
        .then(({ rows }) => {
          for (const r of rows) out.get(r.doc_id)!.structure = Math.min(1, Math.log1p(r.n) / Math.log1p(20));
        }),
    );
  }

  if (w.recency !== 0 && isTimeQuery(opts.query)) {
    tasks.push(
      db
        .query<{ doc_id: string; age_days: number | null }>(
          `SELECT n.id AS doc_id,
                  extract(epoch FROM $3::timestamptz - CASE WHEN n.id = ANY($2::text[])
                    THEN (SELECT a.approved_at FROM note_approvals a WHERE a.doc_id = n.id ORDER BY a.id DESC LIMIT 1)
                    ELSE COALESCE(n.last_edited_at, n.updated_at) END)::float8 / 86400 AS age_days
             FROM notes n WHERE n.id = ANY($1::text[])`,
          [ids, publishedIds, now],
        )
        .then(({ rows }) => {
          for (const r of rows) if (r.age_days !== null) out.get(r.doc_id)!.recency = Math.exp(-Math.max(0, r.age_days) / 30);
        }),
    );
  }

  await Promise.all(tasks);
  return out;
}
