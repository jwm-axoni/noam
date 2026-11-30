import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { pool } from "../db/pool.js";
import { config } from "../config.js";
import { eventLoopDelayP99, storageNow, vitalsNow } from "./stats.js";
import { serverVersion } from "./version.js";

/**
 * GET /metrics: Prometheus text format, for Grafana, Datadog, Prometheus or
 * any scraper. Bearer-protected: `METRICS_TOKEN`, or a token minted in
 * Settings > System > Connect monitoring (`system_tokens`, sha256 only).
 *
 * What it exports is numbers about the server only: CPU, memory, storage,
 * connections, request counts and speed, problem counts. No names, no page
 * text, no per-workspace data. Request metrics are labelled by method and
 * status class only (never by path), so the series count stays fixed.
 */

// ── request counters (this process) ─────────────────────────────────────────
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const requests = new Map<string, number>();
const durationBuckets = new Array<number>(BUCKETS.length).fill(0);
let durationSum = 0;
let durationCount = 0;

export function observeRequest(method: string, status: number, seconds: number): void {
  const m = ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method) ? method : "OTHER";
  const key = `${m}|${Math.floor(status / 100)}xx`;
  requests.set(key, (requests.get(key) ?? 0) + 1);
  durationSum += seconds;
  durationCount += 1;
  for (let i = 0; i < BUCKETS.length; i++) if (seconds <= BUCKETS[i]) durationBuckets[i] += 1;
}

export function requestMetricsMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    const start = process.hrtime.bigint();
    try {
      await next();
    } finally {
      const s = Number(process.hrtime.bigint() - start) / 1e9;
      observeRequest(c.req.method, c.res?.status ?? 500, s);
    }
  };
}

/** Test hook. */
export function resetRequestMetrics(): void {
  requests.clear();
  durationBuckets.fill(0);
  durationSum = 0;
  durationCount = 0;
}

// ── tokens ───────────────────────────────────────────────────────────────────
export const METRICS_TOKEN_PREFIX = "nmx_";
export const METRICS_TOKEN_MIN = 16;

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export async function mintMetricsToken(name: string, createdBy: string): Promise<{ id: string; token: string; prefix: string; name: string; createdAt: string }> {
  const token = `${METRICS_TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
  const id = randomUUID();
  const prefix = token.slice(0, 10);
  const { rows } = await pool.query<{ created_at: Date }>(
    `INSERT INTO system_tokens (id, name, prefix, token_hash, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING created_at`,
    [id, name, prefix, sha256(token), createdBy],
  );
  return { id, token, prefix, name, createdAt: rows[0].created_at.toISOString() };
}

export async function listMetricsTokens(): Promise<
  Array<{ id: string; name: string; prefix: string; createdAt: string; createdBy: string | null; lastUsedAt: string | null }>
> {
  const { rows } = await pool.query(
    `SELECT t.id, t.name, t.prefix, t.created_at, t.last_used_at, u.name AS by_name, u.email AS by_email
       FROM system_tokens t LEFT JOIN "user" u ON u.id = t.created_by
      WHERE t.revoked_at IS NULL ORDER BY t.created_at DESC`,
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    createdAt: (r.created_at as Date).toISOString(),
    createdBy: r.by_name || r.by_email || null,
    lastUsedAt: r.last_used_at ? (r.last_used_at as Date).toISOString() : null,
  }));
}

export async function revokeMetricsToken(id: string): Promise<{ name: string } | null> {
  const { rows } = await pool.query<{ name: string }>(
    `UPDATE system_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING name`,
    [id],
  );
  return rows[0] ?? null;
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(sha256(a));
  const y = Buffer.from(sha256(b));
  return timingSafeEqual(x, y);
}

/** Does this Authorization header carry a live metrics token? */
export async function metricsAuthorized(header: string | undefined): Promise<boolean> {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  if (!m) return false;
  const token = m[1];
  // A short METRICS_TOKEN is guessable, so it is never accepted (DEPLOY.md: at least 16 characters).
  if (config.metricsToken && config.metricsToken.length >= METRICS_TOKEN_MIN && sameSecret(token, config.metricsToken)) return true;
  if (!token.startsWith(METRICS_TOKEN_PREFIX)) return false;
  const { rows } = await pool.query<{ id: string }>(
    `UPDATE system_tokens SET last_used_at = now()
      WHERE token_hash = $1 AND revoked_at IS NULL
        AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')
      RETURNING id`,
    [sha256(token)],
  );
  if (rows[0]) return true;
  // Used within the last minute (so not re-stamped): still valid if live.
  const { rows: live } = await pool.query(`SELECT 1 FROM system_tokens WHERE token_hash = $1 AND revoked_at IS NULL`, [
    sha256(token),
  ]);
  return live.length > 0;
}

// ── the exposition ───────────────────────────────────────────────────────────
function esc(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

export interface MetricsInputs {
  liveConnections: number;
  searchPending: number;
}

export async function renderMetrics(inputs: MetricsInputs): Promise<string> {
  const v = vitalsNow();
  const s = await storageNow();
  const { rows: problems } = await pool.query<{ level: string; area: string; n: string }>(
    `SELECT level, area, sum(count) AS n FROM system_problems GROUP BY level, area ORDER BY level, area`,
  );
  const lines: string[] = [];
  const gauge = (name: string, help: string, value: number, type = "gauge") => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, `${name} ${Number.isFinite(value) ? value : 0}`);
  };
  lines.push("# HELP noam_build_info The Noam version this server runs.", "# TYPE noam_build_info gauge");
  lines.push(`noam_build_info{version="${esc(serverVersion())}",node="${esc(process.versions.node)}"} 1`);
  gauge("noam_up", "1 while the server answers.", 1);
  gauge("noam_uptime_seconds", "Seconds since this process started.", v.uptimeSeconds);
  gauge("noam_cpu_usage_ratio", "This process's share of its usable cores, 0 to 1, over the last 15 s.", v.cpuPct / 100);
  gauge("noam_cpu_cores", "Cores this process may use (cgroup quota or all cores).", v.cpuCores);
  gauge("process_resident_memory_bytes", "Resident memory of this process.", v.rssBytes);
  gauge("noam_memory_limit_bytes", "Memory this process may use (cgroup limit or host RAM).", v.memLimitBytes);
  gauge("nodejs_heap_used_bytes", "V8 heap in use.", v.heapUsedBytes);
  gauge("nodejs_heap_limit_bytes", "V8 heap cap (--max-old-space-size).", v.heapLimitBytes);
  gauge("nodejs_eventloop_delay_p99_seconds", "p99 event loop delay since the last scrape.", eventLoopDelayP99());
  gauge("noam_database_bytes", "Size of the Postgres database (pages, history and files).", s.dbBytes);
  gauge("noam_files_bytes", "Uploaded files and images, stored in the database.", s.filesBytes);
  gauge("noam_history_bytes", "Page history (edit log, snapshots, versions).", s.historyBytes);
  if (config.storageLimitGb) gauge("noam_storage_limit_bytes", "STORAGE_LIMIT_GB, as bytes.", config.storageLimitGb * 1024 ** 3);
  gauge("noam_live_connections", "Open live-editing connections on this process.", inputs.liveConnections);
  gauge("noam_search_index_pending", "Pages waiting to be re-indexed on this process.", inputs.searchPending);

  lines.push("# HELP noam_http_requests_total HTTP requests answered by this process.", "# TYPE noam_http_requests_total counter");
  for (const [key, n] of [...requests.entries()].sort()) {
    const [method, status] = key.split("|");
    lines.push(`noam_http_requests_total{method="${method}",status="${status}"} ${n}`);
  }
  lines.push(
    "# HELP noam_http_request_duration_seconds How long HTTP requests took.",
    "# TYPE noam_http_request_duration_seconds histogram",
  );
  BUCKETS.forEach((b, i) => lines.push(`noam_http_request_duration_seconds_bucket{le="${b}"} ${durationBuckets[i]}`));
  lines.push(`noam_http_request_duration_seconds_bucket{le="+Inf"} ${durationCount}`);
  lines.push(`noam_http_request_duration_seconds_sum ${durationSum}`);
  lines.push(`noam_http_request_duration_seconds_count ${durationCount}`);

  lines.push("# HELP noam_problems_total Warnings, errors and crashes recorded (kept ones).", "# TYPE noam_problems_total counter");
  for (const p of problems) {
    lines.push(`noam_problems_total{level="${esc(p.level)}",area="${esc(p.area)}"} ${Number(p.n)}`);
  }
  return `${lines.join("\n")}\n`;
}
