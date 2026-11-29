import { Hono } from "hono";
import { pool } from "../../db/pool.js";
import { orgRole } from "../../permissions/lookup.js";
import { effectivePermission, publishedReadPermission } from "../../permissions/resolver.js";
import { listReadableDocsInVault } from "../../permissions/vault-docs.js";
import {
  FeedbackError,
  orgUsage,
  pageActivity,
  parseFeedback,
  parseWindow,
  recordPageView,
  setPageFeedback,
} from "../../analytics/store.js";
import { getSession } from "../session.js";

/**
 * Page and usage analytics (src/analytics/), session-authenticated:
 *
 *   GET /api/notes/:id/activity?days=7|30|90   any reader of the note
 *       → views, people, a day-by-day count, helpful yes/no, the caller's own
 *         vote, agent reads, recent edits and comments; `viewers` and
 *         `feedback` (who viewed, the notes left with a "no") only for the
 *         page's owner (its creator) and workspace owners/admins, else null.
 *   PUT /api/notes/:id/feedback { helpful: true | false | null, note? }
 *       any reader; one vote per person, `null` clears it; a note only goes
 *       with a "no" (≤ 500 characters).
 *   GET /api/orgs/:orgId/usage?days=7|30|90    owners/admins (403 otherwise)
 *       → the workspace's counts: active people, page views (and the window
 *         before), pages edited, agent reads, active people per day, spaces,
 *         most viewed pages and pages that need attention. The pages it names
 *         are only ones the caller can open; no person is named.
 *
 *   POST /api/notes/:id/view                   any reader; counts a view (one
 *       per visit). The reads route counts live readers' views on `open`; this
 *       is how a knowledge base page's published side is counted.
 *
 * A published-only knowledge base reader (who reads the approved text, never
 * the draft) counts as a reader here once the page has been approved: they get
 * the counts and their own vote, never the recent edits and comments, which
 * are about the draft.
 */

async function noteRow(docId: string) {
  const { rows } = await pool.query<{ vault_id: string; created_by: string | null; organization_id: string }>(
    `SELECT n.vault_id, n.created_by, v.organization_id
       FROM notes n JOIN vaults v ON v.id = n.vault_id
      WHERE n.id = $1 AND n.deleted_at IS NULL`,
    [docId],
  );
  return rows[0] ?? null;
}

/** How the caller reads the page: its live text, only its published text, or not at all. */
export async function readerAccess(userId: string, docId: string): Promise<"live" | "published" | null> {
  if ((await effectivePermission(userId, docId)) !== "none") return "live";
  if ((await publishedReadPermission(userId, docId)) === "none") return null;
  const { rows } = await pool.query("SELECT 1 FROM note_approvals WHERE doc_id = $1 LIMIT 1", [docId]);
  return rows.length > 0 ? "published" : null;
}

export async function canSeeNames(userId: string, note: { created_by: string | null; organization_id: string }): Promise<boolean> {
  if (note.created_by === userId) return true;
  const role = await orgRole(note.organization_id, userId);
  return role === "owner" || role === "admin";
}

export function createAnalyticsRoutes(): Hono {
  const routes = new Hono();

  routes.get("/notes/:id/activity", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("id");
    const days = parseWindow(c.req.query("days"));
    if (!days) return c.json({ error: "days must be 7, 30 or 90", code: "invalid_days" }, 400);
    const note = await noteRow(docId);
    if (!note) return c.json({ error: "Unknown note" }, 404);
    const access = await readerAccess(session.userId, docId);
    if (!access) return c.json({ error: "Unknown note" }, 404);
    if (access === "published") {
      const a = await pageActivity({ docId, viewerId: session.userId, days, showNames: false });
      return c.json({ ...a, recent: [], viewers: null, feedback: null });
    }
    const showNames = await canSeeNames(session.userId, note);
    return c.json(await pageActivity({ docId, viewerId: session.userId, days, showNames }));
  });

  routes.put("/notes/:id/feedback", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("id");
    const raw = await c.req.text();
    if (raw.length > 4096) return c.json({ error: "Body too large", code: "body_too_large" }, 413);
    let parsed: ReturnType<typeof parseFeedback>;
    try {
      parsed = parseFeedback(raw ? JSON.parse(raw) : {});
    } catch (e) {
      if (e instanceof FeedbackError) return c.json({ error: e.message, code: e.code }, 400);
      return c.json({ error: "Body must be JSON", code: "invalid_json" }, 400);
    }
    const note = await noteRow(docId);
    if (!note) return c.json({ error: "Unknown note" }, 404);
    if (!(await readerAccess(session.userId, docId))) return c.json({ error: "Unknown note" }, 404);
    return c.json(await setPageFeedback({ docId, userId: session.userId, vaultId: note.vault_id, ...parsed }));
  });

  routes.post("/notes/:id/view", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("id");
    const note = await noteRow(docId);
    if (!note || !(await readerAccess(session.userId, docId))) return c.json({ error: "Unknown note" }, 404);
    await recordPageView({ docId, userId: session.userId, vaultId: note.vault_id });
    return c.json({ ok: true });
  });

  routes.get("/orgs/:orgId/usage", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    const role = await orgRole(orgId, session.userId);
    if (!role) return c.json({ error: "Not a member of this workspace" }, 403);
    if (role !== "owner" && role !== "admin") return c.json({ error: "Owners and admins only", code: "not_admin" }, 403);
    const days = parseWindow(c.req.query("days"));
    if (!days) return c.json({ error: "days must be 7, 30 or 90", code: "invalid_days" }, 400);
    return c.json(await usageFor(orgId, session.userId, days));
  });

  return routes;
}

/** The workspace report for one admin: pages named only from what they can open. */
export async function usageFor(orgId: string, userId: string, days: 7 | 30 | 90) {
  const { rows } = await pool.query<{ id: string; name: string }>("SELECT id, name FROM vaults WHERE organization_id = $1", [orgId]);
  const readable = new Set<string>();
  for (const v of rows) for (const id of await listReadableDocsInVault(userId, v.id)) readable.add(id);
  return orgUsage({ orgId, days, vaultNames: new Map(rows.map((r) => [r.id, r.name])), readable });
}
