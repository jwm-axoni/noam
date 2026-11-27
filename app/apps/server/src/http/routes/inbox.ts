import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { pool } from "../../db/pool.js";
import { setDismissed, toSortList } from "../../inbox/to-sort.js";
import { orgRole, vaultOrg } from "../../permissions/lookup.js";
import { effectivePermission } from "../../permissions/resolver.js";
import { listReadableDocsInVault } from "../../permissions/vault-docs.js";
import { getSession } from "../session.js";
import { narrowToScope } from "./sidebar-lists.js";

/**
 * The Inbox's "To sort" list (src/inbox/, migration 054). Session only.
 *
 *   GET /api/vaults/:vaultId/to-sort?folderId=&teamGroupId=&subteams=
 *       any member (401 / 404 unknown vault / 403 non-member):
 *       { items: [{ docId, vaultId, relPath, excerpt, createdAt, by, suggestion }], total, truncated, types }
 *       The caller's own new pages with no type, newest first, over the pages
 *       they read, narrowed to a space exactly like `/notes-list`.
 *   PUT /api/notes/:docId/inbox  { dismissed: boolean }
 *       any reader of the note (404 otherwise): leave it without a type, which
 *       takes it out of THEIR list, or put it back. → { dismissed }
 *
 * Filing a page is the ordinary `PUT /api/notes/:docId/property` with key
 * `type`: the Inbox adds no way to write a page. "To approve" is the existing
 * `GET /api/orgs/:orgId/needs-review`.
 */

const MAX_PARAM = 256;
const param = (v: string | undefined): string | undefined | null =>
  v === undefined || v === "" ? undefined : v.length > MAX_PARAM || v.includes("\u0000") ? null : v;

export function createInboxRoutes(): Hono {
  const routes = new Hono();

  routes.get("/vaults/:vaultId/to-sort", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const orgId = await vaultOrg(vaultId);
    if (!orgId) return c.json({ error: "Unknown workspace" }, 404);
    if (!(await orgRole(orgId, session.userId))) return c.json({ error: "Not a member of this workspace" }, 403);
    const folderId = param(c.req.query("folderId"));
    const teamGroupId = param(c.req.query("teamGroupId"));
    if (folderId === null || teamGroupId === null) {
      return c.json({ error: "A scope id is too long or contains a NUL character", code: "invalid_param" }, 400);
    }
    const sub = c.req.query("subteams");
    if (sub !== undefined && sub !== "" && sub !== "1" && sub !== "0") {
      return c.json({ error: "subteams must be 1 or 0", code: "invalid_param" }, 400);
    }
    const readable = [...(await listReadableDocsInVault(session.userId, vaultId))];
    const ids = folderId || teamGroupId ? await narrowToScope(vaultId, orgId, readable, folderId, teamGroupId, sub === "1") : readable;
    return c.json(await toSortList({ vaultId, userId: session.userId, ids }));
  });

  routes.put(
    "/notes/:docId/inbox",
    async (c, next) => {
      // Who is asking comes first: no session is 401 whatever was sent.
      if (!(await getSession(c))) return c.json({ error: "Authentication required" }, 401);
      await next();
    },
    bodyLimit({ maxSize: 1024, onError: (c) => c.json({ error: "That request is too large", code: "body_too_large" }, 413) }),
    async (c) => {
      const session = await getSession(c);
      if (!session) return c.json({ error: "Authentication required" }, 401);
      const docId = c.req.param("docId");
      const body = (await c.req.json().catch(() => null)) as { dismissed?: unknown } | null;
      if (typeof body?.dismissed !== "boolean") {
        return c.json({ error: "dismissed must be true or false", code: "invalid_body" }, 400);
      }
      const { rows } = await pool.query("SELECT 1 FROM notes WHERE id = $1 AND deleted_at IS NULL", [docId]);
      if (rows.length === 0 || (await effectivePermission(session.userId, docId)) === "none") {
        return c.json({ error: "Unknown note", code: "not_found" }, 404);
      }
      await setDismissed(session.userId, docId, body.dismissed);
      return c.json({ dismissed: body.dismissed });
    },
  );

  return routes;
}
