import { readFileSync } from "node:fs";
import { availableParallelism, freemem, totalmem } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";
import { pool } from "../db/pool.js";
import { config } from "../config.js";
import { currentRunId } from "./problems.js";

/**
 * The server's vital signs: CPU, memory, storage, live connections.
 *
 * CPU is THIS process's share of the cores it may use (a cgroup quota when the
 * container has one, else every core), measured over a rolling 15 s window by
 * a ticker. Memory is the process's resident size against the container's
 * limit (cgroup v2 `memory.max`, then v1, else the host's RAM), plus V8's heap
 * against its own cap, which is the ceiling that actually ends a Node server.
 *
 * Storage: Noam keeps pages, page history AND uploaded files in Postgres, so
 * storage is the database: its size, and the parts of it that are files
 * (`blobs`) and history (`doc_updates`, `doc_snapshots`, `note_versions`).
 * The disk under Postgres is not visible from here; `STORAGE_LIMIT_GB` is the
 * operator's number for it.
 *
 * Every `SYSTEM_SAMPLE_MINUTES` the sampler stores one row, which the trend
 * charts and the storage forecast read. One instance's view: with several
 * instances each samples itself (they share the database numbers).
 */

function readNumber(path: string): number | null {
  try {
    const raw = readFileSync(path, "utf8").trim().split(/\s+/);
    const n = Number(raw[0]);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** Cores this process may use. */
export function cpuCores(): number {
  try {
    const [quota, period] = readFileSync("/sys/fs/cgroup/cpu.max", "utf8").trim().split(/\s+/);
    if (quota !== "max" && Number(quota) > 0 && Number(period) > 0) {
      // A fractional quota (half a core) is kept: rounding it up would halve the CPU percent.
      return Math.max(0.1, Math.round((Number(quota) / Number(period)) * 10) / 10);
    }
  } catch {
    /* no cgroup v2 cpu limit */
  }
  return availableParallelism();
}

/** Bytes of memory this process may use. */
export function memoryLimit(): number {
  const host = totalmem();
  const v2 = readNumber("/sys/fs/cgroup/memory.max");
  if (v2 !== null && v2 > 0 && v2 < host) return v2;
  const v1 = readNumber("/sys/fs/cgroup/memory/memory.limit_in_bytes");
  if (v1 !== null && v1 > 0 && v1 < host) return v1;
  return host;
}

// ── CPU ticker ───────────────────────────────────────────────────────────────
let lastUsage = process.cpuUsage();
let lastAt = process.hrtime.bigint();
let cpuNow = 0;
let cpuTimer: NodeJS.Timeout | null = null;
const loopDelay = monitorEventLoopDelay({ resolution: 20 });

function tickCpu(): void {
  const usage = process.cpuUsage();
  const at = process.hrtime.bigint();
  const elapsedUs = Number(at - lastAt) / 1000;
  const usedUs = usage.user - lastUsage.user + (usage.system - lastUsage.system);
  if (elapsedUs > 0) cpuNow = Math.min(100, Math.max(0, (usedUs / elapsedUs / cpuCores()) * 100));
  lastUsage = usage;
  lastAt = at;
}

export function startCpuTicker(): void {
  if (cpuTimer) return;
  loopDelay.enable();
  cpuTimer = setInterval(tickCpu, 15_000);
  cpuTimer.unref();
}

export function stopCpuTicker(): void {
  if (cpuTimer) clearInterval(cpuTimer);
  cpuTimer = null;
  loopDelay.disable();
}

/** Percent of the usable cores, over the last ticker window. */
export function cpuPercent(): number {
  return Math.round(cpuNow * 10) / 10;
}

/** p99 event loop delay in seconds since the last read (how stalled the server is). */
export function eventLoopDelayP99(): number {
  const v = loopDelay.percentile(99) / 1e9;
  loopDelay.reset();
  return Number.isFinite(v) ? v : 0;
}

// ── a snapshot ───────────────────────────────────────────────────────────────
export interface Storage {
  dbBytes: number;
  filesBytes: number;
  historyBytes: number;
}

export async function storageNow(): Promise<Storage> {
  const { rows } = await pool.query<{ db: string; files: string; history: string }>(
    `SELECT pg_database_size(current_database()) AS db,
            pg_total_relation_size('blobs') AS files,
            pg_total_relation_size('doc_updates') + pg_total_relation_size('doc_snapshots')
              + COALESCE(pg_total_relation_size(to_regclass('note_versions')), 0) AS history`,
  );
  return { dbBytes: Number(rows[0].db), filesBytes: Number(rows[0].files), historyBytes: Number(rows[0].history) };
}

export interface Vitals {
  cpuPct: number;
  cpuCores: number;
  rssBytes: number;
  heapUsedBytes: number;
  heapLimitBytes: number;
  memLimitBytes: number;
  hostFreeBytes: number;
  uptimeSeconds: number;
}

export function vitalsNow(): Vitals {
  const mem = process.memoryUsage();
  return {
    cpuPct: cpuPercent(),
    cpuCores: cpuCores(),
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    heapLimitBytes: getHeapStatistics().heap_size_limit,
    memLimitBytes: memoryLimit(),
    hostFreeBytes: freemem(),
    uptimeSeconds: Math.round(process.uptime()),
  };
}

// ── the sampler ──────────────────────────────────────────────────────────────
export async function takeSample(liveConnections: number): Promise<void> {
  const v = vitalsNow();
  const s = await storageNow();
  await pool.query(
    `INSERT INTO system_samples (run_id, cpu_pct, cpu_cores, rss_bytes, heap_used_bytes, mem_used_bytes, mem_limit_bytes,
                                 db_bytes, files_bytes, history_bytes, live_connections)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      currentRunId() ?? "none",
      v.cpuPct,
      Math.max(1, Math.round(v.cpuCores)),
      v.rssBytes,
      v.heapUsedBytes,
      v.rssBytes,
      v.memLimitBytes,
      s.dbBytes,
      s.filesBytes,
      s.historyBytes,
      liveConnections,
    ],
  );
}

export async function pruneSamples(): Promise<void> {
  await pool.query(`DELETE FROM system_samples WHERE taken_at < now() - make_interval(days => $1)`, [
    config.systemSampleRetentionDays,
  ]);
}

let sampleTimer: NodeJS.Timeout | null = null;
export function startSampler(opts: { liveConnections: () => number; afterSample?: () => Promise<void> }): void {
  if (config.systemSampleMinutes <= 0 || sampleTimer) return;
  startCpuTicker();
  let n = 0;
  const run = async () => {
    try {
      await takeSample(opts.liveConnections());
      if (++n % 12 === 1) await pruneSamples();
      await opts.afterSample?.();
    } catch (err) {
      console.error("[system] sample failed:", err);
    }
  };
  // First sample a minute in (the CPU window needs one tick), then on the interval.
  setTimeout(() => void run(), 60_000).unref();
  sampleTimer = setInterval(() => void run(), config.systemSampleMinutes * 60_000);
  sampleTimer.unref();
}

export function stopSampler(): void {
  if (sampleTimer) clearInterval(sampleTimer);
  sampleTimer = null;
  stopCpuTicker();
}

// ── history ──────────────────────────────────────────────────────────────────
export interface DayPoint {
  day: string;
  cpuAvg: number;
  cpuMax: number;
  rssMax: number;
  dbBytes: number;
  filesBytes: number;
  historyBytes: number;
}

/** One point per day over the last `days` (days with no sample are left out). */
export async function dailyHistory(days: number): Promise<DayPoint[]> {
  const { rows } = await pool.query<{
    day: Date;
    cpu_avg: number;
    cpu_max: number;
    rss_max: string;
    db: string;
    files: string;
    history: string;
  }>(
    `SELECT date_trunc('day', taken_at) AS day,
            avg(cpu_pct)::real AS cpu_avg, max(cpu_pct) AS cpu_max, max(rss_bytes) AS rss_max,
            (array_agg(db_bytes ORDER BY taken_at DESC))[1] AS db,
            (array_agg(files_bytes ORDER BY taken_at DESC))[1] AS files,
            (array_agg(history_bytes ORDER BY taken_at DESC))[1] AS history
       FROM system_samples
      WHERE taken_at >= now() - make_interval(days => $1)
      GROUP BY 1 ORDER BY 1`,
    [days],
  );
  return rows.map((r) => ({
    day: r.day.toISOString().slice(0, 10),
    cpuAvg: Math.round(Number(r.cpu_avg) * 10) / 10,
    cpuMax: Math.round(Number(r.cpu_max) * 10) / 10,
    rssMax: Number(r.rss_max),
    dbBytes: Number(r.db),
    filesBytes: Number(r.files),
    historyBytes: Number(r.history),
  }));
}

/** The busiest sample in the window (for "peak 62% Tue 10am"). */
export async function cpuPeak(days: number): Promise<{ pct: number; at: string } | null> {
  const { rows } = await pool.query<{ cpu_pct: number; taken_at: Date }>(
    `SELECT cpu_pct, taken_at FROM system_samples WHERE taken_at >= now() - make_interval(days => $1)
      ORDER BY cpu_pct DESC, taken_at DESC LIMIT 1`,
    [days],
  );
  return rows[0] ? { pct: Math.round(rows[0].cpu_pct * 10) / 10, at: rows[0].taken_at.toISOString() } : null;
}

/**
 * Growth over the window and, given a limit, when storage fills at that pace.
 * Pure. `null` days when there is no limit, no growth, or under 2 days of data.
 */
export function forecast(
  points: Array<{ day: string; dbBytes: number }>,
  usedBytes: number,
  limitBytes: number | null,
): { growthBytes: number; perDayBytes: number; fullInDays: number | null; spanDays: number } {
  if (points.length < 2) return { growthBytes: 0, perDayBytes: 0, fullInDays: null, spanDays: points.length ? 1 : 0 };
  const first = points[0];
  const last = points[points.length - 1];
  const spanDays = Math.max(1, Math.round((Date.parse(last.day) - Date.parse(first.day)) / 86_400_000));
  const growthBytes = last.dbBytes - first.dbBytes;
  const perDayBytes = growthBytes / spanDays;
  let fullInDays: number | null = null;
  if (limitBytes !== null && perDayBytes > 0 && spanDays >= 2) {
    fullInDays = Math.max(0, Math.round((limitBytes - usedBytes) / perDayBytes));
  }
  return { growthBytes, perDayBytes, fullInDays, spanDays };
}
