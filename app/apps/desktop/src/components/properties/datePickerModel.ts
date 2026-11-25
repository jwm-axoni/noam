// The Properties panel's date picker (from the picked properties-expanded
// mockup): a month grid, Monday first, with Today / +1 week / +30 days / Clear,
// and a plain "in 10 days" beside the value. Pure, so it is testable without a
// DOM. Dates are calendar days (`YYYY-MM-DD`, what a `date` property stores),
// never instants, so no time zone can move one by a day.

export interface Day {
  year: number;
  /** 1–12. */
  month: number;
  day: number;
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A `YYYY-MM-DD` string as a calendar day, or null when it is not one. */
export function parseDay(text: string): Day | null {
  const m = ISO.exec(text.trim());
  if (!m) return null;
  const d = { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  if (d.month < 1 || d.month > 12 || d.day < 1 || d.day > daysInMonth(d.year, d.month)) return null;
  return d;
}

export function formatIso(d: Day): string {
  return `${String(d.year).padStart(4, "0")}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "Dec 5, 2026". */
export function formatShort(d: Day): string {
  return `${MONTHS[d.month - 1].slice(0, 3)} ${d.day}, ${d.year}`;
}

/** "December 2026". */
export function monthTitle(year: number, month: number): string {
  return `${MONTHS[month - 1]} ${year}`;
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** The local calendar day of `now`. */
export function today(now: Date = new Date()): Day {
  return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
}

function serial(d: Day): number {
  return Math.round(Date.UTC(d.year, d.month - 1, d.day) / 86_400_000);
}

function fromSerial(n: number): Day {
  const t = new Date(n * 86_400_000);
  return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() };
}

export function addDays(d: Day, n: number): Day {
  return fromSerial(serial(d) + n);
}

export function sameDay(a: Day | null, b: Day | null): boolean {
  return !!a && !!b && a.year === b.year && a.month === b.month && a.day === b.day;
}

/** The month before or after, as `{ year, month }`. */
export function shiftMonth(year: number, month: number, delta: number): { year: number; month: number } {
  const i = year * 12 + (month - 1) + delta;
  return { year: Math.floor(i / 12), month: (i % 12) + 1 };
}

/**
 * Six weeks of days, Monday first, starting on the Monday on or before the 1st.
 * `inMonth` is false for the days that spill in from either side.
 */
export function monthGrid(year: number, month: number): { day: Day; inMonth: boolean }[] {
  const first = { year, month, day: 1 };
  // getUTCDay: 0 = Sunday. Monday-first offset.
  const weekday = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7;
  const start = serial(first) - weekday;
  return Array.from({ length: 42 }, (_, i) => {
    const day = fromSerial(start + i);
    return { day, inMonth: day.month === month && day.year === year };
  });
}

/** "today", "tomorrow", "in 10 days", "yesterday", "3 days ago". */
export function relativeLabel(d: Day, now: Day): string {
  const n = serial(d) - serial(now);
  if (n === 0) return "today";
  if (n === 1) return "tomorrow";
  if (n === -1) return "yesterday";
  return n > 0 ? `in ${n} days` : `${-n} days ago`;
}

/** The picker's quick choices, each as the date it writes. */
export function shortcuts(now: Day): { label: string; day: Day }[] {
  return [
    { label: "Today", day: now },
    { label: "+1 week", day: addDays(now, 7) },
    { label: "+30 days", day: addDays(now, 30) },
  ];
}
