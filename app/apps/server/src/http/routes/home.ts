import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  decodeCursor,
  FEED_DEFAULT_LIMIT,
  FEED_FILTERS,
  FEED_MAX_LIMIT,
  FeedCursorError,
  whatsNew,
  type FeedFilter,
} from "../../portal/feed.js";
import {
  HomeConflictError,
  HomeValidationError,
  MAX_HOME_BODY_BYTES,
  parseHomeSettings,
  readHomeSettings,
  writeHomeSettings,
} from "../../portal/settings.js";
import type { DocWriter } from "../../mcp/doc-writer.js";
import { orgRole } from "../../permissions/lookup.js";
import { getSession } from "../session.js";

/**
 * The Home portal page (migration 039, src/portal/).
 *
 *   GET /api/orgs/:orgId/home        any member: banner, link groups, Featured pages and
 *                                    News posts (every page resolved for the caller)
 *   PUT /api/orgs/:orgId/home        owner/admin: replace it in full; with `ifUpdatedAt`
 *                                    a Home changed since is 409 `home_changed`
 *   GET /api/orgs/:orgId/whats-new   any member: ?filter=everything|approved|my-teams
 *                                    &cursor=&limit= (default 20, max 50)
 *
 * Non-members get 403, like the other org routes (`needs-review`, governance).
 */

export interface HomeRouteDeps {
  docWriter: Pick<DocWriter, "peekContent">;
}

export function createHomeRoutes(deps: HomeRouteDeps): Hono {
  const routes = new Hono();

  async function memberGate(c: Context): Promise<{ userId: string; orgId: string; role: string } | Response> {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId") ?? "";
    const role = await orgRole(orgId, session.userId);
    if (!role) return c.json({ error: "Not a member of this workspace" }, 403);
    return { userId: session.userId, orgId, role };
  }

  const isAdmin = (role: string) => role === "owner" || role === "admin";
  const peek = (vaultId: string, docId: string) => deps.docWriter.peekContent(vaultId, docId);

  routes.get("/orgs/:orgId/home", async (c) => {
    const gate = await memberGate(c);
    if (gate instanceof Response) return gate;
    return c.json({ ...(await readHomeSettings(gate.orgId, gate.userId, undefined, peek)), canEdit: isAdmin(gate.role) });
  });

  routes.put(
    "/orgs/:orgId/home",
    bodyLimit({
      maxSize: MAX_HOME_BODY_BYTES,
      onError: (c) => c.json({ error: "Home settings body is too large", code: "body_too_large" }, 413),
    }),
    async (c) => {
      const gate = await memberGate(c);
      if (gate instanceof Response) return gate;
      if (!isAdmin(gate.role)) {
        return c.json({ error: "Only a workspace owner or admin can edit Home", code: "not_admin" }, 403);
      }
      const body = await c.req.json().catch(() => undefined);
      try {
        const input = parseHomeSettings(body);
        const raw = (body as Record<string, unknown>).ifUpdatedAt;
        if (raw !== undefined && raw !== null && typeof raw !== "string") {
          throw new HomeValidationError("ifUpdatedAt must be a timestamp or null", "invalid_field");
        }
        await writeHomeSettings(gate.orgId, input, gate.userId, raw === undefined ? {} : { ifUpdatedAt: raw });
      } catch (err) {
        if (err instanceof HomeConflictError) {
          return c.json(
            { error: "Someone changed Home since you opened it", code: "home_changed", updatedAt: err.currentUpdatedAt },
            409,
          );
        }
        if (err instanceof HomeValidationError) {
          return c.json(
            {
              error: err.message,
              code: err.code,
              ...(err.docIds ? { docIds: err.docIds } : {}),
              ...(err.groupIds ? { groupIds: err.groupIds } : {}),
            },
            400,
          );
        }
        throw err;
      }
      return c.json({ ...(await readHomeSettings(gate.orgId, gate.userId, undefined, peek)), canEdit: true });
    },
  );

  routes.get("/orgs/:orgId/whats-new", async (c) => {
    const gate = await memberGate(c);
    if (gate instanceof Response) return gate;

    const filter = (c.req.query("filter") ?? "everything") as FeedFilter;
    if (!FEED_FILTERS.includes(filter)) {
      return c.json({ error: `filter must be one of ${FEED_FILTERS.join(", ")}`, code: "invalid_filter" }, 400);
    }
    const limitRaw = c.req.query("limit");
    let limit = FEED_DEFAULT_LIMIT;
    if (limitRaw !== undefined && limitRaw !== "") {
      if (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > FEED_MAX_LIMIT) {
        return c.json({ error: `limit must be an integer from 1 to ${FEED_MAX_LIMIT}`, code: "invalid_limit" }, 400);
      }
      limit = Number(limitRaw);
    }
    const cursorRaw = c.req.query("cursor");
    let cursor = null;
    if (cursorRaw) {
      try {
        cursor = decodeCursor(cursorRaw);
      } catch (err) {
        if (err instanceof FeedCursorError) return c.json({ error: err.message, code: "invalid_cursor" }, 400);
        throw err;
      }
    }

    return c.json(
      await whatsNew({
        userId: gate.userId,
        orgId: gate.orgId,
        filter,
        limit,
        cursor,
        peekContent: (vaultId, docId) => deps.docWriter.peekContent(vaultId, docId),
      }),
    );
  });

  return routes;
}
