import { Hono } from "hono";
import type { Context } from "hono";
import { getSession } from "../session.js";
import { systemAccess } from "../../system/access.js";
import { auditByUser, q } from "../../system/audit.js";
import {
  EmbeddingSettingsError,
  parsePatch,
  readEmbeddingSettings,
  updateEmbeddingSettings,
  type UpdateOptions,
} from "../../index/embedding-settings.js";
import { embeddingStatus } from "../../index/embedding-status.js";
import { kickEmbeddingWorker } from "../../index/embedding-worker.js";

/**
 * Meaning search for a workspace (issue #201), owner/admin only. No UI yet:
 * the setup screen waits on picked mockups.
 *
 *   GET /api/orgs/:orgId/embeddings/settings   the switch and the chosen embedder (never the key: `hasApiKey`)
 *   PUT /api/orgs/:orgId/embeddings/settings   change them (an omitted field is kept; `apiKey: null` removes it)
 *   GET /api/orgs/:orgId/embeddings/status     provider, pgvector, readiness, chunk counts, worker, last error
 *
 * Anonymous 401; not a member 404; a member 403. The status also needs a
 * SERVER admin (`system/access.ts serverWide`, 403 `system_admin_required`),
 * like Settings › System's passage index: its chunk counts cover every note,
 * My notes and item-Private ones included. Every change writes one
 * admin audit row (area System). No response ever carries a vector, a page's
 * title or text, or the key.
 */

export interface EmbeddingRouteDeps {
  /** Tests: the transport rules and purge grace a PUT applies. */
  update?: Omit<UpdateOptions, "db">;
}

const BODY_LIMIT = 8 * 1024;

export function createEmbeddingRoutes(deps: EmbeddingRouteDeps = {}): Hono {
  const app = new Hono();

  async function gate(c: Context, needServer = false) {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId") as string;
    const access = await systemAccess(session.userId, orgId);
    if (!access.ok) return c.json({ error: access.error }, access.status);
    if (needServer && !access.serverWide) {
      return c.json({ error: "system_admin_required", reason: access.serverWideReason }, 403);
    }
    return { userId: session.userId, orgId };
  }

  app.get("/orgs/:orgId/embeddings/settings", async (c) => {
    const g = await gate(c);
    if (g instanceof Response) return g;
    c.header("cache-control", "no-store");
    return c.json(await readEmbeddingSettings(g.orgId));
  });

  app.put("/orgs/:orgId/embeddings/settings", async (c) => {
    const g = await gate(c);
    if (g instanceof Response) return g;
    const raw = await c.req.text();
    if (raw.length > BODY_LIMIT) return c.json({ error: "body_too_large" }, 413);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.json({ error: "invalid_body" }, 400);
    }
    let change;
    try {
      change = await updateEmbeddingSettings(g.orgId, parsePatch(body), g.userId, deps.update);
    } catch (err) {
      if (err instanceof EmbeddingSettingsError) return c.json({ error: err.code }, 400);
      throw err;
    }
    const v = change.view;
    const what =
      change.changed.switch === "on"
        ? `Turned on meaning search with ${v.adapter === "local" ? "the built-in model" : "an external endpoint"} ${q(v.model ?? "")}`
        : change.changed.switch === "off"
          ? "Turned off meaning search; the vectors are deleted after the grace period"
          : change.changed.embedder
            ? `Changed the meaning search embedder to ${q(v.model ?? "none")}`
            : change.changed.key === "set"
              ? "Replaced the meaning search API key"
              : change.changed.key === "removed"
                ? "Removed the meaning search API key"
                : null;
    if (what) {
      await auditByUser(g.userId, {
        orgId: g.orgId,
        area: "system",
        action: "embeddings.update",
        summary: what,
        target: { type: "workspace", id: g.orgId },
        // Never the key, the URL's secrets or any text: what was chosen.
        details: {
          enabled: v.enabled,
          adapter: v.adapter,
          model: v.model,
          external: v.isExternal,
          fingerprint: v.fingerprint,
          vectorsCleared: change.cleared,
        },
      });
    }
    kickEmbeddingWorker();
    c.header("cache-control", "no-store");
    return c.json(v);
  });

  app.get("/orgs/:orgId/embeddings/status", async (c) => {
    const g = await gate(c, true);
    if (g instanceof Response) return g;
    c.header("cache-control", "no-store");
    return c.json(await embeddingStatus(g.orgId));
  });

  return app;
}
