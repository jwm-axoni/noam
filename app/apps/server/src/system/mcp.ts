import { McpToolError, type McpContext } from "../mcp/service.js";
import { mcpScopeIsVaultWide } from "../permissions/mcp-access.js";
import { pool } from "../db/pool.js";
import { pendingIndexCount } from "../index/indexer.js";
import { systemAccess } from "./access.js";
import { buildOverview } from "./overview.js";
import { listProblems, type ProblemLevel } from "./problems.js";
import { AUDIT_AREAS, listAdminAudit, type AuditArea } from "./audit.js";
import type { LiveConnection } from "../sync/hocuspocus.js";
import { passageIndexStatus } from "../index/chunk-backfill.js";
import { embeddingStatus } from "../index/embedding-status.js";

/**
 * Read-only MCP tools for Settings > System: get_system_health,
 * list_system_problems, list_admin_audit, get_index_health. They answer what the page shows,
 * to the same people: the credential's person must be an owner or admin of
 * the workspace (server health also needs `serverWide`, `access.ts`). A
 * service identity and the Ask get nothing (no person behind them), and an
 * agent token must reach the whole workspace: admin records are not a
 * folder's content, so a token scoped to part of the workspace does not get
 * them. No secrets, no page text; problems carry their scrubbed message only
 * (no support block, no stack).
 */

let liveConnections: () => LiveConnection[] = () => [];
/** index.ts / app wiring hands the live socket list over (optional). */
export function setSystemMcpLiveConnections(fn: () => LiveConnection[]): void {
  liveConnections = fn;
}

async function gate(ctx: McpContext, needServer: boolean) {
  const { auth } = ctx;
  if (auth.kind === "service" || auth.channel === "ask") {
    throw new McpToolError("System records are for a workspace's admins; this credential has no person behind it", { code: "forbidden" });
  }
  // An agent token must reach every collection of the workspace whole; a
  // person's own token or OAuth is decided by their role alone below.
  const { rows: vaults } = await pool.query<{ id: string }>(`SELECT id FROM vaults WHERE organization_id = $1`, [
    auth.organizationId,
  ]);
  const wide = await Promise.all(vaults.map((v) => mcpScopeIsVaultWide(auth, v.id)));
  if (wide.some((w) => !w)) {
    throw new McpToolError("This token reaches only part of the workspace, so it cannot read system records", { code: "forbidden" });
  }
  const access = await systemAccess(auth.userId, auth.organizationId);
  if (!access.ok) throw new McpToolError("Only a workspace owner or admin, or an agent one of them set up, can read this", { code: "forbidden" });
  if (needServer && !access.serverWide) throw new McpToolError(access.serverWideReason ?? "Server health is not available", { code: "forbidden" });
  return access;
}

export async function getSystemHealthTool(ctx: McpContext) {
  await gate(ctx, true);
  const o = await buildOverview({ liveConnections: liveConnections(), searchPending: pendingIndexCount(), days: 30 });
  return {
    status: o.status,
    needsAttention: o.attention.map((a) => a.text),
    version: o.version,
    uptimeSeconds: o.uptimeSeconds,
    cpu: o.cpu,
    memory: o.memory,
    storage: o.storage,
    background: o.background.map((b) => ({ what: b.label, state: b.tone, text: b.text })),
    problems: o.problems,
    history: o.history,
  };
}

const LEVELS: readonly ProblemLevel[] = ["warning", "error", "crash"];

export async function listSystemProblemsTool(ctx: McpContext, args: { days?: unknown; level?: unknown }) {
  await gate(ctx, true);
  const days = typeof args.days === "number" && Number.isInteger(args.days) ? Math.min(Math.max(args.days, 1), 90) : 7;
  if (args.level !== undefined && args.level !== null && !LEVELS.includes(args.level as ProblemLevel)) {
    throw new McpToolError("level is warning, error or crash", { code: "invalid" });
  }
  const problems = await listProblems({ days, level: (args.level as ProblemLevel | undefined) ?? null });
  return {
    days,
    problems: problems.map((p) => ({
      id: p.id,
      level: p.level,
      where: p.where,
      title: p.title,
      message: p.message,
      timesInWindow: p.count,
      today: p.today,
      firstSeen: p.firstSeen,
      lastSeen: p.lastSeen,
      means: p.hint?.means ?? null,
      likelyFix: p.hint?.fix ?? null,
    })),
  };
}

export async function listAdminAuditTool(ctx: McpContext, args: { days?: unknown; area?: unknown; cursor?: unknown; limit?: unknown }) {
  await gate(ctx, false);
  if (args.area !== undefined && args.area !== null && !AUDIT_AREAS.includes(args.area as AuditArea)) {
    throw new McpToolError(`area is one of ${AUDIT_AREAS.join(", ")}`, { code: "invalid" });
  }
  const page = await listAdminAudit({
    orgId: ctx.auth.organizationId,
    days: typeof args.days === "number" && Number.isFinite(args.days) ? Math.floor(args.days) : 30,
    area: (args.area as AuditArea | undefined) ?? null,
    before: typeof args.cursor === "string" ? args.cursor : null,
    limit: typeof args.limit === "number" ? Math.min(Math.max(1, Math.floor(args.limit)), 200) : 50,
  });
  return {
    entries: page.items.map((r) => ({ at: r.at, who: r.actor.name, whoKind: r.actor.kind, area: r.areaLabel, what: r.summary, action: r.action, target: r.target })),
    nextCursor: page.nextCursor,
  };
}

/**
 * The workspace's search index health: the passage index (chunk coverage and
 * its backfill) and meaning search (the chosen embedder, whether pgvector is
 * there, whether vector search is ready, how many chunks are embedded, waiting,
 * kept keyword-only by egress rules or failing, and the last error as a code).
 * Needs a server admin (`serverWide`), like Settings › System's passage index:
 * its counts cover every note, My notes and item-Private ones included.
 * Counts only: never a vector, a page's title or text, the API key or the
 * endpoint URL.
 */
export async function getIndexHealthTool(ctx: McpContext) {
  await gate(ctx, true);
  const orgId = ctx.auth.organizationId;
  const passages = await passageIndexStatus(orgId);
  const e = await embeddingStatus(orgId);
  return {
    passageIndex: {
      status: passages.status,
      chunkerVersion: passages.chunkerVersion,
      notes: passages.notes,
      notesChunked: passages.liveChunked,
      approvedNotes: passages.approvedNotes,
      approvedChunked: passages.approvedChunked,
      chunks: passages.chunks,
      pending: passages.pending,
    },
    meaningSearch: {
      enabled: e.enabled,
      provider: { adapter: e.provider.adapter, model: e.provider.model, dim: e.provider.dim, external: e.provider.isExternal },
      pgvectorAvailable: e.pgvectorAvailable,
      semanticReady: e.semanticReady,
      notReadyBecause: e.semanticReason,
      reembedRequired: e.reembedRequired,
      vectorsPurgeAfter: e.vectorsPurgeAfter,
      chunks: e.chunks,
      progress: e.progress,
      worker: { working: e.worker.leaseHeld, lastRunAt: e.worker.lastRunAt, nextRunAt: e.worker.nextRunAt, lastError: e.worker.lastError },
      lastError: e.lastError,
      lastErrorAt: e.lastErrorAt,
    },
  };
}
