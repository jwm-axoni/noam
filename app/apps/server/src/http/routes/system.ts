import { Hono } from "hono";
import type { Context } from "hono";
import { config } from "../../config.js";
import { getSession } from "../session.js";
import type { LiveConnection } from "../../sync/hocuspocus.js";
import { pendingIndexCount } from "../../index/indexer.js";
import { enqueueChunkBackfill, kickChunkBackfills, passageIndexStatus } from "../../index/chunk-backfill.js";
import { pool } from "../../db/pool.js";
import { systemAccess } from "../../system/access.js";
import { buildOverview } from "../../system/overview.js";
import { getProblem, listProblems, type ProblemLevel } from "../../system/problems.js";
import { recentLogLines } from "../../system/log.js";
import { supportSafe } from "../../system/redact.js";
import {
  AREA_LABELS,
  AUDIT_AREAS,
  auditActors,
  auditByUser,
  auditCsv,
  listAdminAudit,
  q,
  type AuditArea,
} from "../../system/audit.js";
import { listMetricsTokens, mintMetricsToken, revokeMetricsToken, METRICS_TOKEN_MIN } from "../../system/metrics.js";
import { readAlertSettings, writeAlertSettings } from "../../system/alerts.js";

/**
 * Settings > System (picked option B: one row, four tabs). Owner/admin only.
 *
 *   GET    /orgs/:orgId/system/access                  what this admin may see here
 *   GET    /orgs/:orgId/system/overview?days=30        server health (server admins)
 *   GET    /orgs/:orgId/system/problems?days=7&level=  grouped problems (server admins)
 *   GET    /orgs/:orgId/system/problems/:id            one, with its support text
 *   GET    /orgs/:orgId/system/log                     recent log lines, as a file
 *   GET    /orgs/:orgId/system/audit?days=&area=&actor=&cursor=&limit=
 *   GET    /orgs/:orgId/system/audit.csv?days=&area=&actor=
 *   GET    /orgs/:orgId/system/monitoring              /metrics address, tokens, log format
 *   POST   /orgs/:orgId/system/metrics-tokens {name}   plaintext once
 *   DELETE /orgs/:orgId/system/metrics-tokens/:id
 *   GET    /orgs/:orgId/system/alerts
 *   PUT    /orgs/:orgId/system/alerts {enabled, storagePct}
 *   GET    /orgs/:orgId/system/passage-index           chunk coverage + backfill progress
 *   POST   /orgs/:orgId/system/passage-index/backfill  queue / resume the backfill (202)
 *
 * The audit log is the workspace's; everything else is the server's and needs
 * `serverWide` (`system/access.ts`). That includes the passage index: its note
 * counts cover every note, My notes and item-Private ones included, so a
 * workspace admin who is not a server admin could count pages they may not
 * read (like the overview's search backlog, it is index health).
 */

export interface SystemRouteDeps {
  liveConnections?: () => LiveConnection[];
}

const LEVELS: readonly ProblemLevel[] = ["warning", "error", "crash"];

function intParam(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

export function createSystemRoutes(deps: SystemRouteDeps = {}): Hono {
  const app = new Hono();

  async function gate(c: Context, needServer: boolean) {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId") as string;
    const access = await systemAccess(session.userId, orgId);
    if (!access.ok) return c.json({ error: access.error }, access.status);
    if (needServer && !access.serverWide) {
      return c.json({ error: "system_admin_required", reason: access.serverWideReason }, 403);
    }
    return { userId: session.userId, orgId, access };
  }

  app.get("/orgs/:orgId/system/access", async (c) => {
    const g = await gate(c, false);
    if (g instanceof Response) return g;
    return c.json({ role: g.access.role, serverWide: g.access.serverWide, reason: g.access.serverWideReason });
  });

  app.get("/orgs/:orgId/system/overview", async (c) => {
    const g = await gate(c, true);
    if (g instanceof Response) return g;
    const overview = await buildOverview({
      liveConnections: deps.liveConnections?.() ?? [],
      searchPending: pendingIndexCount(),
      days: intParam(c.req.query("days"), 30, 7, 90),
    });
    return c.json(overview);
  });

  app.get("/orgs/:orgId/system/problems", async (c) => {
    const g = await gate(c, true);
    if (g instanceof Response) return g;
    const levelRaw = c.req.query("level");
    if (levelRaw && !LEVELS.includes(levelRaw as ProblemLevel)) return c.json({ error: "invalid_level" }, 400);
    const days = intParam(c.req.query("days"), 7, 1, 90);
    const problems = await listProblems({ days, level: (levelRaw as ProblemLevel) || null });
    return c.json({ days, problems });
  });

  app.get("/orgs/:orgId/system/problems/:id", async (c) => {
    const g = await gate(c, true);
    if (g instanceof Response) return g;
    const p = await getProblem(c.req.param("id"));
    if (!p) return c.json({ error: "problem_not_found" }, 404);
    return c.json(p);
  });

  app.get("/orgs/:orgId/system/log", async (c) => {
    const g = await gate(c, true);
    if (g instanceof Response) return g;
    const lines = recentLogLines(24 * 60 * 60_000).map(supportSafe);
    const head = `# Noam server log, this instance, last 24 hours (at most 2000 lines). Secrets and emails removed.\n`;
    c.header("content-type", "application/x-ndjson; charset=utf-8");
    c.header("content-disposition", `attachment; filename="noam-log-${new Date().toISOString().slice(0, 10)}.ndjson"`);
    c.header("cache-control", "no-store");
    return c.body(head + lines.join("\n") + (lines.length ? "\n" : ""));
  });

  function auditQuery(c: Context, orgId: string, limit: number) {
    const areaRaw = c.req.query("area");
    if (areaRaw && !AUDIT_AREAS.includes(areaRaw as AuditArea)) return null;
    const actor = c.req.query("actor");
    return {
      orgId,
      days: intParam(c.req.query("days"), 30, 1, 3650),
      area: (areaRaw as AuditArea) || null,
      actorId: actor && actor.length <= 200 ? actor : null,
      before: c.req.query("cursor") ?? null,
      limit,
    };
  }

  app.get("/orgs/:orgId/system/audit", async (c) => {
    const g = await gate(c, false);
    if (g instanceof Response) return g;
    const qy = auditQuery(c, g.orgId, intParam(c.req.query("limit"), 50, 1, 200));
    if (!qy) return c.json({ error: "invalid_area" }, 400);
    const page = await listAdminAudit(qy);
    return c.json({
      ...page,
      actors: await auditActors(g.orgId, qy.days),
      areas: AUDIT_AREAS.map((a) => ({ id: a, label: AREA_LABELS[a] })),
      retentionDays: config.adminAuditRetentionDays,
    });
  });

  app.get("/orgs/:orgId/system/audit.csv", async (c) => {
    const g = await gate(c, false);
    if (g instanceof Response) return g;
    const qy = auditQuery(c, g.orgId, 500);
    if (!qy) return c.json({ error: "invalid_area" }, 400);
    const rows = [];
    let cursor: string | null = null;
    // Up to 20,000 rows, newest first.
    for (let i = 0; i < 40; i++) {
      const page = await listAdminAudit({ ...qy, before: cursor });
      rows.push(...page.items);
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    c.header("content-type", "text/csv; charset=utf-8");
    c.header("content-disposition", `attachment; filename="noam-audit-log-${new Date().toISOString().slice(0, 10)}.csv"`);
    c.header("cache-control", "no-store");
    return c.body(auditCsv(rows));
  });

  // The passage index (index/chunks.ts): counts only, for this workspace's
  // vaults, to server admins (the counts include notes nobody else may read).
  app.get("/orgs/:orgId/system/passage-index", async (c) => {
    const g = await gate(c, true);
    if (g instanceof Response) return g;
    return c.json(await passageIndexStatus(g.orgId));
  });

  // Queue every vault of the workspace whose backfill is done or never ran, and
  // resume any that stopped. Idempotent: a queued or running one keeps its cursor.
  app.post("/orgs/:orgId/system/passage-index/backfill", async (c) => {
    const g = await gate(c, true);
    if (g instanceof Response) return g;
    const { rows } = await pool.query<{ id: string }>("SELECT id FROM vaults WHERE organization_id = $1", [g.orgId]);
    const queued = await enqueueChunkBackfill(rows.map((r) => r.id));
    if (queued.length > 0) {
      await auditByUser(g.userId, {
        orgId: g.orgId,
        area: "system",
        action: "passage_index.backfill",
        summary: "Started indexing search passages for this workspace",
        target: { type: "workspace", id: g.orgId },
        details: { vaults: queued.length },
      });
    }
    // In the background; `kickChunkBackfills` hands back the drain already running.
    void kickChunkBackfills();
    return c.json({ queued: queued.length, status: await passageIndexStatus(g.orgId) }, 202);
  });

  app.get("/orgs/:orgId/system/monitoring", async (c) => {
    const g = await gate(c, true);
    if (g instanceof Response) return g;
    return c.json({
      metricsUrl: `${config.betterAuthUrl.replace(/\/+$/, "")}/metrics`,
      envTokenSet: (config.metricsToken?.length ?? 0) >= METRICS_TOKEN_MIN,
      tokens: await listMetricsTokens(),
      logFormat: config.logFormat,
      logLevel: config.logLevel,
      storageLimitGb: config.storageLimitGb,
      sampleMinutes: config.systemSampleMinutes,
    });
  });

  app.post("/orgs/:orgId/system/metrics-tokens", async (c) => {
    const g = await gate(c, true);
    if (g instanceof Response) return g;
    const b = (await c.req.json().catch(() => ({}))) as { name?: unknown };
    const name = typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 80) : "Monitoring";
    if (/[\u0000-\u001f]/.test(name)) return c.json({ error: "invalid_name" }, 400);
    const minted = await mintMetricsToken(name, g.userId);
    await auditByUser(g.userId, {
      orgId: g.orgId,
      area: "system",
      action: "metrics_token.create",
      summary: `Created metrics token ${q(name)}`,
      target: { type: "metrics_token", id: minted.id },
      details: { prefix: minted.prefix },
    });
    c.header("cache-control", "no-store");
    return c.json(minted, 201);
  });

  app.delete("/orgs/:orgId/system/metrics-tokens/:id", async (c) => {
    const g = await gate(c, true);
    if (g instanceof Response) return g;
    const id = c.req.param("id");
    const gone = await revokeMetricsToken(id);
    if (!gone) return c.json({ error: "token_not_found" }, 404);
    await auditByUser(g.userId, {
      orgId: g.orgId,
      area: "system",
      action: "metrics_token.revoke",
      summary: `Revoked metrics token ${q(gone.name)}`,
      target: { type: "metrics_token", id },
    });
    return c.json({ ok: true });
  });

  app.get("/orgs/:orgId/system/alerts", async (c) => {
    const g = await gate(c, true);
    if (g instanceof Response) return g;
    return c.json(await readAlertSettings());
  });

  app.put("/orgs/:orgId/system/alerts", async (c) => {
    const g = await gate(c, true);
    if (g instanceof Response) return g;
    const b = (await c.req.json().catch(() => ({}))) as { enabled?: unknown; storagePct?: unknown };
    if (typeof b.enabled !== "boolean") return c.json({ error: "invalid_enabled" }, 400);
    const pct = b.storagePct === undefined ? 80 : b.storagePct;
    if (typeof pct !== "number" || !Number.isInteger(pct) || pct < 50 || pct > 99) {
      return c.json({ error: "invalid_storage_pct", reason: "A whole percent from 50 to 99" }, 400);
    }
    const before = await readAlertSettings();
    const after = await writeAlertSettings(b.enabled, pct, g.userId);
    if (before.enabled !== after.enabled || before.storagePct !== after.storagePct) {
      await auditByUser(g.userId, {
        orgId: g.orgId,
        area: "system",
        action: "alerts.update",
        summary: after.enabled
          ? `Turned on system alerts at ${after.storagePct}% storage`
          : "Turned off system alerts",
        details: { enabled: after.enabled, storagePct: after.storagePct },
      });
    }
    return c.json(after);
  });

  return app;
}
