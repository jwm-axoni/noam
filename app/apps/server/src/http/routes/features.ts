import { Hono } from "hono";
import { auditByUser } from "../../system/audit.js";
import { pool } from "../../db/pool.js";
import { docsForResource, orgRole, vaultOrg } from "../../permissions/lookup.js";
import { FEATURE_CATALOG, FEATURE_CATALOG_VERSION } from "../../features/catalog.js";
import {
  FeatureConfigError,
  getOptIns,
  loadFeatureConfig,
  parseFeaturePatch,
  parseOptInPatch,
  saveOptIns,
  resolveFeatures,
  saveFeatureConfig,
} from "../../features/store.js";
import {
  SIDEBAR_SECTIONS,
  SidebarPrefsError,
  getSidebarPrefs,
  parseSidebarPrefs,
  putSidebarPrefs,
} from "../../features/sidebar.js";
import { ensurePersonalSpace, findPersonalSpace } from "../../registry/personal-space.js";
import { getSession } from "../session.js";
import { ORIGIN_HEADER } from "./registry.js";

/**
 * Feature presets, sidebar prefs and personal spaces (migration 037).
 *
 * FEATURES ARE VISIBILITY ONLY, NEVER AUTHORIZATION: these routes tell a
 * client which menus and sections to show. No permission check anywhere reads
 * them (see `features/catalog.ts`).
 *
 *  GET  /api/orgs/:orgId/features/me          any member: what I see, and why
 *  GET  /api/orgs/:orgId/features/me/opt-ins  the caller's own opt-ins/outs
 *  PUT  /api/orgs/:orgId/features/me/opt-ins  set them (opt-in only where allowed)
 *  GET  /api/orgs/:orgId/features             owner/admin: catalog + full config
 *  PUT  /api/orgs/:orgId/features             owner/admin: replace sections of it
 *  GET  /api/orgs/:orgId/features/preview?userId=   owner/admin: what that member sees
 *  GET  /api/orgs/:orgId/sidebar-prefs        the caller's own layout
 *  PUT  /api/orgs/:orgId/sidebar-prefs        the caller's own layout
 *  GET  /api/vaults/:vaultId/personal-space   the caller's private folder, or 404 (never creates)
 *  POST /api/vaults/:vaultId/personal-space   the caller's private folder (idempotent)
 */
export interface FeatureRouteDeps {
  onRegistryChanged?: (vaultId: string, originId: string | null) => void;
  /** Force-close live sync sockets for a doc (a narrowing must reach open editors). */
  disconnectDoc?: (vaultId: string, docId: string) => void;
  /** Tell the vault channel the readable sets changed. */
  onAclChanged?: (vaultId: string) => void;
}

function isAdmin(role: string | null): boolean {
  return role === "owner" || role === "admin";
}

function catalogJson() {
  return {
    version: FEATURE_CATALOG_VERSION,
    features: FEATURE_CATALOG.map((f) => ({ id: f.id, label: f.label, description: f.description })),
  };
}

async function adminConfig(orgId: string) {
  const config = await loadFeatureConfig(orgId);
  return { catalog: catalogJson(), ...config };
}

export function createFeatureRoutes(deps: FeatureRouteDeps = {}): Hono {
  const app = new Hono();

  app.get("/orgs/:orgId/features/me", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const resolved = await resolveFeatures(c.req.param("orgId"), session.userId, undefined, { ownView: true });
    if (!resolved) return c.json({ error: "not_a_member" }, 403);
    return c.json({ catalogVersion: FEATURE_CATALOG_VERSION, ...resolved });
  });

  app.get("/orgs/:orgId/features/me/opt-ins", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    if (!(await orgRole(orgId, session.userId))) return c.json({ error: "not_a_member" }, 403);
    return c.json({ optIns: await getOptIns(orgId, session.userId) });
  });

  app.put("/orgs/:orgId/features/me/opt-ins", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    if (!(await orgRole(orgId, session.userId))) return c.json({ error: "not_a_member" }, 403);
    const body = await c.req.json().catch(() => null);
    const client = await pool.connect();
    try {
      const choices = parseOptInPatch(body);
      await client.query("BEGIN");
      await saveOptIns(client, orgId, session.userId, choices);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      if (err instanceof FeatureConfigError) return c.json({ error: err.message, code: err.code }, 400);
      throw err;
    } finally {
      client.release();
    }
    return c.json({ optIns: await getOptIns(orgId, session.userId) });
  });

  app.get("/orgs/:orgId/features/preview", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    const role = await orgRole(orgId, session.userId);
    if (!role) return c.json({ error: "not_a_member" }, 403);
    if (!isAdmin(role)) return c.json({ error: "admin_required" }, 403);
    const userId = c.req.query("userId");
    if (!userId) return c.json({ error: "userId is required", code: "invalid_body" }, 400);
    const resolved = await resolveFeatures(orgId, userId);
    if (!resolved) return c.json({ error: "Not a member of this workspace", code: "unknown_user" }, 404);
    return c.json({
      catalogVersion: FEATURE_CATALOG_VERSION,
      ...resolved,
      // The preview pane's "Not in <name>'s app" list.
      missing: resolved.features.filter((f) => !f.enabled),
    });
  });

  app.get("/orgs/:orgId/features", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    const role = await orgRole(orgId, session.userId);
    if (!role) return c.json({ error: "not_a_member" }, 403);
    if (!isAdmin(role)) return c.json({ error: "admin_required" }, 403);
    return c.json(await adminConfig(orgId));
  });

  app.put("/orgs/:orgId/features", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    const role = await orgRole(orgId, session.userId);
    if (!role) return c.json({ error: "not_a_member" }, 403);
    if (!isAdmin(role)) return c.json({ error: "admin_required" }, 403);
    const body = await c.req.json().catch(() => null);
    const client = await pool.connect();
    try {
      const patch = parseFeaturePatch(body);
      await client.query("BEGIN");
      await saveFeatureConfig(client, orgId, session.userId, patch);
      await client.query("COMMIT");
      await auditByUser(session.userId, {
        orgId,
        area: "settings",
        action: "features.set",
        summary: `Changed features: ${Object.keys(patch).join(", ") || "nothing"}`,
      });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      if (err instanceof FeatureConfigError) return c.json({ error: err.message, code: err.code }, 400);
      throw err;
    } finally {
      client.release();
    }
    return c.json(await adminConfig(orgId));
  });

  app.get("/orgs/:orgId/sidebar-prefs", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    if (!(await orgRole(orgId, session.userId))) return c.json({ error: "not_a_member" }, 403);
    const { prefs, updatedAt } = await getSidebarPrefs(orgId, session.userId);
    return c.json({ sections: SIDEBAR_SECTIONS, ...prefs, updatedAt });
  });

  app.put("/orgs/:orgId/sidebar-prefs", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    if (!(await orgRole(orgId, session.userId))) return c.json({ error: "not_a_member" }, 403);
    const body = await c.req.json().catch(() => null);
    let prefs;
    try {
      prefs = parseSidebarPrefs(body);
    } catch (err) {
      if (err instanceof SidebarPrefsError) return c.json({ error: err.message, code: err.code }, 400);
      throw err;
    }
    await putSidebarPrefs(orgId, session.userId, prefs);
    const saved = await getSidebarPrefs(orgId, session.userId);
    return c.json({ sections: SIDEBAR_SECTIONS, ...saved.prefs, updatedAt: saved.updatedAt });
  });

  // Read-only twin of the POST below: finds the space, never makes it (and so
  // never re-asserts its privacy rows either; only the POST writes).
  app.get("/vaults/:vaultId/personal-space", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown workspace" }, 404);
    if (!(await orgRole(org, session.userId))) return c.json({ error: "Not a member of this workspace" }, 403);
    const space = await findPersonalSpace(vaultId, session.userId);
    if (!space) return c.json({ error: "No personal space in this workspace", code: "no_personal_space" }, 404);
    return c.json(space);
  });

  // Not gated on the `personal_space` feature: features never authorize. A
  // hidden feature only means the client does not offer the section.
  app.post("/vaults/:vaultId/personal-space", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown workspace" }, 404);
    if (!(await orgRole(org, session.userId))) return c.json({ error: "Not a member of this workspace" }, 403);
    const result = await ensurePersonalSpace(vaultId, org, session.userId);
    if (!result.ok) return c.json({ error: result.error, code: result.code }, result.status);
    if (result.created) deps.onRegistryChanged?.(vaultId, c.req.header(ORIGIN_HEADER) ?? null);
    if (result.denyRestored) {
      // The team just lost reach on everything inside: kick live editors like
      // a narrowing share does (shares.ts POST /shares), then let background
      // subscribers recompute.
      for (const d of await docsForResource("folder", result.folderId)) deps.disconnectDoc?.(d.vaultId, d.docId);
      deps.onAclChanged?.(vaultId);
    }
    return c.json({ folderId: result.folderId, path: result.path, created: result.created }, result.created ? 201 : 200);
  });

  return app;
}
