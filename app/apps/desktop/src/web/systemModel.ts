// Settings › System (picked option B "one System row with tabs", mockups in
// docs/design/system-health/): the decisions behind the Overview, Problems,
// Audit log and Connect monitoring tabs. Pure, so it is tested without a DOM.
// The server decides who sees what (`GET …/system/access`); this file only
// turns its answers into words and bars.

import type { SystemAccess, SystemOverview, SystemProblem, SystemProblemLevel } from "../lib/api";

export type SystemTab = "overview" | "problems" | "audit" | "monitoring" | "search";

export const SYSTEM_TABS: readonly { id: SystemTab; label: string; short?: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "problems", label: "Problems" },
  { id: "audit", label: "Audit log" },
  { id: "monitoring", label: "Connect monitoring", short: "Monitoring" },
  // Meaning search (issue #201, picked option B + option A's progress bar, docs/design/meaning-search/).
  { id: "search", label: "Search index", short: "Search" },
];

/**
 * The tabs this admin gets. An admin of one tenant on a shared server sees the
 * workspace's audit log and its Search index (the provider is the workspace's
 * own choice; the server-wide counts inside it stay hidden).
 */
export function tabsFor(access: Pick<SystemAccess, "serverWide"> | null): readonly { id: SystemTab; label: string; short?: string }[] {
  if (!access) return [];
  return access.serverWide ? SYSTEM_TABS : SYSTEM_TABS.filter((t) => t.id === "audit" || t.id === "search");
}

/** `?tab=` → a tab, else Overview (or Audit log when that is all there is). */
export function parseSystemTab(search: string, access: Pick<SystemAccess, "serverWide"> | null): SystemTab {
  const raw = new URLSearchParams(search).get("tab");
  const tabs = tabsFor(access);
  const found = tabs.find((t) => t.id === raw);
  if (found) return found.id;
  return tabs[0]?.id ?? "audit";
}

export const PROBLEM_DAYS = [1, 7, 30, 90] as const;
export const AUDIT_DAYS = [7, 30, 90, 365] as const;

export function daysLabel(days: number): string {
  return days === 1 ? "Today" : days === 365 ? "Last 12 months" : `Last ${days} days`;
}

export const PROBLEM_KINDS: readonly { id: SystemProblemLevel | null; label: string }[] = [
  { id: null, label: "All kinds" },
  { id: "crash", label: "Crashes" },
  { id: "error", label: "Errors" },
  { id: "warning", label: "Warnings" },
];

export function levelLabel(level: SystemProblemLevel): string {
  return level === "crash" ? "Crash" : level === "error" ? "Error" : "Warning";
}

const KB = 1024;
const MB = KB * 1024;
const GB = MB * 1024;

/** "31 GB", "1.1 GB", "640 MB", "12 KB". */
export function bytes(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return "0 GB";
  if (v >= GB) {
    const g = v / GB;
    return `${g >= 100 ? Math.round(g) : Math.round(g * 10) / 10} GB`;
  }
  if (v >= MB) return `${Math.round(v / MB)} MB`;
  return `${Math.max(1, Math.round(v / KB))} KB`;
}

/** "up 12 days", "up 3 hours", "up 4 min". */
export function uptime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  if (d >= 1) return `up ${d} day${d === 1 ? "" : "s"}`;
  const h = Math.floor(s / 3600);
  if (h >= 1) return `up ${h} hour${h === 1 ? "" : "s"}`;
  const m = Math.floor(s / 60);
  return `up ${Math.max(1, m)} min`;
}

/**
 * The Status card's word. As the picked mockup draws it, a server that is up
 * with only warnings is still "Healthy": the yellow line above says what needs
 * a look. Only real trouble (a crash, storage almost full) changes the word.
 */
export function statusWord(status: SystemOverview["status"]): { text: string; tone: "ok" | "bad" } {
  return status === "trouble" ? { text: "In trouble", tone: "bad" } : { text: "Healthy", tone: "ok" };
}

/** The yellow line at the top: the reasons in plain words, then "Everything else is fine." */
export function attentionLine(o: Pick<SystemOverview, "attention">): { text: string; tone: "warn" | "bad" } | null {
  if (o.attention.length === 0) return null;
  const tone = o.attention.some((a) => a.tone === "bad") ? "bad" : "warn";
  const parts = o.attention.map((a) => a.text.replace(/\.$/, ""));
  return { text: `${parts.join(". ")}. Everything else is fine.`, tone };
}

/** A percent for a bar, 0–100. */
export function pct(used: number, limit: number | null): number {
  if (!limit || limit <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((used / limit) * 100)));
}

/** "peak 62% Tue 10am" in the reader's own time zone. */
export function peakLine(peak: SystemOverview["cpu"]["peak"], timeZone?: string): string | null {
  if (!peak) return null;
  const d = new Date(peak.at);
  if (Number.isNaN(d.getTime())) return null;
  const day = d.toLocaleDateString("en-US", { weekday: "short", timeZone });
  const hour = d.toLocaleTimeString("en-US", { hour: "numeric", timeZone }).replace(" ", "").toLowerCase();
  return `peak ${Math.round(peak.pct)}% ${day} ${hour}`;
}

export function cpuLine(cpu: SystemOverview["cpu"], timeZone?: string): string {
  const cores = `of ${cpu.cores} core${cpu.cores === 1 ? "" : "s"}`;
  const peak = peakLine(cpu.peak, timeZone);
  return peak ? `${cores} · ${peak}` : cores;
}

export function memoryLine(m: SystemOverview["memory"]): string {
  return `of ${bytes(m.limitBytes)} · ${pct(m.usedBytes, m.limitBytes)}%`;
}

/** "full in about 9 months", "full in about 12 days", or null with no forecast. */
export function fullIn(days: number | null): string | null {
  if (days === null || !Number.isFinite(days)) return null;
  if (days < 1) return "full within a day";
  if (days < 60) return `full in about ${Math.round(days)} day${Math.round(days) === 1 ? "" : "s"}`;
  if (days < 730) return `full in about ${Math.round(days / 30)} months`;
  return `full in about ${Math.round(days / 365)} years`;
}

/**
 * The Storage card's line and whether it warns: "of 50 GB · full in about 9
 * months" (amber once it is past the alert percent or under 6 months to full),
 * or "no limit set" when the server was not told its disk (`STORAGE_LIMIT_GB`).
 */
export function storageLine(s: SystemOverview["storage"]): { text: string; warn: boolean } {
  if (!s.limitBytes) return { text: "no limit set (STORAGE_LIMIT_GB)", warn: false };
  const full = fullIn(s.fullInDays);
  const used = pct(s.usedBytes, s.limitBytes);
  const warn = used >= s.alertPct || (s.fullInDays !== null && s.fullInDays < 180);
  return { text: full ? `of ${bytes(s.limitBytes)} · ${full}` : `of ${bytes(s.limitBytes)} · ${used}%`, warn };
}

/** "+3.6 GB in 30 days · files 24.6 GB · database 5.8 GB" under the storage chart. */
export function storageBreakdown(s: SystemOverview["storage"]): string {
  const growth = s.spanDays > 0 ? `${s.growthBytes >= 0 ? "+" : "−"}${bytes(Math.abs(s.growthBytes))} in ${s.spanDays} day${s.spanDays === 1 ? "" : "s"}` : null;
  const db = s.historyBytes + s.otherBytes;
  return [growth, `files ${bytes(s.filesBytes)}`, `database ${bytes(db)}`].filter(Boolean).join(" · ");
}

/** Bar heights in percent of the tallest; any day with a value is at least 4% so it never vanishes. */
export function bars(values: readonly number[]): number[] {
  const max = Math.max(0, ...values);
  if (max === 0) return values.map(() => 0);
  return values.map((v) => (v <= 0 ? 0 : Math.max(4, Math.round((v / max) * 100))));
}

/** Storage used per day: the database's size, which already holds the files (the `blobs` table). */
export function storageSeries(history: SystemOverview["history"]): number[] {
  return history.map((h) => h.dbBytes);
}

/** "Oct 30" for a YYYY-MM-DD day. */
export function dayLabel(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function sameDay(a: Date, b: Date, timeZone?: string): boolean {
  const f = (d: Date) => d.toLocaleDateString("en-CA", { timeZone });
  return f(a) === f(b);
}

/** "Today, 2:14 PM", "Yesterday", "Nov 27", "Nov 27, 2025": the audit log's When column. */
export function whenLabel(iso: string, now: Date = new Date(), timeZone?: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  if (sameDay(d, now, timeZone)) {
    return `Today, ${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone })}`;
  }
  const y = new Date(now.getTime() - 86_400_000);
  if (sameDay(d, y, timeZone)) return "Yesterday";
  const year = d.toLocaleDateString("en-US", { year: "numeric", timeZone });
  const thisYear = now.toLocaleDateString("en-US", { year: "numeric", timeZone });
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(year === thisYear ? {} : { year: "numeric" }), timeZone });
}

/** "8:02 AM" today, else "Nov 27". */
function clock(iso: string, now: Date, timeZone?: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return sameDay(d, now, timeZone)
    ? d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone })
    : d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone });
}

/** "11 min ago", "3 hours ago", "2 days ago". */
export function ago(iso: string, now: Date = new Date()): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const m = Math.round((now.getTime() - t) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

/** The drawer's subtitle: "14 times today · first 8:02 AM · last 11 min ago". */
export function problemTimes(p: Pick<SystemProblem, "today" | "count" | "firstSeen" | "lastSeen">, now: Date = new Date(), timeZone?: string): string {
  const times = p.today > 0 ? `${p.today} time${p.today === 1 ? "" : "s"} today` : `${p.count} time${p.count === 1 ? "" : "s"} this week`;
  return `${times} · first ${clock(p.firstSeen, now, timeZone)} · last ${ago(p.lastSeen, now)}`;
}

/** The Times column: today's count when there is one, else the window's. */
export function timesCell(p: Pick<SystemProblem, "today" | "count">): string {
  return p.today > 0 ? `${p.today} today` : `${p.count}`;
}

/** The alert percent choices (the server takes a whole percent from 50 to 99). */
export const ALERT_PCTS = [60, 70, 80, 90, 95] as const;

export function alertNote(a: { canSend: boolean; storageLimitSet: boolean; recipients: number }): string | null {
  if (!a.canSend) return "No email is set up on this server (SMTP_URL or RESEND_API_KEY), so alerts can't be sent.";
  if (a.recipients === 0) return "Nobody would get them yet. List the people in SYSTEM_ADMIN_EMAILS.";
  if (!a.storageLimitSet) return "Storage alerts need STORAGE_LIMIT_GB. Crash alerts still go out.";
  return `Goes to ${a.recipients} ${a.recipients === 1 ? "person" : "people"}.`;
}

/** A sample log line, shaped like the server's real JSON lines. */
export const SAMPLE_LOG_LINE =
  '{"t":"2026-11-29T19:44:10Z","level":"error",\n "area":"email","msg":"send failed",\n "code":"ETIMEDOUT","request":"req_8f21c"}';

/** Why a workspace admin sees only the audit log (the server's own reason, else a plain one). */
export function serverWideNote(access: Pick<SystemAccess, "serverWide" | "reason">): string | null {
  if (access.serverWide) return null;
  return (
    access.reason ??
    "This server holds more than one workspace, so its health is only shown to the people listed in SYSTEM_ADMIN_EMAILS. You can still see this workspace's audit log."
  );
}
