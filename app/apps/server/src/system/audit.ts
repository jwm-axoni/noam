import type pg from "pg";
import { pool } from "../db/pool.js";
import { config } from "../config.js";
import { redact } from "./redact.js";

type Queryable = Pick<pg.Pool, "query">;

/**
 * The admin audit log: who changed a workspace's settings, permissions,
 * members, sign-in, tokens, verification or egress rules, and when.
 *
 * One writer, `recordAdminAudit`, called by each admin route AFTER its change
 * committed. It never throws: a failed audit write is logged as a problem and
 * the change stands (the change is already made; failing the request would
 * only make the person retry it). The table is append-only (migration 056).
 *
 * `summary` is the line people read ("Made the space “Finance” private"),
 * written by the route in plain words. `details` holds the ids and values an
 * auditor may want, never a token, password or page text (`redact`).
 *
 * Page views and edits are NOT here: that is usage, not administration.
 */

export type AuditArea =
  | "members"
  | "permissions"
  | "sharing"
  | "tokens"
  | "agents"
  | "sign_in"
  | "egress"
  | "verification"
  | "settings"
  | "groups"
  | "billing"
  | "system";

export const AUDIT_AREAS: readonly AuditArea[] = [
  "members",
  "permissions",
  "sharing",
  "tokens",
  "agents",
  "sign_in",
  "egress",
  "verification",
  "settings",
  "groups",
  "billing",
  "system",
];

export const AREA_LABELS: Record<AuditArea, string> = {
  members: "Members",
  permissions: "Permissions",
  sharing: "Sharing",
  tokens: "Tokens",
  agents: "Agents",
  sign_in: "Sign-in",
  egress: "Egress",
  verification: "Verification",
  settings: "Settings",
  groups: "Groups",
  billing: "Billing",
  system: "System",
};

export interface AuditActor {
  kind: "user" | "agent" | "service" | "directory" | "system";
  id: string | null;
  name: string;
}

export interface AuditEntry {
  orgId: string;
  actor: AuditActor;
  area: AuditArea;
  action: string;
  summary: string;
  target?: { type: string; id: string } | null;
  details?: Record<string, unknown>;
}

/** A signed-in person, named as the workspace knows them. */
export async function userActor(userId: string, db: Queryable = pool): Promise<AuditActor> {
  // Never throws: a lookup that fails must not fail the change being recorded.
  const r = await db
    .query<{ name: string | null; email: string }>(`SELECT name, email FROM "user" WHERE id = $1`, [userId])
    .then((res) => res.rows[0])
    .catch(() => undefined);
  return { kind: "user", id: userId, name: (r?.name?.trim() || r?.email || "Someone").slice(0, 200) };
}

export const DIRECTORY_ACTOR: AuditActor = { kind: "directory", id: null, name: "Directory sync" };

/** Quote a name for a summary line. */
export function q(name: string | null | undefined): string {
  const s = (name ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
  return `“${s || "untitled"}”`;
}

export async function recordAdminAudit(e: AuditEntry, db: Queryable = pool): Promise<void> {
  try {
    await db.query(
      `INSERT INTO admin_audit (org_id, actor_kind, actor_id, actor_name, area, action, summary, target_type, target_id, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        e.orgId,
        e.actor.kind,
        e.actor.id,
        e.actor.name.slice(0, 200),
        e.area,
        e.action.slice(0, 80),
        e.summary.slice(0, 500),
        e.target?.type ?? null,
        e.target?.id ?? null,
        JSON.stringify(redact(e.details ?? {})),
      ],
    );
  } catch (err) {
    console.error(`[admin-audit] could not record ${e.action}:`, err);
  }
  maybePrune();
}

/** Convenience: the actor is a signed-in user. */
export async function auditByUser(userId: string, e: Omit<AuditEntry, "actor">): Promise<void> {
  try {
    await recordAdminAudit({ ...e, actor: await userActor(userId) });
  } catch (err) {
    console.error(`[admin-audit] could not record ${e.action}:`, err);
  }
}

let lastPrune = 0;
function maybePrune(): void {
  const now = Date.now();
  if (now - lastPrune < 6 * 60 * 60_000) return;
  lastPrune = now;
  pool
    .query(`DELETE FROM admin_audit WHERE at < now() - make_interval(days => $1)`, [config.adminAuditRetentionDays])
    .catch((err) => console.error("[admin-audit] retention prune failed:", err));
}

export interface AuditRow {
  id: string;
  at: string;
  actor: { kind: AuditActor["kind"]; id: string | null; name: string };
  area: AuditArea;
  areaLabel: string;
  action: string;
  summary: string;
  target: { type: string; id: string } | null;
  details: Record<string, unknown>;
}

export interface AuditQuery {
  orgId: string;
  days?: number;
  area?: AuditArea | null;
  actorId?: string | null;
  /** id of the last row of the previous page. */
  before?: string | null;
  limit?: number;
}

export async function listAdminAudit(qy: AuditQuery): Promise<{ items: AuditRow[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(1, qy.limit ?? 50), 500);
  const days = Math.min(Math.max(1, qy.days ?? 30), 3650);
  const before = qy.before && /^\d{1,18}$/.test(qy.before) ? qy.before : null;
  const { rows } = await pool.query(
    `SELECT id, at, actor_kind, actor_id, actor_name, area, action, summary, target_type, target_id, details
       FROM admin_audit
      WHERE org_id = $1 AND at >= now() - make_interval(days => $2)
        AND ($3::text IS NULL OR area = $3)
        AND ($4::text IS NULL OR actor_id = $4)
        AND ($5::bigint IS NULL OR id < $5)
      ORDER BY id DESC
      LIMIT $6`,
    [qy.orgId, days, qy.area ?? null, qy.actorId ?? null, before, limit + 1],
  );
  const more = rows.length > limit;
  const items = rows.slice(0, limit).map(
    (r): AuditRow => ({
      id: String(r.id),
      at: (r.at as Date).toISOString(),
      actor: { kind: r.actor_kind, id: r.actor_id, name: r.actor_name },
      area: r.area,
      areaLabel: AREA_LABELS[r.area as AuditArea] ?? r.area,
      action: r.action,
      summary: r.summary,
      target: r.target_type && r.target_id ? { type: r.target_type, id: r.target_id } : null,
      details: r.details ?? {},
    }),
  );
  return { items, nextCursor: more ? items[items.length - 1].id : null };
}

/** Who appears in a workspace's log (the "Anyone" filter). */
export async function auditActors(orgId: string, days: number): Promise<Array<{ id: string; name: string }>> {
  const { rows } = await pool.query<{ actor_id: string; actor_name: string }>(
    `SELECT DISTINCT ON (actor_id) actor_id, actor_name FROM admin_audit
      WHERE org_id = $1 AND actor_id IS NOT NULL AND at >= now() - make_interval(days => $2)
      ORDER BY actor_id, at DESC`,
    [orgId, Math.min(Math.max(1, days), 3650)],
  );
  return rows.map((r) => ({ id: r.actor_id, name: r.actor_name })).sort((a, b) => a.name.localeCompare(b.name));
}

function csvCell(v: string): string {
  // A leading = + - @ would run as a formula in a spreadsheet.
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function auditCsv(rows: AuditRow[]): string {
  const head = ["When (UTC)", "Who", "Kind", "Area", "What changed", "Action", "Target type", "Target id"];
  const lines = [head.join(",")];
  for (const r of rows) {
    lines.push(
      [r.at, r.actor.name, r.actor.kind, r.areaLabel, r.summary, r.action, r.target?.type ?? "", r.target?.id ?? ""]
        .map(csvCell)
        .join(","),
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}

/** A person's display name for a summary line ("Alex Kim"), falling back to their email. */
export async function personName(userId: string): Promise<string> {
  return (await userActor(userId)).name;
}
