import { pool } from "../db/pool.js";
import { config } from "../config.js";
import { getMailer } from "../email/mailer.js";
import { cpuPeak, dailyHistory, forecast, storageNow, vitalsNow } from "./stats.js";
import { listProblems } from "./problems.js";
import { serverVersion } from "./version.js";

/**
 * The Overview tab's one read: status, the four numbers, the trends and the
 * background work, with the plain-words "needs attention" list that drives the
 * yellow line. Built from this process's vitals, the database's sizes, the
 * stored samples and the problems table.
 */

export type Tone = "ok" | "warn" | "bad" | "off";

export interface BackgroundItem {
  id: string;
  label: string;
  tone: Tone;
  text: string;
}

export interface Attention {
  id: string;
  tone: "warn" | "bad";
  text: string;
}

export interface Overview {
  status: "healthy" | "attention" | "trouble";
  attention: Attention[];
  version: string;
  node: string;
  startedAt: string;
  uptimeSeconds: number;
  cpu: { pct: number; cores: number; peak: { pct: number; at: string } | null };
  memory: { usedBytes: number; limitBytes: number; heapUsedBytes: number; heapLimitBytes: number };
  storage: {
    usedBytes: number;
    limitBytes: number | null;
    filesBytes: number;
    historyBytes: number;
    otherBytes: number;
    growthBytes: number;
    spanDays: number;
    fullInDays: number | null;
    alertPct: number;
  };
  background: BackgroundItem[];
  history: Array<{ day: string; cpuAvg: number; cpuMax: number; dbBytes: number; filesBytes: number; historyBytes: number }>;
  problems: { crashes: number; errorsToday: number; warningsToday: number };
  sampling: { minutes: number; samples: number };
}

export interface OverviewInputs {
  liveConnections: Array<{ userId: string | null; participantId: string | null }>;
  searchPending: number;
  days: number;
}

const GB = 1024 ** 3;

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

function ago(at: Date, now = Date.now()): string {
  const m = Math.round((now - at.getTime()) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

async function background(inputs: OverviewInputs, emailFailuresToday: number): Promise<BackgroundItem[]> {
  const items: BackgroundItem[] = [];
  const people = new Set(inputs.liveConnections.map((c) => c.userId ?? c.participantId ?? "")).size;
  items.push({
    id: "live",
    label: "Live editing",
    tone: "ok",
    text: people === 0 ? "nobody connected" : `${plural(people, "person", "people")} connected`,
  });
  items.push({
    id: "search",
    label: "Search updates",
    tone: inputs.searchPending > 500 ? "warn" : "ok",
    text: `${inputs.searchPending.toLocaleString("en-US")} waiting`,
  });
  const mailer = getMailer();
  items.push(
    !mailer
      ? { id: "email", label: "Email", tone: "off", text: "not set up" }
      : emailFailuresToday > 0
        ? { id: "email", label: "Email", tone: "warn", text: `${plural(emailFailuresToday, "failure")} today` }
        : { id: "email", label: "Email", tone: "ok", text: "working" },
  );
  const { rows: src } = await pool.query<{ n: string; last: Date | null; failed: string }>(
    `SELECT count(*) AS n, max(last_run_at) AS last,
            count(*) FILTER (WHERE last_run_status = 'failed') AS failed
       FROM sources WHERE enabled`,
  );
  if (Number(src[0].n) > 0) {
    const failed = Number(src[0].failed);
    items.push({
      id: "sources",
      label: "Imports from sources",
      tone: failed > 0 ? "warn" : "ok",
      text: failed > 0 ? `${plural(failed, "source")} failed last run` : src[0].last ? `ran ${ago(src[0].last)}` : "not run yet",
    });
  }
  const { rows: fac } = await pool.query<{ queued: string; failed: string }>(
    `SELECT count(*) FILTER (WHERE status IN ('queued', 'running')) AS queued,
            count(*) FILTER (WHERE status = 'failed' AND updated_at >= now() - interval '1 day') AS failed
       FROM factory_requests`,
  );
  const queued = Number(fac[0].queued);
  const facFailed = Number(fac[0].failed);
  if (queued > 0 || facFailed > 0 || config.factoryWorker) {
    items.push({
      id: "automations",
      label: "Automations",
      tone: facFailed > 0 ? "warn" : config.factoryWorker ? "ok" : queued > 0 ? "warn" : "off",
      text: facFailed > 0
        ? `${plural(facFailed, "request")} failed today`
        : !config.factoryWorker && queued > 0
          ? `${queued} waiting, worker is off`
          : `${queued} waiting`,
    });
  }
  const { rows: scim } = await pool.query<{ n: string; last: Date | null }>(
    `SELECT count(*) AS n, max(last_used_at) AS last FROM scim_tokens`,
  );
  if (Number(scim[0].n) > 0) {
    items.push({
      id: "directory",
      label: "Directory sync (SCIM)",
      tone: "ok",
      text: scim[0].last ? ago(scim[0].last) : "not used yet",
    });
  }
  return items;
}

async function alertPct(): Promise<number> {
  const { rows } = await pool.query<{ storage_alert_pct: number }>(`SELECT storage_alert_pct FROM system_settings LIMIT 1`);
  return rows[0]?.storage_alert_pct ?? 80;
}

export async function buildOverview(inputs: OverviewInputs): Promise<Overview> {
  const days = Math.min(Math.max(7, inputs.days), 90);
  const v = vitalsNow();
  const s = await storageNow();
  const history = await dailyHistory(days);
  const limitBytes = config.storageLimitGb ? Math.round(config.storageLimitGb * GB) : null;
  const fc = forecast(history, s.dbBytes, limitBytes);
  const peak = await cpuPeak(days);
  const pct = await alertPct();
  const recent = await listProblems({ days: 1, limit: 200 });
  const crashes = (await listProblems({ days: 7, level: "crash", limit: 50 })).reduce((n, p) => n + p.count, 0);
  const errorsToday = recent.filter((p) => p.level === "error").reduce((n, p) => n + p.today, 0);
  const warningsToday = recent.filter((p) => p.level === "warning").reduce((n, p) => n + p.today, 0);
  const emailFailures = recent.filter((p) => p.area === "email" && p.level === "error").reduce((n, p) => n + p.today, 0);
  const bg = await background(inputs, emailFailures);
  const { rows: sc } = await pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM system_samples WHERE taken_at >= now() - make_interval(days => $1)`,
    [days],
  );

  const attention: Attention[] = [];
  if (crashes > 0) {
    attention.push({ id: "crash", tone: "bad", text: `The server restarted unexpectedly ${crashes === 1 ? "once" : `${crashes} times`} this week` });
  }
  if (emailFailures > 0) attention.push({ id: "email", tone: "warn", text: `Email is failing (${emailFailures} today)` });
  if (limitBytes) {
    const used = s.dbBytes / limitBytes;
    if (used >= 0.95) attention.push({ id: "storage", tone: "bad", text: `Storage is almost full (${Math.round(used * 100)}%)` });
    else if (used * 100 >= pct) attention.push({ id: "storage", tone: "warn", text: `Storage is ${Math.round(used * 100)}% full` });
    else if (fc.fullInDays !== null && fc.fullInDays < 60) {
      attention.push({ id: "storage", tone: "warn", text: `Storage fills in about ${fc.fullInDays} days at this rate` });
    }
  }
  if (v.memLimitBytes > 0 && v.rssBytes / v.memLimitBytes > 0.9) {
    attention.push({ id: "memory", tone: "warn", text: `Memory is ${Math.round((v.rssBytes / v.memLimitBytes) * 100)}% used` });
  } else if (v.heapLimitBytes > 0 && v.heapUsedBytes / v.heapLimitBytes > 0.85) {
    attention.push({ id: "memory", tone: "warn", text: `The server is close to its memory cap (${Math.round((v.heapUsedBytes / v.heapLimitBytes) * 100)}% of the heap)` });
  }
  for (const b of bg) {
    if (b.tone === "warn" && b.id !== "email") attention.push({ id: b.id, tone: "warn", text: `${b.label}: ${b.text}` });
  }
  if (errorsToday - emailFailures > 0) {
    attention.push({ id: "errors", tone: "warn", text: `${plural(errorsToday - emailFailures, "other error")} today` });
  }

  return {
    status: attention.some((a) => a.tone === "bad") ? "trouble" : attention.length ? "attention" : "healthy",
    attention,
    version: serverVersion(),
    node: process.versions.node,
    startedAt: new Date(Date.now() - v.uptimeSeconds * 1000).toISOString(),
    uptimeSeconds: v.uptimeSeconds,
    cpu: { pct: v.cpuPct, cores: v.cpuCores, peak },
    memory: { usedBytes: v.rssBytes, limitBytes: v.memLimitBytes, heapUsedBytes: v.heapUsedBytes, heapLimitBytes: v.heapLimitBytes },
    storage: {
      usedBytes: s.dbBytes,
      limitBytes,
      filesBytes: s.filesBytes,
      historyBytes: s.historyBytes,
      otherBytes: Math.max(0, s.dbBytes - s.filesBytes - s.historyBytes),
      growthBytes: fc.growthBytes,
      spanDays: fc.spanDays,
      fullInDays: fc.fullInDays,
      alertPct: pct,
    },
    background: bg,
    history: history.map((h) => ({ day: h.day, cpuAvg: h.cpuAvg, cpuMax: h.cpuMax, dbBytes: h.dbBytes, filesBytes: h.filesBytes, historyBytes: h.historyBytes })),
    problems: { crashes, errorsToday, warningsToday },
    sampling: { minutes: config.systemSampleMinutes, samples: Number(sc[0].n) },
  };
}
