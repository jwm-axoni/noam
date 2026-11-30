import { Hono, type Context } from "hono";
import { pool } from "../../db/pool.js";
import { PolicyValidationError } from "../../governance/policy.js";
import { applyKbSettings, kbSettingsView, type KbSettingsEffects } from "../../knowledge/base-settings-api.js";
import {
  canManageKnowledgeBase,
  checkKbRefs,
  parseKbSettings,
  readKbSettings,
  readKnowledgeBase,
  type KbSettings,
  type KnowledgeBaseRow,
} from "../../knowledge/base-settings.js";
import { getSession } from "../session.js";

/**
 * A knowledge base's settings (migration 047, `knowledge/base-settings.ts`):
 * the web's Space settings › Knowledge base tab.
 *
 *   GET /api/knowledge-bases/:folderId/settings   the settings, names for the
 *                                                 reviewer chips, the directory
 *                                                 for "+ Add", single-page rules
 *   PUT /api/knowledge-bases/:folderId/settings   replace them in full, re-sweep
 *
 * Both are for whoever may manage it: workspace owners and admins, and the
 * team's leads (its department's stewards) for a team's knowledge base.
 * Anyone else gets 403, a non-member or an unknown folder 404.
 */

export type KnowledgeBaseSettingsDeps = KbSettingsEffects;

/**
 * The PUT replaces the settings in full, except the two lists added later
 * (migration 061): a body that does not name `sectionReviewers` or
 * `alsoNotify` keeps the stored ones, so an older client's save (a Mac app
 * bundle that predates them) never wipes them.
 */
function keepUnsent(body: unknown, before: KbSettings): unknown {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return body;
  const b = body as Record<string, unknown>;
  return {
    ...b,
    sectionReviewers: b.sectionReviewers === undefined ? before.sectionReviewers : b.sectionReviewers,
    alsoNotify: b.alsoNotify === undefined ? before.alsoNotify : b.alsoNotify,
  };
}

export function createKnowledgeBaseSettingsRoutes(deps: KnowledgeBaseSettingsDeps): Hono {
  const routes = new Hono();

  async function gate(
    c: Context,
  ): Promise<{ userId: string; kb: KnowledgeBaseRow; manage: "admin" | "lead" } | Response> {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const kb = await readKnowledgeBase(c.req.param("folderId") ?? "");
    if (!kb) return c.json({ error: "Knowledge base not found", code: "not_found" }, 404);
    const { rows } = await pool.query(
      `SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`,
      [kb.orgId, session.userId],
    );
    if (rows.length === 0) return c.json({ error: "Knowledge base not found", code: "not_found" }, 404);
    const manage = await canManageKnowledgeBase(session.userId, kb);
    if (!manage) {
      return c.json(
        {
          error: "Only a workspace owner or admin, or this space's admins, can change this knowledge base's settings",
          code: "not_allowed",
        },
        403,
      );
    }
    return { userId: session.userId, kb, manage };
  }

  routes.get("/knowledge-bases/:folderId/settings", async (c) => {
    const g = await gate(c);
    if (g instanceof Response) return g;
    return c.json(await kbSettingsView(g.kb, g.userId, g.manage));
  });

  routes.put("/knowledge-bases/:folderId/settings", async (c) => {
    const g = await gate(c);
    if (g instanceof Response) return g;
    const body = await c.req.json().catch(() => undefined);
    const before = await readKbSettings(g.kb.folderId);
    let next;
    try {
      next = await checkKbRefs(g.kb, parseKbSettings(keepUnsent(body, before)), before);
    } catch (err) {
      if (err instanceof PolicyValidationError) return c.json({ error: err.message, code: err.code }, 400);
      throw err;
    }
    return c.json(await applyKbSettings(g.kb, next, g.userId, deps, g.manage));
  });

  return routes;
}
