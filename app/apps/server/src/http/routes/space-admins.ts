import { Hono, type Context } from "hono";
import { addSpaceAdminAs, gateSpace, removeSpaceAdminAs, spaceAdminsView } from "../../spaces/admins-api.js";
import { getSession } from "../session.js";

/**
 * Space settings › Admins (migration 060, `spaces/admins.ts`).
 *
 *   GET    /api/orgs/:orgId/spaces/:groupId/admins            who runs the space;
 *                                                              ?directory=1 adds the
 *                                                              workspace's people
 *   POST   /api/orgs/:orgId/spaces/:groupId/admins { userId }  add an admin (id or email)
 *   DELETE /api/orgs/:orgId/spaces/:groupId/admins/:userId     remove an added admin
 *
 * For whoever runs the space: its lead, its stewards, the admins they added,
 * and workspace owners and admins. Another member gets 403 `not_allowed`, an
 * outsider or an unknown space 404. Writes answer the fresh list.
 */
export function createSpaceAdminRoutes(): Hono {
  const routes = new Hono();

  async function gate(c: Context) {
    const session = await getSession(c);
    if (!session) return { res: c.json({ error: "Authentication required" }, 401) };
    const orgId = c.req.param("orgId") ?? "";
    const g = await gateSpace(session.userId, orgId, c.req.param("groupId") ?? "");
    if (!g.ok) return { res: c.json({ error: g.error, code: g.code }, g.status) };
    return { userId: session.userId, orgId, group: g.group, role: g.role };
  }

  routes.get("/orgs/:orgId/spaces/:groupId/admins", async (c) => {
    const g = await gate(c);
    if ("res" in g) return g.res;
    const view = await spaceAdminsView(g.orgId, g.group, { directory: c.req.query("directory") === "1" });
    return c.json({ ...view, you: { userId: g.userId, role: g.role } });
  });

  routes.post("/orgs/:orgId/spaces/:groupId/admins", async (c) => {
    const g = await gate(c);
    if ("res" in g) return g.res;
    const body = (await c.req.json().catch(() => null)) as { userId?: unknown } | null;
    const who = body?.userId;
    if (typeof who !== "string" || who.length === 0 || who.length > 320) {
      return c.json({ error: "userId must be a workspace member's user id or email", code: "invalid" }, 400);
    }
    const r = await addSpaceAdminAs(g.userId, g.orgId, g.group, who);
    if (!r.ok) return c.json({ error: r.error, code: r.code }, r.status);
    return c.json({ changed: r.changed, ...r.view, you: { userId: g.userId, role: g.role } });
  });

  routes.delete("/orgs/:orgId/spaces/:groupId/admins/:userId", async (c) => {
    const g = await gate(c);
    if ("res" in g) return g.res;
    const r = await removeSpaceAdminAs(g.userId, g.orgId, g.group, c.req.param("userId") ?? "");
    if (!r.ok) return c.json({ error: r.error, code: r.code }, r.status);
    return c.json({ changed: r.changed, ...r.view, you: { userId: g.userId, role: g.role } });
  });

  return routes;
}
