import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { pool } from "../../db/pool.js";
import { config } from "../../config.js";
import { canReadFolder } from "../../factory/access.js";
import { canCreateIn } from "../../permissions/http-gates.js";
import { orgRole, vaultOrg } from "../../permissions/lookup.js";
import { PROVIDERS, providerFor } from "../../sources/registry.js";
import { runSource, type RunDeps } from "../../sources/runner.js";
import { createSource, runView, sourceView, updateSource, viewerReports, type SourceRow } from "../../sources/store.js";
import { SourceError } from "../../sources/types.js";
import { getSession, type SessionInfo } from "../session.js";

/**
 * Connected sources over HTTP (session; org OWNER or ADMIN only — a member
 * gets 403, a non-member 404). Secrets are write-only: no response carries
 * one, only `hasSecret`.
 *
 * Two tiers on top of the role gate:
 *
 *   - DRIVE (run, upload, PATCH): the caller must be able to create in the
 *     source's target folder (`canCreateIn`, the check made when the target is
 *     set). A run writes with the creator's permissions, so nobody drives a
 *     source into a place they could not write themselves.
 *   - SEE (GET one, its runs, the list) and DELETE: `canCreateIn`, OR read
 *     access to the target folder, OR being the source's creator. A Read-only
 *     vault posture blocks `canCreateIn` for everyone, the creator included,
 *     and it must not hide a source from the people who set it up (or stop
 *     them removing it). An admin who can neither create in nor read the
 *     target (the creator's personal space, a denied folder) still gets 404,
 *     and the list leaves it out.
 *
 * Run reports name imported titles and docIds, so they never go wider than
 * the reader's access (`viewerReports`): a caller who cannot read the target
 * folder (only the creator can reach that state) gets `report: null`, and an
 * entry naming a note the caller cannot read loses its title and docId.
 *
 *   GET    /sources/providers                    the provider catalog
 *   POST   /sources        { vaultId, targetFolderId, provider, name, config, scheduleMinutes?, enabled?, deleteMissing? }
 *   GET    /sources?orgId=                        list
 *   GET    /sources/:id                           one + its 10 latest runs
 *   PATCH  /sources/:id    { name?, config?, targetFolderId?, scheduleMinutes?, enabled?, deleteMissing? }
 *   DELETE /sources/:id                           forget the source (imported notes stay)
 *   POST   /sources/:id/run                       run now, inline (pulling providers)
 *   POST   /sources/:id/upload                    run now with an uploaded export (raw zip body, capped)
 *   GET    /sources/:id/runs?limit=               run history
 */

export interface SourceRouteDeps extends RunDeps {
  /** Upload cap in bytes; defaults to SOURCES_UPLOAD_MAX_MB. */
  uploadMaxBytes?: number;
}

function errorResponse(c: Context, err: unknown) {
  if (err instanceof SourceError) return c.json({ error: err.message, code: err.code }, err.status);
  throw err;
}

async function requireManager(c: Context, orgId: string): Promise<{ session: SessionInfo } | Response> {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const role = await orgRole(orgId, session.userId);
  if (role === null) return c.json({ error: "Not found", code: "not_found" }, 404);
  if (role !== "owner" && role !== "admin") {
    return c.json({ error: "Only owners and admins manage sources", code: "not_admin" }, 403);
  }
  return { session };
}

/** The caller may create in the source's destination — the same gate as setting it. */
function canReachTarget(userId: string, source: SourceRow): Promise<boolean> {
  return canCreateIn(userId, source.vault_id, source.target_folder_id);
}

/** SEE / DELETE: see the module doc. */
async function canSeeSource(userId: string, source: SourceRow): Promise<boolean> {
  if (source.created_by === userId) return true;
  if (await canReachTarget(userId, source)) return true;
  return canReadFolder(userId, source.target_folder_id);
}

async function loadManaged(
  c: Context,
  tier: "drive" | "see",
): Promise<{ session: SessionInfo; source: SourceRow } | Response> {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const { rows } = await pool.query<SourceRow>("SELECT * FROM sources WHERE id = $1", [c.req.param("id")]);
  const source = rows[0];
  if (!source) return c.json({ error: "Unknown source", code: "not_found" }, 404);
  const gate = await requireManager(c, source.org_id);
  if (gate instanceof Response) return gate;
  if (tier === "drive" && !(await canReachTarget(session.userId, source))) {
    // Visible but not drivable (a Read-only posture): say so rather than 404.
    if (await canSeeSource(session.userId, source)) {
      return c.json({ error: "You cannot create notes in the target folder", code: "no_write_access" }, 403);
    }
    return c.json({ error: "Unknown source", code: "not_found" }, 404);
  }
  if (tier === "see" && !(await canSeeSource(session.userId, source))) {
    return c.json({ error: "Unknown source", code: "not_found" }, 404);
  }
  return { session, source };
}

export function createSourceRoutes(deps: SourceRouteDeps): Hono {
  const routes = new Hono();
  const maxBytes = deps.uploadMaxBytes ?? config.sourcesUploadMaxMb * 1024 * 1024;

  routes.get("/sources/providers", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    return c.json({
      providers: [...PROVIDERS.values()].map((p) => ({
        id: p.id,
        label: p.label,
        upload: p.upload,
        needsSecret: p.needsSecret,
      })),
      uploadMaxBytes: maxBytes,
    });
  });

  routes.post("/sources", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || typeof body.vaultId !== "string") {
      return c.json({ error: "vaultId is required", code: "invalid_body" }, 400);
    }
    const orgId = await vaultOrg(body.vaultId);
    if (!orgId) return c.json({ error: "Unknown workspace", code: "not_found" }, 404);
    const gate = await requireManager(c, orgId);
    if (gate instanceof Response) return gate;
    try {
      const row = await createSource({ userId: gate.session.userId, orgId, vaultId: body.vaultId, body }, deps);
      return c.json({ source: sourceView(row) }, 201);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  routes.get("/sources", async (c) => {
    const orgId = c.req.query("orgId");
    if (!orgId) return c.json({ error: "orgId is required", code: "invalid_query" }, 400);
    const gate = await requireManager(c, orgId);
    if (gate instanceof Response) return gate;
    const { rows } = await pool.query<SourceRow>(
      "SELECT * FROM sources WHERE org_id = $1 ORDER BY created_at, id",
      [orgId],
    );
    const visible: SourceRow[] = [];
    for (const row of rows) {
      if (await canSeeSource(gate.session.userId, row)) visible.push(row);
    }
    return c.json({ sources: visible.map(sourceView) });
  });

  routes.get("/sources/:id", async (c) => {
    const got = await loadManaged(c, "see");
    if (got instanceof Response) return got;
    const { rows } = await pool.query(
      "SELECT * FROM source_runs WHERE source_id = $1 ORDER BY id DESC LIMIT 10",
      [got.source.id],
    );
    const { rows: n } = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM source_items WHERE source_id = $1",
      [got.source.id],
    );
    const runs = await viewerReports(rows.map(runView), got.session.userId, got.source);
    return c.json({ source: sourceView(got.source), itemCount: Number(n[0].n), runs });
  });

  routes.patch("/sources/:id", async (c) => {
    const got = await loadManaged(c, "drive");
    if (got instanceof Response) return got;
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return c.json({ error: "Invalid body", code: "invalid_body" }, 400);
    try {
      const row = await updateSource(got.source, got.session.userId, body, deps);
      return c.json({ source: sourceView(row) });
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  routes.delete("/sources/:id", async (c) => {
    const got = await loadManaged(c, "see");
    if (got instanceof Response) return got;
    await pool.query("DELETE FROM sources WHERE id = $1", [got.source.id]);
    return c.json({ ok: true });
  });

  routes.post("/sources/:id/run", async (c) => {
    const got = await loadManaged(c, "drive");
    if (got instanceof Response) return got;
    if (!got.source.enabled) return c.json({ error: "This source is disabled", code: "disabled" }, 409);
    if (providerFor(got.source.provider)?.upload) {
      return c.json({ error: "This source imports an uploaded export: use /upload", code: "upload_required" }, 400);
    }
    try {
      const r = await runSource(got.source.id, { trigger: "manual", userId: got.session.userId }, deps);
      const [run] = await viewerReports([r], got.session.userId, got.source);
      return c.json({ run });
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  routes.post(
    "/sources/:id/upload",
    bodyLimit({
      maxSize: maxBytes,
      onError: (c) => c.json({ error: "The upload is larger than the limit", code: "upload_too_large" }, 413),
    }),
    async (c) => {
      const got = await loadManaged(c, "drive");
      if (got instanceof Response) return got;
      if (!got.source.enabled) return c.json({ error: "This source is disabled", code: "disabled" }, 409);
      const buf = Buffer.from(await c.req.arrayBuffer());
      if (buf.length > maxBytes) {
        return c.json({ error: "The upload is larger than the limit", code: "upload_too_large" }, 413);
      }
      if (!buf.length) return c.json({ error: "Empty upload", code: "upload_required" }, 400);
      try {
        const r = await runSource(got.source.id, { trigger: "upload", userId: got.session.userId, upload: buf }, deps);
        const [run] = await viewerReports([r], got.session.userId, got.source);
        return c.json({ run });
      } catch (err) {
        return errorResponse(c, err);
      }
    },
  );

  routes.get("/sources/:id/runs", async (c) => {
    const got = await loadManaged(c, "see");
    if (got instanceof Response) return got;
    const limit = Math.min(Math.max(Number.parseInt(c.req.query("limit") ?? "20", 10) || 20, 1), 100);
    const { rows } = await pool.query(
      "SELECT * FROM source_runs WHERE source_id = $1 ORDER BY id DESC LIMIT $2",
      [got.source.id, limit],
    );
    return c.json({ runs: await viewerReports(rows.map(runView), got.session.userId, got.source) });
  });

  return routes;
}
