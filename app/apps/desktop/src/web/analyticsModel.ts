// Page and usage analytics on the web (picked "B page + A admin", mockups in
// docs/design/analytics/): the decisions behind the rail's Activity panel, the
// helpful thumbs in the top bar and Settings › Usage. Pure, so it is tested
// without a DOM.

import type { PageActivity, UsagePageRow, UsageReport } from "../lib/api";
import { noteLabel } from "../lib/notePath";

export type AnalyticsDays = 7 | 30 | 90;
export const ANALYTICS_DAYS: readonly AnalyticsDays[] = [7, 30, 90];
export const FEEDBACK_NOTE_MAX = 500;

/** "93% · 38 of 41", or a plain line when nobody voted. */
export function helpfulLine(h: { yes: number; no: number }): string {
  const total = h.yes + h.no;
  if (total === 0) return "No votes yet";
  return `${Math.round((h.yes / total) * 100)}% · ${h.yes} of ${total}`;
}

/** The share that said yes, or null with no votes (a table shows "—"). */
export function helpfulPercent(h: { yes: number; no: number }): string {
  const total = h.yes + h.no;
  return total === 0 ? "—" : `${Math.round((h.yes / total) * 100)}%`;
}

/**
 * Bar heights in percent of the tallest. A day with any activity is at least
 * 4% so it never vanishes; an all-zero window is all zero.
 */
export function barHeights(values: readonly number[]): number[] {
  const max = Math.max(0, ...values);
  if (max === 0) return values.map(() => 0);
  return values.map((v) => (v <= 0 ? 0 : Math.max(4, Math.round((v / max) * 100))));
}

/** "Oct 30" for a YYYY-MM-DD day (UTC, as the server counts days). */
export function dayLabel(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

/** "now", "5m", "3h", "2d", "4w": the short ago the panel's timeline uses. */
export function agoShort(iso: string, now: number = Date.now()): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.round(h / 24);
  if (d < 14) return `${d}d`;
  return `${Math.round(d / 7)}w`;
}

export interface TimelineRow {
  key: string;
  text: string;
  at: string | null;
}

/** The panel's Recent activity: edits and comments as the server gave them, then agent reads. */
export function timelineRows(a: Pick<PageActivity, "recent" | "agentReads" | "days">): TimelineRow[] {
  const rows: TimelineRow[] = a.recent.map((r, i) => ({
    key: `${r.kind}:${r.at}:${i}`,
    text: `${r.name ?? "Someone"} ${r.kind === "edited" ? "edited" : "commented"}`,
    at: r.at,
  }));
  if (a.agentReads > 0) {
    rows.push({
      key: "agents",
      text: `Agents read it ${a.agentReads === 1 ? "once" : `${a.agentReads.toLocaleString("en-US")} times`} in ${a.days} days`,
      at: null,
    });
  }
  return rows;
}

/** Initials for a viewer avatar. */
export function initials(name: string | null): string {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/**
 * What a click on a thumb sends: the same thumb again takes the vote back,
 * the other one replaces it.
 */
export function nextVote(current: boolean | null, clicked: boolean): boolean | null {
  return current === clicked ? null : clicked;
}

/** "+12% vs last 30 days", "Same as last 30 days", or null when the window before had none. */
export function viewsDelta(cur: number, prev: number, days: AnalyticsDays): { text: string; down: boolean } | null {
  if (prev <= 0) return null;
  const pct = Math.round(((cur - prev) / prev) * 100);
  if (pct === 0) return { text: `Same as last ${days} days`, down: false };
  return { text: `${pct > 0 ? "+" : ""}${pct}% vs last ${days} days`, down: pct < 0 };
}

/** "of 712 members · 68%". */
export function activeShare(active: number, members: number): string {
  if (members <= 0) return "of 0 members";
  return `of ${members.toLocaleString("en-US")} ${members === 1 ? "member" : "members"} · ${Math.round((active / members) * 100)}%`;
}

export function attentionReason(row: UsageReport["needsAttention"][number]): string {
  if (row.reason === "not_helpful") return `${row.notHelpful} said not helpful`;
  return "No views in 90 days";
}

export function pageName(row: Pick<UsagePageRow, "relPath">): string {
  return noteLabel(row.relPath);
}

export function n(v: number): string {
  return v.toLocaleString("en-US");
}

function csvCell(v: string | number): string {
  const s = String(v);
  // A leading = + - @ would run as a formula in a spreadsheet.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** The whole report as one CSV (sections one after another), what Download CSV saves. */
export function usageCsv(r: UsageReport): string {
  const lines: (string | number)[][] = [
    [`Usage, last ${r.days} days`],
    ["Active people", r.activePeople],
    ["Members", r.members],
    ["Page views", r.pageViews],
    [`Page views, the ${r.days} days before`, r.previousPageViews],
    ["Pages edited", r.pagesEdited],
    ["People who edited", r.editors],
    ["Agent reads", r.agentReads],
    ["Agents", r.agents],
    [],
    ["Day", "Active people"],
    ...r.daily.map((d) => [d.day, d.people]),
    [],
    ["Space", "People", "Views", "Helpful"],
    ...r.spaces.map((s) => [s.name, s.people, s.views, helpfulPercent(s.helpful)]),
    [],
    ["Page", "People", "Views", "Helpful"],
    ...r.topPages.map((p) => [p.relPath, p.people, p.views, helpfulPercent(p.helpful)]),
    [],
    ["Needs attention", "Why"],
    ...r.needsAttention.map((p) => [p.relPath, attentionReason(p)]),
  ];
  return lines.map((l) => l.map(csvCell).join(",")).join("\n") + "\n";
}
