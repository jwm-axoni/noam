import { Hono, type Context } from "hono";
import { pool } from "../../db/pool.js";
import {
  checkReferences,
  parsePolicy,
  PolicyValidationError,
  readPolicy,
  writePolicy,
} from "../../governance/policy.js";
import { resweepNotes, sweepOrg } from "../../governance/sweep.js";
import { revisionOf, type DocWriter } from "../../mcp/doc-writer.js";
import { orgRole } from "../../permissions/lookup.js";
import { effectivePermission } from "../../permissions/resolver.js";
import { listReadableDocsInVault } from "../../permissions/vault-docs.js";
import { EXCERPT_CONCURRENCY, excerptOf, mapLimit, teamOf } from "../../portal/excerpt.js";
import { getSession } from "../session.js";

/**
 * Freshness governance + the Needs review feed (migration 035, src/governance/).
 *
 *   GET  /api/orgs/:orgId/governance          owner/admin: the policy (+ updatedBy/At)
 *   PUT  /api/orgs/:orgId/governance          owner/admin: replace it in full, then sweep
 *   POST /api/orgs/:orgId/governance/sweep    owner/admin: run the sweep now
 *   GET  /api/orgs/:orgId/needs-review        any member: THEIR feed
 *   POST /api/notes/:docId/review             { action: still_accurate | snooze, days? }
 *
 * The feed is computed over the caller's readable set (`listReadableDocsInVault`)
 * FIRST: a note they cannot read never appears, not even as a count, whatever
 * the policy says about recipients.
 */

export const FEED_LIMIT = 500;
export const MAX_SNOOZE_DAYS = 90;
const DEFAULT_SNOOZE_DAYS = 7;
/** Needs review excerpts are a little longer than the Home feed's. */
export const NEEDS_REVIEW_EXCERPT_CHARS = 280;
/**
 * How much of a note's indexed text is read to cut an excerpt (a prefix, so a
 * 500-item feed never moves 500 whole notes out of Postgres).
 */
export const NEEDS_REVIEW_EXCERPT_SOURCE_CHARS = 8000;
/**
 * At most this many notes per response with NO `note_index` row are loaded
 * from their CRDT state to excerpt them; the rest get `excerpt: null`.
 */
export const NEEDS_REVIEW_PEEK_CAP = 20;

export interface GovernanceRouteDeps {
  docWriter: Pick<DocWriter, "peekContent">;
}

const STATE_RANK = `CASE f.state WHEN 'overdue' THEN 0 WHEN 'stale' THEN 1 WHEN 'unapproved' THEN 2 WHEN 'due' THEN 3 ELSE 4 END`;

export function createGovernanceRoutes(deps: GovernanceRouteDeps): Hono {
  const routes = new Hono();

  async function adminGate(c: Context): Promise<{ userId: string; orgId: string } | Response> {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId") ?? "";
    const role = await orgRole(orgId, session.userId);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only a vault owner or admin can manage review policy" }, 403);
    }
    return { userId: session.userId, orgId };
  }

  routes.get("/orgs/:orgId/governance", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    return c.json(await readPolicy(gate.orgId));
  });

  routes.put("/orgs/:orgId/governance", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const body = await c.req.json().catch(() => undefined);
    try {
      const policy = parsePolicy(body);
      await checkReferences(gate.orgId, policy);
      await writePolicy(gate.orgId, policy, gate.userId);
    } catch (err) {
      if (err instanceof PolicyValidationError) return c.json({ error: err.message, code: err.code }, 400);
      throw err;
    }
    const sweep = await sweepOrg(gate.orgId);
    return c.json({ ...(await readPolicy(gate.orgId)), sweep });
  });

  routes.post("/orgs/:orgId/governance/sweep", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    return c.json(await sweepOrg(gate.orgId));
  });

  routes.get("/orgs/:orgId/needs-review", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    const role = await orgRole(orgId, session.userId);
    if (!role) return c.json({ error: "Not a member of this vault" }, 403);
    const isAdmin = role === "owner" || role === "admin";

    const { rows: vaults } = await pool.query<{ id: string }>(
      "SELECT id FROM vaults WHERE organization_id = $1",
      [orgId],
    );
    const readable: string[] = [];
    for (const v of vaults) {
      for (const id of await listReadableDocsInVault(session.userId, v.id)) readable.push(id);
    }
    const empty = { items: [], counts: { overdue: 0, stale: 0, unapproved: 0, due: 0, total: 0 }, truncated: false };
    if (readable.length === 0) return c.json(empty);

    // Recipient: the note's effective reviewer, or a class the org's policy
    // names in feed_recipients. Snoozed (by THIS caller) items are left out.
    const { rows } = await pool.query<{
      doc_id: string;
      vault_id: string;
      title: string | null;
      rel_path: string;
      state: string;
      reasons: string[];
      since: Date | null;
      last_reviewed_at: Date | null;
      review_due_at: Date | null;
      last_edited_at: Date | null;
      counts: Record<string, number>;
    }>(
      `WITH m AS (
       SELECT f.doc_id, f.vault_id, n.title, n.rel_path, f.state, f.reasons, f.since,
              f.last_reviewed_at, f.review_due_at, n.last_edited_at
         FROM note_freshness f
         JOIN notes n ON n.id = f.doc_id AND n.deleted_at IS NULL
         JOIN governance_policies p ON p.org_id = f.org_id
        WHERE f.org_id = $1
          AND f.doc_id = ANY($2::text[])
          AND f.state <> 'fresh'
          AND (
                (f.reviewer_kind = 'owner' AND n.created_by = $3)
             OR (f.reviewer_kind = 'owner' AND n.created_by IS NULL AND $4)
             OR (f.reviewer_kind = 'admins' AND $4)
             OR (f.reviewer_kind = 'group' AND EXISTS (
                   SELECT 1 FROM group_members gm
                    WHERE gm.group_id = f.reviewer_group_id AND gm.user_id = $3))
             OR ('note_owner' = ANY(p.feed_recipients) AND n.created_by = $3)
             OR ('admins' = ANY(p.feed_recipients) AND $4)
          )
          AND NOT EXISTS (
                SELECT 1 FROM note_reviews r
                 WHERE r.doc_id = f.doc_id AND r.user_id = $3 AND r.action = 'snooze'
                   AND r.snoozed_until > now())
       ), c AS (SELECT state, count(*)::int AS n FROM m GROUP BY state)
       SELECT f.*, (SELECT json_object_agg(state, n) FROM c) AS counts
         FROM m f
        ORDER BY ${STATE_RANK}, f.since ASC NULLS LAST, f.doc_id
        LIMIT $5`,
      [orgId, readable, session.userId, isAdmin, FEED_LIMIT + 1],
    );
    const counts = { overdue: 0, stale: 0, unapproved: 0, due: 0, total: 0 };
    const byState = rows[0]?.counts ?? {};
    for (const k of ["overdue", "stale", "unapproved", "due"] as const) counts[k] = Number(byState[k] ?? 0);
    counts.total = counts.overdue + counts.stale + counts.unapproved + counts.due;
    const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
    const page = rows.slice(0, FEED_LIMIT);
    // Every row is already in the caller's readable set (filtered above), so
    // its text is theirs to preview. The excerpt comes from `note_index` — the
    // text the indexer derives from the stored CRDT (debounced, so it can lag
    // the newest keystrokes by a couple of seconds) — reading only a prefix.
    // A note with no index row yet (never indexed, or never synced) is loaded
    // through the doc writer, for at most NEEDS_REVIEW_PEEK_CAP of them, and
    // stays null when the server never received its content. Loading every
    // note's CRDT here made a 500-item feed take seconds.
    const indexed = new Map<string, string>();
    if (page.length > 0) {
      const { rows: idx } = await pool.query<{ doc_id: string; vault_id: string; head: string }>(
        "SELECT doc_id, vault_id, left(content, $2) AS head FROM note_index WHERE doc_id = ANY($1::text[])",
        [page.map((r) => r.doc_id), NEEDS_REVIEW_EXCERPT_SOURCE_CHARS],
      );
      const vaultOf = new Map(page.map((r) => [r.doc_id, r.vault_id]));
      for (const x of idx) if (vaultOf.get(x.doc_id) === x.vault_id) indexed.set(x.doc_id, x.head);
    }
    const toPeek = page.filter((r) => !indexed.has(r.doc_id)).slice(0, NEEDS_REVIEW_PEEK_CAP);
    const peeked = new Map<string, string | null>();
    const lives = await mapLimit(toPeek, EXCERPT_CONCURRENCY, (r) => deps.docWriter.peekContent(r.vault_id, r.doc_id));
    toPeek.forEach((r, i) => peeked.set(r.doc_id, lives[i]));
    const excerpts = page.map((r) => {
      const text = indexed.get(r.doc_id) ?? peeked.get(r.doc_id) ?? null;
      return text === null ? null : excerptOf(text, NEEDS_REVIEW_EXCERPT_CHARS);
    });
    return c.json({
      items: page.map((r, i) => ({
        docId: r.doc_id,
        vaultId: r.vault_id,
        title: r.title ?? r.rel_path.replace(/^.*\//, "").replace(/\.[^.]+$/, ""),
        relPath: r.rel_path,
        state: r.state,
        reasons: r.reasons,
        since: iso(r.since),
        lastReviewedAt: iso(r.last_reviewed_at),
        reviewDueAt: iso(r.review_due_at),
        lastEditedAt: iso(r.last_edited_at),
        team: teamOf(r.rel_path),
        excerpt: excerpts[i],
      })),
      counts,
      truncated: rows.length > FEED_LIMIT,
    });
  });

  routes.post("/notes/:docId/review", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("docId");
    const { rows } = await pool.query<{ vault_id: string; organization_id: string }>(
      `SELECT n.vault_id, v.organization_id
         FROM notes n JOIN vaults v ON v.id = n.vault_id
        WHERE n.id = $1 AND n.deleted_at IS NULL`,
      [docId],
    );
    const note = rows[0];
    if (!note) return c.json({ error: "Unknown note" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const action = body?.action;
    if (action !== "still_accurate" && action !== "snooze") {
      return c.json({ error: "action must be still_accurate or snooze", code: "invalid_action" }, 400);
    }
    const perm = await effectivePermission(session.userId, docId);
    if (perm === "none") return c.json({ error: "You do not have access to this note" }, 403);

    if (action === "still_accurate") {
      if (perm !== "edit") {
        return c.json({ error: "Confirming a note needs edit access to it", code: "no_write_access" }, 403);
      }
      const live = await deps.docWriter.peekContent(note.vault_id, docId);
      const { rows: inserted } = await pool.query<{ id: string; created_at: Date }>(
        `INSERT INTO note_reviews (doc_id, org_id, vault_id, user_id, action, revision)
         VALUES ($1, $2, $3, $4, 'still_accurate', $5) RETURNING id, created_at`,
        [docId, note.organization_id, note.vault_id, session.userId, live === null ? null : revisionOf(live)],
      );
      await resweepNotes(note.organization_id, [docId]);
      return c.json(
        {
          id: Number(inserted[0].id),
          docId,
          action,
          reviewedAt: new Date(inserted[0].created_at).toISOString(),
          freshness: await freshnessRow(docId),
        },
        201,
      );
    }

    const daysRaw = body?.days ?? DEFAULT_SNOOZE_DAYS;
    if (typeof daysRaw !== "number" || !Number.isInteger(daysRaw) || daysRaw < 1 || daysRaw > MAX_SNOOZE_DAYS) {
      return c.json({ error: `days must be an integer from 1 to ${MAX_SNOOZE_DAYS}`, code: "invalid_days" }, 400);
    }
    const { rows: inserted } = await pool.query<{ id: string; snoozed_until: Date }>(
      `INSERT INTO note_reviews (doc_id, org_id, vault_id, user_id, action, snoozed_until)
       VALUES ($1, $2, $3, $4, 'snooze', now() + make_interval(days => $5::int))
       RETURNING id, snoozed_until`,
      [docId, note.organization_id, note.vault_id, session.userId, daysRaw],
    );
    return c.json(
      {
        id: Number(inserted[0].id),
        docId,
        action,
        snoozedUntil: new Date(inserted[0].snoozed_until).toISOString(),
      },
      201,
    );
  });

  return routes;
}

async function freshnessRow(docId: string) {
  const { rows } = await pool.query<{ state: string; reasons: string[] }>(
    "SELECT state, reasons FROM note_freshness WHERE doc_id = $1",
    [docId],
  );
  return rows[0] ?? null;
}
