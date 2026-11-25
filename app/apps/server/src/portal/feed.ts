import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { aiGovernance } from "../governance/ai.js";
import { revisionOf } from "../mcp/doc-writer.js";
import { userGroupIdsSql } from "../permissions/groups.js";
import { listReadableDocsInVault } from "../permissions/vault-docs.js";
import { hiddenNotesAmong } from "../registry/note-kinds.js";
import { EXCERPT_CONCURRENCY, excerptOf, mapLimit, teamOf } from "./excerpt.js";

/**
 * The Home page's "What's new" feed: ONE item per note, its most recent event
 * (approved, factory output, updated, created), newest first, over the
 * caller's READABLE set only (`listReadableDocsInVault`, computed first, per
 * vault of the org). A note outside that set never appears — not as an item,
 * a title, an excerpt or a count. Deleted notes never appear, and neither do
 * hidden kinds (folder companions, generated index pages:
 * `registry/note-kinds.ts`), dropped from the set before the page is cut.
 *
 * Excerpts:
 *   - an `approved` item's excerpt is ALWAYS cut from the approved text (the
 *     `note_approvals` row), never from a later draft;
 *   - any other item whose live text still equals the current approval is cut
 *     from the approved text too (they are the same bytes);
 *   - otherwise from the live text (the doc writer's `peekContent`), and null
 *     when the server has never received the note's content.
 * Governance (only for an org with a policy, `governance/ai.ts`): under
 * `hidden` a stale note keeps its row but loses its excerpt (`stale: true`);
 * under `approved_text_flag` a stale note with an approval is excerpted from
 * the approved text only, or not at all.
 */

type Queryable = Pick<pg.Pool, "query">;

export type FeedFilter = "everything" | "approved" | "my-teams";
export const FEED_FILTERS: readonly FeedFilter[] = ["everything", "approved", "my-teams"];
export const FEED_DEFAULT_LIMIT = 20;
export const FEED_MAX_LIMIT = 50;
export const EXCERPT_CHARS = 200;

export type FeedKind = "approved" | "updated" | "created" | "factory_output";

export interface FeedItem {
  kind: FeedKind;
  docId: string;
  vaultId: string;
  title: string;
  relPath: string;
  team: string | null;
  /**
   * The accountable HUMAN behind the event, unchanged from before migration
   * 041: `id` = their user id (an agent token's minter for an agent's edit;
   * null for a service identity, which has no user). Always `kind: "human"`;
   * `participantId` / `color` are their registry row when the event recorded
   * it. The agent itself is only ever in `agent`.
   */
  actor: {
    id: string;
    name: string | null;
    kind: "human";
    participantId: string | null;
    color: string | null;
  } | null;
  /**
   * The agent behind the event, when there is one: the agent that made the
   * create or edit (agent token or service identity), or the factory's run-as
   * agent for a `factory_output`. Null for a purely human event.
   */
  agent: { participantId: string; name: string; color: string } | null;
  at: string;
  approval: "approved" | "draft" | "none";
  excerpt: string | null;
  stale: boolean;
}

export interface FeedPage {
  items: FeedItem[];
  nextCursor: string | null;
}

export class FeedCursorError extends Error {}

interface Cursor {
  /** Event time in epoch MICROseconds, as Postgres holds it (a JS Date would drop the micros). */
  t: string;
  d: string;
}

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

const PG_BIGINT_MAX = 9223372036854775807n;
/** The cursor's `t` is bound as a Postgres bigint; anything outside it would be a 500, not a 400. */
function inBigintRange(t: string): boolean {
  const v = BigInt(t);
  return v <= PG_BIGINT_MAX && v >= -PG_BIGINT_MAX - 1n;
}

export function decodeCursor(raw: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (
      typeof c === "object" &&
      c !== null &&
      typeof (c as Cursor).t === "string" &&
      /^-?\d{1,19}$/.test((c as Cursor).t) &&
      inBigintRange((c as Cursor).t) &&
      typeof (c as Cursor).d === "string" &&
      (c as Cursor).d.length > 0 &&
      (c as Cursor).d.length <= 200
    ) {
      return { t: (c as Cursor).t, d: (c as Cursor).d };
    }
  } catch {
    // fall through
  }
  throw new FeedCursorError("Invalid cursor");
}

const stem = (relPath: string) => relPath.replace(/^.*\//, "").replace(/\.[^.]+$/, "");

/**
 * The caller's readable notes in every collection of the org. Files (non-note
 * docs) are in the readable set too; the feed's join on `notes` drops them.
 */
async function readableInOrg(userId: string, orgId: string, db: Queryable): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>("SELECT id FROM vaults WHERE organization_id = $1", [orgId]);
  const out: string[] = [];
  for (const v of rows) for (const id of await listReadableDocsInVault(userId, v.id, db)) out.push(id);
  return out;
}

/**
 * Notes under a folder (or the note itself) on which a group or department
 * the caller is in holds a view/edit grant. Intersected with the readable set
 * by the caller, so a grant that is capped away elsewhere surfaces nothing.
 */
async function teamDocs(userId: string, orgId: string, ids: string[], db: Queryable): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `WITH RECURSIVE g AS ${userGroupIdsSql("$1", "$2")},
     seed AS (
       SELECT s.resource_id AS id FROM shares s
        WHERE s.org_id = $2 AND s.resource_type = 'folder' AND s.principal_type = 'group'
          AND s.permission IN ('view', 'edit') AND s.principal_id IN (SELECT group_id FROM g)
     ),
     sub AS (
       SELECT f.id FROM folders f WHERE f.id IN (SELECT id FROM seed)
       UNION
       SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id
     )
     SELECT n.id FROM notes n
      WHERE n.id = ANY($3::text[])
        AND (n.folder_id IN (SELECT id FROM sub)
             OR n.id IN (SELECT s.resource_id FROM shares s
                          WHERE s.org_id = $2 AND s.resource_type = 'file' AND s.principal_type = 'group'
                            AND s.permission IN ('view', 'edit') AND s.principal_id IN (SELECT group_id FROM g)))`,
    [userId, orgId, ids],
  );
  return rows.map((r) => r.id);
}

interface Row {
  id: string;
  kind: FeedKind;
  at: Date;
  at_us: string;
  actor_id: string | null;
  actor_name: string | null;
  actor_exists: boolean;
  part_id: string | null;
  part_kind: "human" | "agent" | null;
  part_name: string | null;
  part_color: string | null;
  vault_id: string;
  title: string | null;
  rel_path: string;
  approval_revision: string | null;
  /** The `note_approvals` row this page was computed from (the same one behind an `approved` event). */
  approval_id: string | null;
}

/**
 * The event's actor: always the accountable HUMAN, exactly as before migration
 * 041 — the user the event row records (for an agent token that is its
 * minter; a service identity records no user, so its events have no actor).
 * The agent, if any, rides only on `agent`. `participantId` / `color` name the
 * human's own registry row when the event recorded that row.
 */
function actorOf(r: Row): FeedItem["actor"] {
  if (!r.actor_id || !r.actor_exists) return null;
  const human = r.part_id && r.part_kind === "human";
  return {
    id: r.actor_id,
    name: r.actor_name,
    kind: "human",
    participantId: human ? r.part_id : null,
    color: human ? r.part_color : null,
  };
}

export async function whatsNew(
  input: {
    userId: string;
    orgId: string;
    filter: FeedFilter;
    limit: number;
    cursor: Cursor | null;
    peekContent: (vaultId: string, docId: string) => Promise<string | null>;
  },
  db: Queryable = defaultPool,
): Promise<FeedPage> {
  let ids = await readableInOrg(input.userId, input.orgId, db);
  if (input.filter === "my-teams" && ids.length > 0) ids = await teamDocs(input.userId, input.orgId, ids, db);
  if (ids.length > 0) {
    const hidden = await hiddenNotesAmong(ids, null, db);
    if (hidden.size > 0) ids = ids.filter((id) => !hidden.has(id));
  }
  if (ids.length === 0) return { items: [], nextCursor: null };

  const approvedOnly = input.filter === "approved";
  // Event candidates per note; `best` keeps the newest (ties: approved >
  // factory_output > updated > created). A note a factory published has its
  // publication as its "creation".
  const { rows } = await db.query<Row>(
    `WITH ids AS (SELECT unnest($1::text[]) AS id),
     n AS (
       SELECT n.* FROM notes n JOIN ids ON ids.id = n.id
        JOIN vaults v ON v.id = n.vault_id AND v.organization_id = $2
       WHERE n.deleted_at IS NULL
     ),
     ap AS (
       SELECT DISTINCT ON (a.doc_id) a.id AS approval_id, a.doc_id, a.approved_at, a.approved_by, a.revision
         FROM note_approvals a JOIN n ON n.id = a.doc_id
        ORDER BY a.doc_id, a.id DESC
     ),
     fo AS (
       SELECT DISTINCT ON (rc.note_id) rc.note_id, rc.published_at, rv.reviewer_id,
              d.run_as_participant_id
         FROM factory_receipts rc
         JOIN n ON n.id = rc.note_id AND n.vault_id = rc.vault_id
         JOIN factory_reviews rv ON rv.id = rc.review_id
         JOIN factory_drafts d ON d.id = rv.draft_id
        WHERE rc.status = 'published' AND rc.published_at IS NOT NULL
        ORDER BY rc.note_id, rc.published_at DESC
     ),
     ev AS (
       SELECT ap.doc_id AS id, 'approved'::text AS kind, ap.approved_at AS at, ap.approved_by AS actor,
              NULL::text AS part, 4 AS prio FROM ap
       ${
         approvedOnly
           ? ""
           : `UNION ALL
       SELECT fo.note_id, 'factory_output', fo.published_at, fo.reviewer_id, fo.run_as_participant_id, 3 FROM fo
       UNION ALL
       SELECT n.id, 'updated', n.last_edited_at, n.last_edited_by, n.last_edited_participant, 2 FROM n
        WHERE n.last_edited_at IS NOT NULL AND n.last_edited_at > n.created_at
       UNION ALL
       SELECT n.id, 'created', n.created_at, n.created_by, n.created_participant, 1 FROM n
        WHERE NOT EXISTS (SELECT 1 FROM fo WHERE fo.note_id = n.id)`
       }
     ),
     best AS (
       SELECT DISTINCT ON (id) id, kind, at, actor, part,
              (floor(extract(epoch FROM at) * 1000000))::bigint AS at_us
         FROM ev ORDER BY id, at DESC, prio DESC
     )
     SELECT b.id, b.kind, b.at, b.at_us::text AS at_us, b.actor AS actor_id,
            u.name AS actor_name, (u.id IS NOT NULL) AS actor_exists,
            p.id AS part_id, p.kind AS part_kind, p.display_name AS part_name, p.color AS part_color,
            n.vault_id, n.title, n.rel_path, ap.revision AS approval_revision,
            ap.approval_id::text AS approval_id
       FROM best b
       JOIN n ON n.id = b.id
       LEFT JOIN ap ON ap.doc_id = b.id
       LEFT JOIN "user" u ON u.id = b.actor
       LEFT JOIN participants p ON p.id = b.part AND p.organization_id = $2
      WHERE ($3::bigint IS NULL OR (b.at_us, b.id) < ($3::bigint, $4::text))
      ORDER BY b.at_us DESC, b.id DESC
      LIMIT $5`,
    [ids, input.orgId, input.cursor?.t ?? null, input.cursor?.d ?? null, input.limit + 1],
  );

  const page = rows.slice(0, input.limit);
  const gov = page.length > 0 ? await aiGovernance(input.orgId, page.map((r) => r.id), db) : null;

  // Live text, a bounded number of doc loads at a time.
  const lives = await mapLimit(page, EXCERPT_CONCURRENCY, (r) => input.peekContent(r.vault_id, r.id));

  // Decide each item's excerpt source, then fetch every approved text needed in
  // ONE query, by the approval row id the feed query selected — never "the
  // newest approval now", which could be a different row than the item's.
  type Plan = { approval: FeedItem["approval"]; stale: boolean; source: "none" | "live" | "approved" };
  const plans = page.map((r, i): Plan => {
    const live = lives[i];
    const liveRevision = live === null ? null : revisionOf(live);
    const approval: FeedItem["approval"] = r.approval_revision
      ? liveRevision === r.approval_revision
        ? "approved"
        : "draft"
      : "none";
    const stale = gov?.isStale(r.id) ?? false;
    let source: Plan["source"];
    if (stale && gov?.mode === "hidden") source = "none";
    else if (stale && gov?.mode === "approved_text_flag") source = r.approval_id ? "approved" : "none";
    else if (r.kind === "approved" || approval === "approved") source = "approved";
    else source = live === null ? "none" : "live";
    return { approval, stale, source };
  });
  const wanted = page.filter((r, i) => plans[i].source === "approved" && r.approval_id).map((r) => r.approval_id!);
  const approvedById = new Map<string, string>();
  if (wanted.length > 0) {
    const { rows: a } = await db.query<{ id: string; content: string }>(
      "SELECT id::text AS id, content FROM note_approvals WHERE id = ANY($1::bigint[])",
      [wanted],
    );
    for (const x of a) approvedById.set(x.id, x.content);
  }

  const items = page.map((r, i): FeedItem => {
    const plan = plans[i];
    const text =
      plan.source === "live"
        ? lives[i]
        : plan.source === "approved" && r.approval_id
          ? (approvedById.get(r.approval_id) ?? null)
          : null;
    return {
      kind: r.kind,
      docId: r.id,
      vaultId: r.vault_id,
      title: r.title ?? stem(r.rel_path),
      relPath: r.rel_path,
      team: teamOf(r.rel_path),
      actor: actorOf(r),
      agent:
        r.part_id && r.part_kind === "agent"
          ? { participantId: r.part_id, name: r.part_name ?? "", color: r.part_color ?? "" }
          : null,
      at: new Date(r.at).toISOString(),
      approval: plan.approval,
      excerpt: text === null ? null : excerptOf(text, EXCERPT_CHARS),
      stale: plan.stale,
    };
  });

  const last = page[page.length - 1];
  return {
    items,
    nextCursor: rows.length > input.limit && last ? encodeCursor({ t: last.at_us, d: last.id }) : null,
  };
}
