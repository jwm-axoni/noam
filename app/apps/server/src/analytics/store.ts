import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { isDatabaseHead } from "../knowledge/database-page.js";
import { isHiddenHead, scanHeads } from "../registry/note-kinds.js";

/**
 * Page and usage analytics (migration 055).
 *
 * Two things are stored, nothing else: how many times each person opened each
 * page on each day (`page_view_days`, counted on the reads route's `open`),
 * and each person's one helpful yes/no on a page (`page_feedback`). Everything
 * else on the Activity tab and the Usage report is read off tables that
 * already exist: saved versions (edits), comments, the MCP audit log (agent
 * reads) and the Ask audit log.
 *
 * Privacy: counts are for every reader of the page; WHO viewed a page and the
 * notes left with a "no" are only for its owner and workspace admins
 * (`showNames`, decided by the caller). The workspace report is counts only,
 * and the pages it names are only pages the admin reading it can open.
 *
 * This module checks no permissions: the routes and MCP tools gate first.
 */

type Queryable = Pick<pg.Pool, "query">;

export const ANALYTICS_WINDOWS = [7, 30, 90] as const;
export type AnalyticsWindow = (typeof ANALYTICS_WINDOWS)[number];
export const FEEDBACK_NOTE_MAX = 500;
/** MCP tools whose successful call on a doc counts as an agent reading it. */
export const AGENT_READ_TOOLS = ["read_note", "read_approved_note", "list_blocks"] as const;
/** A page needs attention when at least this many said it was not helpful… */
export const NOT_HELPFUL_MIN = 3;
/** …and fewer than this share said it was. */
export const HELPFUL_RATIO_FLOOR = 0.7;
/** Pages nobody opened in this many days are listed as unread. */
export const UNREAD_DAYS = 90;

export function parseWindow(raw: unknown, fallback: AnalyticsWindow = 30): AnalyticsWindow | null {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = typeof raw === "number" ? raw : Number(raw);
  return (ANALYTICS_WINDOWS as readonly number[]).includes(n) ? (n as AnalyticsWindow) : null;
}

/** One more view of a page by a person today (UTC days). */
export async function recordPageView(
  input: { docId: string; userId: string; vaultId: string },
  db: Queryable = defaultPool,
): Promise<void> {
  await db.query(
    `INSERT INTO page_view_days (doc_id, user_id, vault_id, day, views, last_at)
     VALUES ($1, $2, $3, (now() AT TIME ZONE 'UTC')::date, 1, now())
     ON CONFLICT (doc_id, user_id, day) DO UPDATE
       SET views = page_view_days.views + CASE WHEN page_view_days.last_at < now() - interval '${VISIT_GAP_MINUTES} minutes' THEN 1 ELSE 0 END,
           last_at = now()`,
    [input.docId, input.userId, input.vaultId],
  );
}

/**
 * One view per visit: opens of the same page by the same person less than this
 * far apart are one visit (as the reads route's "since I last read it").
 */
const VISIT_GAP_MINUTES = 30;

export class FeedbackError extends Error {
  constructor(
    message: string,
    readonly code: "invalid_helpful" | "invalid_note",
  ) {
    super(message);
  }
}

/** Validate a feedback body: `helpful` true/false/null, an optional note on a "no". */
export function parseFeedback(body: unknown): { helpful: boolean | null; note: string | null } {
  const b = (body ?? {}) as { helpful?: unknown; note?: unknown };
  if (b.helpful !== true && b.helpful !== false && b.helpful !== null) {
    throw new FeedbackError("helpful must be true, false or null", "invalid_helpful");
  }
  let note: string | null = null;
  if (b.note !== undefined && b.note !== null) {
    if (typeof b.note !== "string") throw new FeedbackError("note must be text", "invalid_note");
    // eslint-disable-next-line no-control-regex
    // Control characters, bidi controls and zero-width characters are dropped:
    // the note is shown to the page's owner as written.
    const t = b.note
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "")
      .trim();
    if (t.length > FEEDBACK_NOTE_MAX) {
      throw new FeedbackError(`A note can be at most ${FEEDBACK_NOTE_MAX} characters`, "invalid_note");
    }
    note = t.length > 0 ? t : null;
  }
  // A note only goes with a "no": it says what was missing.
  if (b.helpful !== false) note = null;
  return { helpful: b.helpful as boolean | null, note };
}

/** Set, change or clear (helpful = null) a person's vote on a page. */
export async function setPageFeedback(
  input: { docId: string; userId: string; vaultId: string; helpful: boolean | null; note: string | null },
  db: Queryable = defaultPool,
): Promise<{ helpful: boolean | null }> {
  if (input.helpful === null) {
    await db.query("DELETE FROM page_feedback WHERE doc_id = $1 AND user_id = $2", [input.docId, input.userId]);
    return { helpful: null };
  }
  await db.query(
    `INSERT INTO page_feedback (doc_id, user_id, vault_id, helpful, note)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (doc_id, user_id) DO UPDATE
       SET helpful = EXCLUDED.helpful, note = EXCLUDED.note, updated_at = now()`,
    [input.docId, input.userId, input.vaultId, input.helpful, input.note],
  );
  return { helpful: input.helpful };
}

export interface ActivityEvent {
  kind: "edited" | "commented";
  name: string | null;
  at: string;
}

export interface PageActivity {
  days: AnalyticsWindow;
  views: number;
  people: number;
  /** One entry per day in the window, oldest first: `{ day: "YYYY-MM-DD", views }`. */
  daily: { day: string; views: number }[];
  helpful: { yes: number; no: number };
  myVote: boolean | null;
  /** Successful agent (MCP) reads of the page in the window. */
  agentReads: number;
  recent: ActivityEvent[];
  /** Owner and admins only; otherwise null. */
  viewers: { total: number; people: { userId: string; name: string | null; lastViewedAt: string }[] } | null;
  /** Owner and admins only; otherwise null. Newest first. */
  feedback: { name: string | null; note: string; at: string }[] | null;
}

const VIEWERS_SHOWN = 20;
const FEEDBACK_SHOWN = 10;
const RECENT_SHOWN = 6;

function iso(d: Date | string): string {
  return (d instanceof Date ? d : new Date(d)).toISOString();
}

export async function pageActivity(
  input: { docId: string; viewerId: string; days: AnalyticsWindow; showNames: boolean },
  db: Queryable = defaultPool,
): Promise<PageActivity> {
  const { docId, viewerId, days, showNames } = input;
  const [totals, daily, votes, mine, agent, edits, comments] = await Promise.all([
    db.query<{ views: string; people: string }>(
      `SELECT coalesce(sum(views), 0) AS views, count(DISTINCT user_id) AS people
         FROM page_view_days
        WHERE doc_id = $1 AND day > (now() AT TIME ZONE 'UTC')::date - $2::int`,
      [docId, days],
    ),
    db.query<{ day: string; views: string }>(
      `SELECT to_char(d.day, 'YYYY-MM-DD') AS day, coalesce(sum(v.views), 0) AS views
         FROM generate_series((now() AT TIME ZONE 'UTC')::date - ($2::int - 1), (now() AT TIME ZONE 'UTC')::date, '1 day') AS d(day)
         LEFT JOIN page_view_days v ON v.doc_id = $1 AND v.day = d.day::date
        GROUP BY d.day ORDER BY d.day`,
      [docId, days],
    ),
    db.query<{ yes: string; no: string }>(
      `SELECT count(*) FILTER (WHERE helpful) AS yes, count(*) FILTER (WHERE NOT helpful) AS no
         FROM page_feedback WHERE doc_id = $1`,
      [docId],
    ),
    db.query<{ helpful: boolean }>("SELECT helpful FROM page_feedback WHERE doc_id = $1 AND user_id = $2", [docId, viewerId]),
    db.query<{ n: string }>(
      `SELECT count(*) AS n FROM mcp_audit
        WHERE doc_id = $1 AND outcome = 'ok' AND tool = ANY($3::text[]) AND at > now() - make_interval(days => $2::int)`,
      [docId, days, AGENT_READ_TOOLS],
    ),
    db.query<{ name: string | null; at: Date }>(
      `SELECT u.name, v.created_at AS at FROM note_versions v LEFT JOIN "user" u ON u.id = v.author_id
        WHERE v.doc_id = $1 ORDER BY v.created_at DESC LIMIT ${RECENT_SHOWN}`,
      [docId],
    ),
    db.query<{ name: string | null; at: Date }>(
      `SELECT coalesce(u.name, p.display_name) AS name, c.created_at AS at
         FROM comments c
         LEFT JOIN "user" u ON u.id = c.author_user_id
         LEFT JOIN participants p ON p.id = c.author_participant_id
        WHERE c.doc_id = $1 AND c.deleted_at IS NULL ORDER BY c.created_at DESC LIMIT ${RECENT_SHOWN}`,
      [docId],
    ),
  ]);

  const recent: ActivityEvent[] = [
    ...edits.rows.map((r) => ({ kind: "edited" as const, name: r.name, at: iso(r.at) })),
    ...comments.rows.map((r) => ({ kind: "commented" as const, name: r.name, at: iso(r.at) })),
  ]
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
    .slice(0, RECENT_SHOWN);

  let viewers: PageActivity["viewers"] = null;
  let feedback: PageActivity["feedback"] = null;
  if (showNames) {
    const [people, notes] = await Promise.all([
      db.query<{ user_id: string; name: string | null; last_at: Date; total: string }>(
        `SELECT v.user_id, u.name, max(v.last_at) AS last_at, count(*) OVER () AS total
           FROM page_view_days v JOIN "user" u ON u.id = v.user_id
          WHERE v.doc_id = $1 AND v.day > (now() AT TIME ZONE 'UTC')::date - $2::int
          GROUP BY v.user_id, u.name
          ORDER BY max(v.last_at) DESC LIMIT ${VIEWERS_SHOWN}`,
        [docId, days],
      ),
      db.query<{ name: string | null; note: string; at: Date }>(
        `SELECT u.name, f.note, f.updated_at AS at FROM page_feedback f LEFT JOIN "user" u ON u.id = f.user_id
          WHERE f.doc_id = $1 AND f.note IS NOT NULL AND NOT f.helpful
          ORDER BY f.updated_at DESC LIMIT ${FEEDBACK_SHOWN}`,
        [docId],
      ),
    ]);
    viewers = {
      total: Number(people.rows[0]?.total ?? 0),
      people: people.rows.map((r) => ({ userId: r.user_id, name: r.name, lastViewedAt: iso(r.last_at) })),
    };
    feedback = notes.rows.map((r) => ({ name: r.name, note: r.note, at: iso(r.at) }));
  }

  return {
    days,
    views: Number(totals.rows[0]?.views ?? 0),
    people: Number(totals.rows[0]?.people ?? 0),
    daily: daily.rows.map((r) => ({ day: r.day, views: Number(r.views) })),
    helpful: { yes: Number(votes.rows[0]?.yes ?? 0), no: Number(votes.rows[0]?.no ?? 0) },
    myVote: mine.rows[0]?.helpful ?? null,
    agentReads: Number(agent.rows[0]?.n ?? 0),
    recent,
    viewers,
    feedback,
  };
}

export interface UsagePageRow {
  docId: string;
  vaultId: string;
  relPath: string;
  people: number;
  views: number;
  helpful: { yes: number; no: number };
}

export interface UsageReport {
  days: AnalyticsWindow;
  members: number;
  activePeople: number;
  pageViews: number;
  /** Page views in the window before this one, for the "vs last N days" line. */
  previousPageViews: number;
  pagesEdited: number;
  editors: number;
  agentReads: number;
  /** Distinct MCP credentials that read pages (agent tokens, people's assistants, service identities). */
  agents: number;
  /** Active people per day, oldest first. */
  daily: { day: string; people: number }[];
  /** Per space: the page's top-level folder (pages at the root count under the vault's name). */
  spaces: { name: string; people: number; views: number; helpful: { yes: number; no: number } }[];
  topPages: UsagePageRow[];
  needsAttention: (UsagePageRow & { reason: "not_helpful" | "unread"; notHelpful: number; lastViewedAt: string | null })[];
}

const TOP_PAGES = 10;
const ATTENTION_PAGES = 10;
const SPACES_SHOWN = 12;

/**
 * Who did anything in the workspace, per person and day, over the window:
 * opened a page, saved an edit, commented, asked, or used an MCP tool as
 * themselves. Only current members count.
 */
function activitySql(): string {
  return `
    WITH org_vaults AS (SELECT id FROM vaults WHERE organization_id = $1),
    members AS (SELECT "userId" AS user_id FROM member WHERE "organizationId" = $1),
    acts AS (
      SELECT user_id, day FROM page_view_days WHERE vault_id IN (SELECT id FROM org_vaults) AND day > (now() AT TIME ZONE 'UTC')::date - $2::int
      UNION
      SELECT author_id, (created_at AT TIME ZONE 'UTC')::date FROM note_versions
       WHERE vault_id IN (SELECT id FROM org_vaults) AND author_id IS NOT NULL AND created_at > now() - make_interval(days => $2::int)
      UNION
      SELECT c.author_user_id, (c.created_at AT TIME ZONE 'UTC')::date FROM comments c JOIN notes n ON n.id = c.doc_id
       WHERE n.vault_id IN (SELECT id FROM org_vaults) AND c.author_user_id IS NOT NULL AND c.created_at > now() - make_interval(days => $2::int)
      UNION
      SELECT user_id, (at AT TIME ZONE 'UTC')::date FROM ask_audit WHERE org_id = $1 AND at > now() - make_interval(days => $2::int)
      UNION
      SELECT user_id, (at AT TIME ZONE 'UTC')::date FROM mcp_audit WHERE organization_id = $1 AND outcome = 'ok' AND at > now() - make_interval(days => $2::int)
    )
    SELECT a.user_id, a.day FROM acts a JOIN members m ON m.user_id = a.user_id`;
}

/**
 * A page's space for the Usage report: its top-level folder, NULL at the root.
 * Every person's My notes folds into one row, so no one's name appears (the
 * report is counts only).
 */
const PERSONAL_SPACE = "\u0001personal";
const SPACE_OF = `CASE
  WHEN position('/' in n.rel_path) = 0 THEN NULL
  WHEN EXISTS (SELECT 1 FROM personal_spaces ps JOIN folders fo ON fo.id = ps.folder_id
                WHERE ps.vault_id = n.vault_id AND fo.parent_id IS NULL
                  AND lower(fo.path) = lower(split_part(n.rel_path, '/', 1))) THEN '${PERSONAL_SPACE}'
  ELSE split_part(n.rel_path, '/', 1) END`;

export async function orgUsage(
  input: { orgId: string; days: AnalyticsWindow; vaultNames: Map<string, string>; readable: Set<string> },
  db: Queryable = defaultPool,
): Promise<UsageReport> {
  const { orgId, days, vaultNames, readable } = input;
  const today = "(now() AT TIME ZONE 'UTC')::date";
  // Spaces count only pages this admin can open. The page lists also leave out
  // scaffolding (index pages, folder companions), database pages, and pages
  // inside someone's My notes, whose path would name its owner.
  const readableIds = [...readable];
  const unlisted = new Set<string>();
  await scanHeads(readableIds, "noam_kind", (id, head) => {
    if (isHiddenHead(head) || isDatabaseHead(head)) unlisted.add(id);
  });
  const listedIds = readableIds.filter((id) => !unlisted.has(id));
  const [members, active, daily, views, edits, agent, spaces, top, notHelpful, unread] = await Promise.all([
    db.query<{ n: string }>(`SELECT count(*) AS n FROM member WHERE "organizationId" = $1`, [orgId]),
    db.query<{ n: string }>(`SELECT count(DISTINCT user_id) AS n FROM (${activitySql()}) x`, [orgId, days]),
    db.query<{ day: string; people: string }>(
      `SELECT to_char(d.day, 'YYYY-MM-DD') AS day, count(DISTINCT x.user_id) AS people
         FROM generate_series(${today} - ($2::int - 1), ${today}, '1 day') AS d(day)
         LEFT JOIN (${activitySql()}) x ON x.day = d.day::date
        GROUP BY d.day ORDER BY d.day`,
      [orgId, days],
    ),
    db.query<{ cur: string; prev: string }>(
      `SELECT coalesce(sum(views) FILTER (WHERE day > ${today} - $2::int), 0) AS cur,
              coalesce(sum(views) FILTER (WHERE day <= ${today} - $2::int), 0) AS prev
         FROM page_view_days
        WHERE vault_id IN (SELECT id FROM vaults WHERE organization_id = $1) AND day > ${today} - 2 * $2::int`,
      [orgId, days],
    ),
    db.query<{ pages: string; editors: string }>(
      `SELECT count(DISTINCT doc_id) AS pages, count(DISTINCT author_id) AS editors FROM note_versions
        WHERE vault_id IN (SELECT id FROM vaults WHERE organization_id = $1) AND created_at > now() - make_interval(days => $2::int)`,
      [orgId, days],
    ),
    db.query<{ reads: string; agents: string }>(
      `SELECT count(*) AS reads, count(DISTINCT coalesce(token_id, participant_id, user_id)) AS agents FROM mcp_audit
        WHERE organization_id = $1 AND outcome = 'ok' AND doc_id IS NOT NULL AND tool = ANY($3::text[])
          AND at > now() - make_interval(days => $2::int)`,
      [orgId, days, AGENT_READ_TOOLS],
    ),
    db.query<{ vault_id: string; space: string | null; people: string; views: string; yes: string; no: string }>(
      `WITH v AS (
         SELECT n.vault_id, ${SPACE_OF} AS space,
                pv.user_id, pv.views
           FROM page_view_days pv JOIN notes n ON n.id = pv.doc_id
          WHERE pv.vault_id IN (SELECT id FROM vaults WHERE organization_id = $1) AND pv.day > ${today} - $2::int
            AND n.deleted_at IS NULL AND n.id = ANY($3::text[])
       ), f AS (
         SELECT n.vault_id, ${SPACE_OF} AS space,
                count(*) FILTER (WHERE pf.helpful) AS yes, count(*) FILTER (WHERE NOT pf.helpful) AS no
           FROM page_feedback pf JOIN notes n ON n.id = pf.doc_id
          WHERE pf.vault_id IN (SELECT id FROM vaults WHERE organization_id = $1) AND n.deleted_at IS NULL
            AND n.id = ANY($3::text[])
          GROUP BY 1, 2
       )
       SELECT v.vault_id, v.space, count(DISTINCT v.user_id) AS people, sum(v.views) AS views,
              coalesce(max(f.yes), 0) AS yes, coalesce(max(f.no), 0) AS no
         FROM v LEFT JOIN f ON f.vault_id = v.vault_id AND f.space IS NOT DISTINCT FROM v.space
        GROUP BY v.vault_id, v.space
        ORDER BY count(DISTINCT v.user_id) DESC, sum(v.views) DESC LIMIT ${SPACES_SHOWN}`,
      [orgId, days, readableIds],
    ),
    db.query<{ doc_id: string; vault_id: string; rel_path: string; people: string; views: string; yes: string; no: string }>(
      `SELECT n.id AS doc_id, n.vault_id, n.rel_path, count(DISTINCT pv.user_id) AS people, sum(pv.views) AS views,
              (SELECT count(*) FROM page_feedback f WHERE f.doc_id = n.id AND f.helpful) AS yes,
              (SELECT count(*) FROM page_feedback f WHERE f.doc_id = n.id AND NOT f.helpful) AS no
         FROM page_view_days pv JOIN notes n ON n.id = pv.doc_id
        WHERE n.id = ANY($2::text[]) AND n.deleted_at IS NULL AND pv.day > ${today} - $1::int
          AND (${SPACE_OF}) IS DISTINCT FROM '${PERSONAL_SPACE}'
        GROUP BY n.id ORDER BY count(DISTINCT pv.user_id) DESC, sum(pv.views) DESC, n.rel_path LIMIT ${TOP_PAGES}`,
      [days, listedIds],
    ),
    db.query<{ doc_id: string; vault_id: string; rel_path: string; yes: string; no: string; last_at: Date | null }>(
      `SELECT n.id AS doc_id, n.vault_id, n.rel_path,
              count(*) FILTER (WHERE f.helpful) AS yes, count(*) FILTER (WHERE NOT f.helpful) AS no,
              (SELECT max(last_at) FROM page_view_days pv WHERE pv.doc_id = n.id) AS last_at
         FROM page_feedback f JOIN notes n ON n.id = f.doc_id
        WHERE n.id = ANY($1::text[]) AND n.deleted_at IS NULL
          AND (${SPACE_OF}) IS DISTINCT FROM '${PERSONAL_SPACE}'
        GROUP BY n.id
       HAVING count(*) FILTER (WHERE NOT f.helpful) >= $2
          AND count(*) FILTER (WHERE f.helpful)::float / count(*) < $3
        ORDER BY count(*) FILTER (WHERE NOT f.helpful) DESC LIMIT ${ATTENTION_PAGES}`,
      [listedIds, NOT_HELPFUL_MIN, HELPFUL_RATIO_FLOOR],
    ),
    db.query<{ doc_id: string; vault_id: string; rel_path: string; last_at: Date | null }>(
      `SELECT n.id AS doc_id, n.vault_id, n.rel_path, (SELECT max(last_at) FROM page_view_days pv WHERE pv.doc_id = n.id) AS last_at
         FROM notes n
        WHERE n.id = ANY($1::text[]) AND n.deleted_at IS NULL
          AND n.created_at < now() - make_interval(days => $2::int)
          AND NOT EXISTS (SELECT 1 FROM page_view_days pv WHERE pv.doc_id = n.id AND pv.day > ${today} - $2::int)
          AND (${SPACE_OF}) IS DISTINCT FROM '${PERSONAL_SPACE}'
          -- Only once views have been counted that long: right after the
          -- feature ships, every older page would read as unread.
          AND (SELECT min(day) FROM page_view_days WHERE vault_id IN (SELECT id FROM vaults WHERE organization_id = $3))
              <= ${today} - $2::int
        ORDER BY n.updated_at ASC, n.rel_path LIMIT ${ATTENTION_PAGES}`,
      [listedIds, UNREAD_DAYS, orgId],
    ),
  ]);

  const cur = Number(views.rows[0]?.cur ?? 0);
  const attention: UsageReport["needsAttention"] = [
    ...notHelpful.rows.map((r) => ({
      docId: r.doc_id,
      vaultId: r.vault_id,
      relPath: r.rel_path,
      people: 0,
      views: 0,
      helpful: { yes: Number(r.yes), no: Number(r.no) },
      reason: "not_helpful" as const,
      notHelpful: Number(r.no),
      lastViewedAt: r.last_at ? iso(r.last_at) : null,
    })),
    ...unread.rows.map((r) => ({
      docId: r.doc_id,
      vaultId: r.vault_id,
      relPath: r.rel_path,
      people: 0,
      views: 0,
      helpful: { yes: 0, no: 0 },
      reason: "unread" as const,
      notHelpful: 0,
      lastViewedAt: r.last_at ? iso(r.last_at) : null,
    })),
  ].slice(0, ATTENTION_PAGES);

  return {
    days,
    members: Number(members.rows[0]?.n ?? 0),
    activePeople: Number(active.rows[0]?.n ?? 0),
    pageViews: cur,
    previousPageViews: Number(views.rows[0]?.prev ?? 0),
    pagesEdited: Number(edits.rows[0]?.pages ?? 0),
    editors: Number(edits.rows[0]?.editors ?? 0),
    agentReads: Number(agent.rows[0]?.reads ?? 0),
    agents: Number(agent.rows[0]?.agents ?? 0),
    daily: daily.rows.map((r) => ({ day: r.day, people: Number(r.people) })),
    spaces: spaces.rows.map((r) => ({
      name: r.space === PERSONAL_SPACE ? "My notes" : (r.space ?? vaultNames.get(r.vault_id) ?? "Workspace"),
      people: Number(r.people),
      views: Number(r.views),
      helpful: { yes: Number(r.yes), no: Number(r.no) },
    })),
    topPages: top.rows.map((r) => ({
      docId: r.doc_id,
      vaultId: r.vault_id,
      relPath: r.rel_path,
      people: Number(r.people),
      views: Number(r.views),
      helpful: { yes: Number(r.yes), no: Number(r.no) },
    })),
    needsAttention: attention,
  };
}
