import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { pool } from "../db/pool.js";
import { config } from "../config.js";
import { setProblemSink, type LogRecord } from "./log.js";
import { messageShape, redact, scrubString, supportSafe } from "./redact.js";
import { areaLabel, hintFor, type ProblemHint } from "./hints.js";
import { serverVersion } from "./version.js";

/**
 * Problems: every warning and error the server logs, grouped, plus crashes.
 *
 * The logger hands each warn/error record to `sink`, which only counts it in
 * memory; `flushProblems` writes the counts every few seconds as ONE upsert
 * per group, so a failure that repeats in a tight loop costs the database a
 * row update, not a row per line. A group is keyed by area + level + message
 * shape (`redact.ts messageShape`).
 *
 * Crashes. A process can't always report its own death (an out-of-memory
 * kill gives it no chance), so each start writes a `system_runs` row and
 * keeps its `last_seen_at` fresh; a row that stops being refreshed without a
 * `stopped_at` is a crash, found by whichever process looks next: the next
 * start, or a sibling instance's heartbeat. An uncaught exception is recorded
 * directly and marks its run checked, so it is never counted twice.
 */

export type ProblemLevel = "warning" | "error" | "crash";

interface Pending {
  level: ProblemLevel;
  area: string;
  message: string;
  detail: Record<string, unknown>;
  count: number;
  days: Map<string, number>;
  first: Date;
  last: Date;
}

const PENDING_MAX = 500;
const pending = new Map<string, Pending>();

export function fingerprintOf(level: ProblemLevel, area: string, message: string): string {
  return createHash("sha256").update(`${level}|${area}|${messageShape(message)}`).digest("hex").slice(0, 32);
}

function dayOf(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Count one occurrence (memory only; `flushProblems` writes it). */
export function noteProblem(
  level: ProblemLevel,
  area: string,
  message: string,
  detail: Record<string, unknown> = {},
  at: Date = new Date(),
): void {
  // Scrubbed here, at the one way in: the message is stored and returned by
  // the problems API and MCP as is, and a crash's message is never a log line.
  message = scrubString(message);
  const fp = fingerprintOf(level, area, message);
  let p = pending.get(fp);
  if (!p) {
    if (pending.size >= PENDING_MAX) return;
    p = { level, area, message, detail, count: 0, days: new Map(), first: at, last: at };
    pending.set(fp, p);
  }
  p.count += 1;
  p.days.set(dayOf(at), (p.days.get(dayOf(at)) ?? 0) + 1);
  if (at >= p.last) {
    p.last = at;
    p.message = message;
    p.detail = detail;
  }
  if (at < p.first) p.first = at;
}

function sink(rec: LogRecord): void {
  const { t, level, area, msg, ...fields } = rec;
  if (area === "system-problems") return; // our own flush failures never feed back in
  noteProblem(level === "error" ? "error" : "warning", area, msg, fields, new Date(t));
}

/** Write what `noteProblem` counted. Safe to call any time; a failure keeps nothing (logged to stderr). */
/** Add one group's occurrences to the stored problem and its per-day counts. */
async function storeProblem(
  db: Pick<typeof pool, "query">,
  fp: string,
  p: Pick<Pending, "level" | "area" | "message" | "count" | "first" | "last">,
  detail: Record<string, unknown>,
  days: Map<string, number>,
): Promise<void> {
  await db.query(
    `INSERT INTO system_problems (fingerprint, level, area, message, count, first_seen, last_seen, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (fingerprint) DO UPDATE SET
       count = system_problems.count + EXCLUDED.count,
       first_seen = LEAST(system_problems.first_seen, EXCLUDED.first_seen),
       message = CASE WHEN EXCLUDED.last_seen >= system_problems.last_seen THEN EXCLUDED.message ELSE system_problems.message END,
       detail = CASE WHEN EXCLUDED.last_seen >= system_problems.last_seen THEN EXCLUDED.detail ELSE system_problems.detail END,
       last_seen = GREATEST(system_problems.last_seen, EXCLUDED.last_seen)`,
    [fp, p.level, p.area.slice(0, 60), p.message.slice(0, 2000), p.count, p.first, p.last, JSON.stringify(redact(detail))],
  );
  for (const [day, n] of days) {
    await db.query(
      `INSERT INTO system_problem_days (fingerprint, day, count) VALUES ($1, $2, $3)
       ON CONFLICT (fingerprint, day) DO UPDATE SET count = system_problem_days.count + EXCLUDED.count`,
      [fp, day, n],
    );
  }
}

export async function flushProblems(): Promise<void> {
  if (pending.size === 0) return;
  const batch = [...pending.entries()];
  pending.clear();
  for (const [fp, p] of batch) {
    try {
      await storeProblem(pool, fp, p, p.detail, p.days);
    } catch (err) {
      process.stderr.write(
        `${JSON.stringify({ t: new Date().toISOString(), level: "error", area: "system-problems", msg: "could not save a problem", err: String((err as Error)?.message ?? err) })}\n`,
      );
    }
  }
}

// ── runs and crashes ─────────────────────────────────────────────────────────
let runId: string | null = null;
export function currentRunId(): string | null {
  return runId;
}
export const RUN_STARTED_AT = new Date();

/** A run that has not refreshed `last_seen_at` for this long, and never stopped, crashed. */
const RUN_STALE_MS = 3 * 60_000;
const HEARTBEAT_MS = 60_000;

export async function startRun(): Promise<string> {
  runId = randomUUID();
  await pool.query(
    `INSERT INTO system_runs (id, version, hostname, pid) VALUES ($1, $2, $3, $4)`,
    [runId, serverVersion(), hostname().slice(0, 200), process.pid],
  );
  await detectCrashedRuns();
  return runId;
}

export async function heartbeat(): Promise<void> {
  if (!runId) return;
  await pool.query(`UPDATE system_runs SET last_seen_at = now() WHERE id = $1`, [runId]);
  await detectCrashedRuns();
}

/**
 * Turn every run that went quiet without a clean stop into a crash problem.
 * Claimed with `checked = true ... RETURNING`, so two instances never report
 * the same run.
 */
export async function detectCrashedRuns(now: Date = new Date()): Promise<number> {
  // The claim and the crash problem commit together: a run is only marked
  // checked once its crash is stored, so a failed write leaves it for the next
  // look instead of losing the crash.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{
      id: string;
      started_at: Date;
      last_seen_at: Date;
      version: string;
      hostname: string;
    }>(
      `UPDATE system_runs SET checked = true
        WHERE checked = false AND stopped_at IS NULL AND id <> $1 AND last_seen_at < $2
        RETURNING id, started_at, last_seen_at, version, hostname`,
      [runId ?? "", new Date(now.getTime() - RUN_STALE_MS)],
    );
    for (const r of rows) {
      // Was it near its memory ceiling? The last sample of that run tells.
      const { rows: s } = await client.query<{ rss_bytes: string; mem_limit_bytes: string }>(
        `SELECT rss_bytes, mem_limit_bytes FROM system_samples WHERE run_id = $1 ORDER BY taken_at DESC LIMIT 1`,
        [r.id],
      );
      const sample = s[0];
      const nearLimit = sample && Number(sample.mem_limit_bytes) > 0 && Number(sample.rss_bytes) / Number(sample.mem_limit_bytes) > 0.85;
      const message = nearLimit ? "Server restarted: probably ran out of memory" : "Server restarted without a clean shutdown";
      await storeProblem(
        client,
        fingerprintOf("crash", "crash", message),
        { level: "crash", area: "crash", message, count: 1, first: r.last_seen_at, last: r.last_seen_at },
        { run: { startedAt: r.started_at, lastSeenAt: r.last_seen_at, version: r.version, host: r.hostname } },
        new Map([[dayOf(r.last_seen_at), 1]]),
      );
    }
    await client.query("COMMIT");
    return rows.length;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function stopRun(): Promise<void> {
  if (!runId) return;
  await pool.query(`UPDATE system_runs SET stopped_at = now(), checked = true WHERE id = $1`, [runId]).catch(() => {});
}

/**
 * An uncaught exception or unhandled rejection: record it as a crash, mark
 * this run checked (so the next start does not count it again), flush, and
 * let the caller exit. Bounded to 2 s so a dead database cannot hang the exit.
 */
export async function recordCrash(err: unknown): Promise<void> {
  const e = err instanceof Error ? err : new Error(String(err));
  noteProblem("crash", "crash", `Server crashed: ${e.message}`.slice(0, 500), { err: redact(e) as Record<string, unknown> });
  const work = (async () => {
    await flushProblems();
    if (runId) await pool.query(`UPDATE system_runs SET checked = true WHERE id = $1`, [runId]);
  })();
  await Promise.race([work.catch(() => {}), new Promise((r) => setTimeout(r, 2000).unref())]);
}

// ── lifecycle ────────────────────────────────────────────────────────────────
let timers: NodeJS.Timeout[] = [];

/** Hook the logger up and start the flush, heartbeat and prune timers. */
export function startProblemStore(): void {
  setProblemSink(sink);
  timers.push(setInterval(() => void flushProblems(), 5_000));
  timers.push(setInterval(() => void heartbeat().catch(() => {}), HEARTBEAT_MS));
  timers.push(setInterval(() => void pruneProblems().catch(() => {}), 6 * 60 * 60_000));
  for (const t of timers) t.unref();
}

export async function stopProblemStore(): Promise<void> {
  for (const t of timers) clearInterval(t);
  timers = [];
  await flushProblems();
  setProblemSink(null);
}

export async function pruneProblems(): Promise<void> {
  const days = config.systemProblemRetentionDays;
  await pool.query(`DELETE FROM system_problems WHERE last_seen < now() - make_interval(days => $1)`, [days]);
  await pool.query(`DELETE FROM system_problem_days WHERE day < (now() - make_interval(days => $1))::date`, [days]);
  await pool.query(
    `DELETE FROM system_runs WHERE started_at < now() - make_interval(days => $1) AND (stopped_at IS NOT NULL OR checked)`,
    [days],
  );
}

// ── reading ──────────────────────────────────────────────────────────────────
export interface ProblemRow {
  id: string;
  level: ProblemLevel;
  area: string;
  where: string;
  title: string;
  message: string;
  /** Occurrences in the asked-for window. */
  count: number;
  /** Occurrences today (UTC). */
  today: number;
  /** All occurrences ever kept. */
  total: number;
  firstSeen: string;
  lastSeen: string;
  hint: ProblemHint | null;
}

function codeOf(detail: unknown): string | null {
  const d = detail as { err?: { code?: unknown } } | null;
  return d?.err?.code !== undefined ? String(d.err.code) : null;
}

export async function listProblems(opts: { days: number; level?: ProblemLevel | null; limit?: number }): Promise<ProblemRow[]> {
  const days = Math.min(Math.max(1, Math.floor(opts.days)), 90);
  const { rows } = await pool.query<{
    fingerprint: string;
    level: ProblemLevel;
    area: string;
    message: string;
    total: string;
    first_seen: Date;
    last_seen: Date;
    detail: unknown;
    window: string;
    today: string;
  }>(
    `SELECT p.fingerprint, p.level, p.area, p.message, p.count AS total, p.first_seen, p.last_seen, p.detail,
            COALESCE(SUM(d.count) FILTER (WHERE d.day >= (now() - make_interval(days => $1))::date), 0) AS window,
            COALESCE(SUM(d.count) FILTER (WHERE d.day = (now() AT TIME ZONE 'UTC')::date), 0) AS today
       FROM system_problems p
       LEFT JOIN system_problem_days d ON d.fingerprint = p.fingerprint
      WHERE p.last_seen >= now() - make_interval(days => $1)
        AND ($2::text IS NULL OR p.level = $2)
      GROUP BY p.fingerprint
      ORDER BY CASE p.level WHEN 'crash' THEN 0 WHEN 'error' THEN 1 ELSE 2 END, p.last_seen DESC
      LIMIT $3`,
    [days, opts.level ?? null, Math.min(opts.limit ?? 100, 200)],
  );
  return rows.map((r) => toRow(r, Number(r.window), Number(r.today)));
}

function toRow(
  r: { fingerprint: string; level: ProblemLevel; area: string; message: string; total: string; first_seen: Date; last_seen: Date; detail: unknown },
  window: number,
  today: number,
): ProblemRow {
  const hint = hintFor(r.area, r.message, codeOf(r.detail));
  return {
    id: r.fingerprint,
    level: r.level,
    area: r.area,
    where: areaLabel(r.area),
    title: hint?.title ?? supportSafe(r.message.split("\n")[0].slice(0, 120)),
    message: supportSafe(r.message),
    count: window,
    today,
    total: Number(r.total),
    firstSeen: r.first_seen.toISOString(),
    lastSeen: r.last_seen.toISOString(),
    hint,
  };
}

export async function getProblem(id: string): Promise<(ProblemRow & { support: string }) | null> {
  if (!/^[0-9a-f]{32}$/.test(id)) return null;
  const { rows } = await pool.query(
    `SELECT p.*, p.count AS total,
            COALESCE((SELECT SUM(count) FROM system_problem_days d WHERE d.fingerprint = p.fingerprint AND d.day >= (now() - interval '7 days')::date), 0) AS window,
            COALESCE((SELECT count FROM system_problem_days d WHERE d.fingerprint = p.fingerprint AND d.day = (now() AT TIME ZONE 'UTC')::date), 0) AS today
       FROM system_problems p WHERE p.fingerprint = $1`,
    [id],
  );
  if (!rows[0]) return null;
  const row = toRow(rows[0], Number(rows[0].window), Number(rows[0].today));
  return { ...row, support: supportText(row, rows[0].detail) };
}

/** The "Copy for support" block: version, platform, the problem and its code. Emails and secrets removed. */
export function supportText(row: ProblemRow, detail: unknown): string {
  const lines = [
    `noam ${serverVersion()} · node ${process.versions.node} · ${process.platform} ${process.arch}`,
    `${row.lastSeen} ${row.level} ${row.area}`,
    `  ${row.message.split("\n")[0]}`,
  ];
  const code = codeOf(detail);
  if (code) lines.push(`  code=${code}`);
  const status = (detail as { err?: { status?: unknown } } | null)?.err?.status;
  if (typeof status === "number") lines.push(`  status=${status}`);
  lines.push(`  seen ${row.total} time${row.total === 1 ? "" : "s"} since ${row.firstSeen}`);
  lines.push("(passwords, tokens, emails and page text are never included)");
  return supportSafe(lines.join("\n"));
}

/** Test hook. */
export function clearPendingProblems(): void {
  pending.clear();
}
