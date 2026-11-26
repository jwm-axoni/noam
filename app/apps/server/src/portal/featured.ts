import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { aiGovernance } from "../governance/ai.js";
import { revisionOf } from "../mcp/doc-writer.js";
import { noteCover, type NoteCover } from "../render/presentation.js";
import { EXCERPT_CONCURRENCY, excerptOf, mapLimit, teamOf } from "./excerpt.js";

/**
 * Home's Featured cards (migration 049): the pages an owner/admin put on Home,
 * resolved FOR THE READER on every GET. A page the reader cannot open (no
 * access, another org, deleted) comes back `restricted: true` with nothing but
 * its ids, exactly like a quick link, so a card never names it to them.
 *
 * A readable card carries its title, top-level folder (`team`, as What's new
 * shows it), the person who created it, an excerpt and its cover picture, and
 * `verified` when its live text is the text of its current approval.
 *
 * Which text the excerpt and cover come from: the approved text whenever the
 * page has an approval (readers are shown the verified version), else the
 * live text. Freshness governance applies as in What's new: under `hidden` a
 * stale page keeps its card but loses its excerpt and cover, under
 * `approved_text_flag` it is read from its approved text only.
 */

type Queryable = Pick<pg.Pool, "query">;

export const FEATURED_EXCERPT_CHARS = 160;

export type FeaturedItem =
  | { docId: string; vaultId: string; restricted: true }
  | {
      docId: string;
      vaultId: string;
      restricted: false;
      title: string;
      relPath: string;
      team: string | null;
      owner: { id: string; name: string | null; color: string | null } | null;
      excerpt: string | null;
      cover: NoteCover | null;
      verified: boolean;
      stale: boolean;
    };

interface Row {
  id: string;
  owner_id: string | null;
  owner_name: string | null;
  owner_color: string | null;
  approval_revision: string | null;
  approval_content: string | null;
}

export async function resolveFeatured(
  orgId: string,
  items: readonly { docId: string; vaultId: string }[],
  readableOf: (docId: string, vaultId: string) => { title: string; relPath: string } | null,
  peekContent: ((vaultId: string, docId: string) => Promise<string | null>) | null,
  db: Queryable = defaultPool,
): Promise<FeaturedItem[]> {
  const open = items.filter((f) => readableOf(f.docId, f.vaultId));
  const byId = new Map<string, Row>();
  if (open.length > 0) {
    const { rows } = await db.query<Row>(
      `WITH ids AS (SELECT unnest($1::text[]) AS id)
       SELECT n.id, u.id AS owner_id, u.name AS owner_name, p.color AS owner_color,
              ap.revision AS approval_revision, ap.content AS approval_content
         FROM notes n JOIN ids ON ids.id = n.id
         LEFT JOIN "user" u ON u.id = n.created_by
         LEFT JOIN participants p
           ON p.user_id = n.created_by AND p.organization_id = $2 AND p.kind = 'human'
         LEFT JOIN LATERAL (
           SELECT a.revision, a.content FROM note_approvals a
            WHERE a.doc_id = n.id ORDER BY a.id DESC LIMIT 1
         ) ap ON true`,
      [open.map((f) => f.docId), orgId],
    );
    for (const r of rows) byId.set(r.id, r);
  }
  const gov = open.length > 0 ? await aiGovernance(orgId, open.map((f) => f.docId), db) : null;
  const lives = await mapLimit([...open], EXCERPT_CONCURRENCY, (f) =>
    peekContent ? peekContent(f.vaultId, f.docId) : Promise.resolve(null),
  );
  const liveOf = new Map(open.map((f, i) => [f.docId, lives[i]]));

  return items.map((f): FeaturedItem => {
    const hit = readableOf(f.docId, f.vaultId);
    if (!hit) return { docId: f.docId, vaultId: f.vaultId, restricted: true };
    const r = byId.get(f.docId);
    const live = liveOf.get(f.docId) ?? null;
    const approved = r?.approval_content ?? null;
    const verified = !!r?.approval_revision && live !== null && revisionOf(live) === r.approval_revision;
    const stale = gov?.isStale(f.docId) ?? false;
    let text: string | null;
    // `isHidden` is the AI reads' refusal (`stale_hidden`): a stale page under `hidden`, or an
    // overdue page whose knowledge base hides overdue pages. Its card stays, its text does not.
    if (gov?.isHidden(f.docId)) text = null;
    else if (stale && gov?.mode === "approved_text_flag") text = approved;
    else text = approved ?? live;
    return {
      docId: f.docId,
      vaultId: f.vaultId,
      restricted: false,
      title: hit.title,
      relPath: hit.relPath,
      team: teamOf(hit.relPath),
      owner: r?.owner_id ? { id: r.owner_id, name: r.owner_name, color: r.owner_color } : null,
      excerpt: text === null ? null : excerptOf(text, FEATURED_EXCERPT_CHARS),
      cover: text === null ? null : noteCover(text),
      verified,
      stale,
    };
  });
}
