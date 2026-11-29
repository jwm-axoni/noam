import { Hono, type Context } from "hono";
import { disconnectSignIn, disconnectToken, listMyConnections } from "../../connections/mine.js";
import { orgRole } from "../../permissions/lookup.js";
import { getSession } from "../session.js";

/**
 * Your settings › Connections (src/connections/mine.ts). Session only, and
 * always the caller's own connections: the user id comes from the session.
 *
 *   GET    /api/orgs/:orgId/connections/me
 *          → { mcpUrl, connections: [{ kind: "signin" | "token", id, name, … }] }
 *   DELETE /api/orgs/:orgId/connections/me/signin/:clientId
 *          signs that client out of this workspace (it must sign in again)
 *   DELETE /api/orgs/:orgId/connections/me/token/:tokenId
 *          revokes one of the caller's own personal tokens
 *
 * Refusals: 401 no session, 403 `not_a_member`, 404 `connection_not_found`
 * (nothing of the caller's by that id acts in this workspace). A disconnect
 * answers the new list.
 */
export function createMyConnectionsRoutes(): Hono {
  const routes = new Hono();

  async function gate(c: Context): Promise<{ userId: string; orgId: string } | Response> {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId") ?? "";
    if (!(await orgRole(orgId, session.userId))) {
      return c.json({ error: "Not a member of this workspace", code: "not_a_member" }, 403);
    }
    return { userId: session.userId, orgId };
  }

  routes.get("/orgs/:orgId/connections/me", async (c) => {
    const who = await gate(c);
    if (who instanceof Response) return who;
    return c.json(await listMyConnections(who.userId, who.orgId));
  });

  routes.delete("/orgs/:orgId/connections/me/:kind/:id", async (c) => {
    const who = await gate(c);
    if (who instanceof Response) return who;
    const kind = c.req.param("kind");
    const id = c.req.param("id");
    const done =
      kind === "signin"
        ? await disconnectSignIn(who.userId, who.orgId, id)
        : kind === "token"
          ? await disconnectToken(who.userId, who.orgId, id)
          : false;
    if (!done) return c.json({ error: "No connection of yours by that id in this workspace", code: "connection_not_found" }, 404);
    return c.json(await listMyConnections(who.userId, who.orgId));
  });

  return routes;
}
