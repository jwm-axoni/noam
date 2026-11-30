import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  SpaceRefError,
  canManageSpace,
  resolveSpace,
  spaceRenameReviewView,
  writeSpaceRenameReview,
  auditRenameReview,
} from "../../governance/rename-review.js";
import { orgRole, vaultOrg } from "../../permissions/lookup.js";
import { getSession } from "../session.js";

/**
 * Space settings › Verified pages (migration 059, governance/rename-review.ts):
 * whether renaming a verified page in a space sends it back to review.
 * Session only (401 / 404 unknown vault / 403 non-member).
 *
 *   GET /api/vaults/:vaultId/rename-review?teamGroupId=   any member
 *       → { space: { kind, groupId, name, vaultId }, renamesNeedReview, updatedAt, updatedBy, canManage }
 *   PUT /api/vaults/:vaultId/rename-review?teamGroupId=   { renamesNeedReview: boolean }
 *       workspace owners and admins; for a team's space also its space admins
 *       (403 `not_space_admin`); answers the GET's view.
 *
 * No `teamGroupId` is the company space. An unknown team is 404 `unknown_team`.
 * The choice decides what a rename does, never who may rename.
 */

type Env = { Variables: { rr: { vaultId: string; orgId: string; userId: string } } };

const limit = bodyLimit({
  maxSize: 1024,
  onError: (c) => c.json({ error: "Body too large", code: "body_too_large" }, 413),
});

function refused(c: Context, err: unknown): Response {
  if (err instanceof SpaceRefError) return c.json({ error: err.message, code: err.code }, err.status);
  throw err;
}

export function createRenameReviewRoutes(): Hono<Env> {
  const routes = new Hono<Env>();
  const gate = async (c: Context<Env>, next: () => Promise<void>) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId") ?? "";
    const orgId = await vaultOrg(vaultId);
    if (!orgId) return c.json({ error: "Unknown workspace" }, 404);
    if (!(await orgRole(orgId, session.userId))) return c.json({ error: "Not a member of this workspace" }, 403);
    c.set("rr", { vaultId, orgId, userId: session.userId });
    await next();
  };

  routes.get("/vaults/:vaultId/rename-review", gate, async (c) => {
    const { vaultId, orgId, userId } = c.get("rr");
    try {
      const resolved = await resolveSpace(orgId, vaultId, c.req.query("teamGroupId"));
      return c.json(await spaceRenameReviewView(orgId, resolved, userId));
    } catch (err) {
      return refused(c, err);
    }
  });

  routes.put("/vaults/:vaultId/rename-review", gate, limit, async (c) => {
    const { vaultId, orgId, userId } = c.get("rr");
    let resolved;
    try {
      resolved = await resolveSpace(orgId, vaultId, c.req.query("teamGroupId"));
    } catch (err) {
      return refused(c, err);
    }
    if (!(await canManageSpace(userId, orgId, resolved.space.groupId))) {
      return c.json(
        {
          error:
            resolved.kind === "team"
              ? "Only workspace owners and admins, or this space's admins, can change this"
              : "Only workspace owners and admins can change this",
          code: "not_space_admin",
        },
        403,
      );
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (typeof body?.renamesNeedReview !== "boolean") {
      return c.json({ error: "renamesNeedReview must be true or false", code: "invalid_value" }, 400);
    }
    await writeSpaceRenameReview(orgId, resolved.space, body.renamesNeedReview, userId);
    await auditRenameReview(userId, orgId, resolved, body.renamesNeedReview);
    return c.json(await spaceRenameReviewView(orgId, resolved, userId));
  });

  return routes;
}
