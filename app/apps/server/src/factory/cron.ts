/**
 * A small 5-field cron parser and next-fire calculator for factory schedule
 * triggers (src/factory/triggers.ts). No dependencies.
 *
 *   ┌ minute        0-59
 *   │ ┌ hour        0-23
 *   │ │ ┌ day       1-31
 *   │ │ │ ┌ month   1-12
 *   │ │ │ │ ┌ weekday 0-7 (0 and 7 are Sunday)
 *   * * * * *
 *
 * Each field is a comma list of `*`, `n`, `a-b`, optionally followed by `/step`
 * (`*\/15`, `1-30/5`, and `5/10` meaning `5-max/10`). Names (JAN, MON) and the
 * non-standard `L`, `W`, `#`, `?` are refused. Day-of-month and weekday follow
 * classic cron: when BOTH are restricted (neither is `*`), a day matches if
 * EITHER matches; a field starting with `*` (`*`, `*\/1`) counts as unrestricted.
 *
 * Times are wall-clock times in an IANA timezone. Across a DST change:
 *   - a wall time that does not exist (spring forward) fires at the same
 *     distance past the gap (02:30 in a 02:00→03:00 gap fires at 03:30);
 *   - a wall time that happens twice (fall back) fires ONCE, at the first one.
 * (Temporal's "compatible" disambiguation.)
 */

export class CronError extends Error {}

interface FieldSpec {
  name: string;
  min: number;
  max: number;
}

const FIELDS: FieldSpec[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
];

export interface CronSchedule {
  source: string;
  minutes: number[];
  hours: number[];
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  /** True when the field starts with `*` (classic dom/dow OR rule). */
  daysStar: boolean;
  weekdaysStar: boolean;
}

function parseNumber(s: string, f: FieldSpec): number {
  if (!/^\d{1,2}$/.test(s)) throw new CronError(`${f.name}: "${s}" is not a number`);
  const n = Number(s);
  if (n < f.min || n > f.max) throw new CronError(`${f.name}: ${n} is outside ${f.min}-${f.max}`);
  return n;
}

function parseField(raw: string, f: FieldSpec): Set<number> {
  const out = new Set<number>();
  if (raw.length === 0) throw new CronError(`${f.name} is empty`);
  for (const part of raw.split(",")) {
    const [range, stepStr, extra] = part.split("/");
    if (extra !== undefined) throw new CronError(`${f.name}: "${part}" has two steps`);
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d{1,2}$/.test(stepStr) || Number(stepStr) < 1) {
        throw new CronError(`${f.name}: step "${stepStr}" must be a positive number`);
      }
      step = Number(stepStr);
    }
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = f.min;
      hi = f.max;
    } else if (range.includes("-")) {
      const [a, b, more] = range.split("-");
      if (more !== undefined) throw new CronError(`${f.name}: "${range}" is not a range`);
      lo = parseNumber(a, f);
      hi = parseNumber(b, f);
      if (lo > hi) throw new CronError(`${f.name}: range ${lo}-${hi} runs backwards`);
    } else {
      lo = parseNumber(range, f);
      // `5/10` = from 5 to the end, every 10; a bare `5` is just 5.
      hi = stepStr !== undefined ? f.max : lo;
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: unknown): CronSchedule {
  if (typeof expr !== "string") throw new CronError("cron must be a string");
  const source = expr.trim();
  if (source.length > 200) throw new CronError("cron is too long");
  const parts = source.split(/\s+/);
  if (parts.length !== 5) throw new CronError("cron must have exactly 5 fields: minute hour day month weekday");
  const sets = parts.map((p, i) => parseField(p, FIELDS[i]));
  const weekdays = new Set([...sets[4]].map((d) => (d === 7 ? 0 : d)));
  return {
    source,
    minutes: [...sets[0]].sort((a, b) => a - b),
    hours: [...sets[1]].sort((a, b) => a - b),
    days: sets[2],
    months: sets[3],
    weekdays,
    // Classic (Vixie) cron: a field that STARTS with `*` (`*`, `*/1`, `*/2`)
    // counts as unrestricted for the day-of-month / weekday OR rule.
    daysStar: parts[2].startsWith("*"),
    weekdaysStar: parts[4].startsWith("*"),
  };
}

// ── timezones ────────────────────────────────────────────────────────────────

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(tz, f);
  }
  return f;
}

/** Is `tz` an IANA timezone this runtime knows? */
export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.length === 0 || tz.length > 64) return false;
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

/** The wall clock in `tz` at `ms`, as a "naive" epoch (the wall time read as if it were UTC). */
function wallMs(tz: string, ms: number): number {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(new Date(ms))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** UTC offset (wall − utc) in ms at instant `ms`, rounded to whole seconds. */
function offsetAt(tz: string, ms: number): number {
  const floored = Math.floor(ms / 1000) * 1000;
  return wallMs(tz, floored) - floored;
}

/**
 * The instant at which the wall clock in `tz` reads `wall`, with the
 * "compatible" rule: a repeated wall time resolves to the EARLIER instant, a
 * skipped one to the instant shifted forward by the gap.
 */
export function wallToInstant(tz: string, wall: number): number {
  const before = offsetAt(tz, wall - 14 * HOUR);
  const after = offsetAt(tz, wall + 14 * HOUR);
  const candidates = [...new Set([before, after])]
    .map((o) => wall - o)
    .filter((t) => wallMs(tz, t) === wall)
    .sort((a, b) => a - b);
  if (candidates.length > 0) return candidates[0];
  // In a gap: read it with the offset in force BEFORE the change.
  return wall - before;
}

// ── next fire ────────────────────────────────────────────────────────────────

const DAY = 24 * HOUR;
/** Long enough for `0 0 29 2 *` (a leap day) from any start. */
const MAX_DAYS = 366 * 9;

function dayMatches(s: CronSchedule, d: Date): boolean {
  if (!s.months.has(d.getUTCMonth() + 1)) return false;
  const dom = s.days.has(d.getUTCDate());
  const dow = s.weekdays.has(d.getUTCDay());
  // Vixie cron: when either day field starts with `*` (including a step like
  // `*/2`), BOTH parsed predicates must hold; only two restricted fields OR.
  if (s.daysStar || s.weekdaysStar) return dom && dow;
  return dom || dow;
}

/**
 * The first instant STRICTLY after `after` at which `schedule` fires in `tz`,
 * or null if there is none within ~9 years (e.g. `0 0 31 2 *`).
 */
export function nextFireAfter(schedule: CronSchedule, tz: string, after: Date): Date | null {
  const afterMs = after.getTime();
  // Search wall-clock candidates from the wall minute that contains `after`,
  // minus a margin so a fall-back overlap's repeated hour is not jumped over;
  // every candidate is converted and kept only if it lands after `after`.
  const startWall = Math.floor(wallMs(tz, afterMs) / MINUTE) * MINUTE - 2 * HOUR;
  const startDay = Math.floor(startWall / DAY) * DAY;
  // Wall order is instant order EXCEPT across a DST gap, where a skipped wall
  // time is shifted forward past later, real ones (02:15 in a 30-minute gap
  // fires at 02:45, after a real 02:30). So once a candidate is found, the
  // walls within a gap's reach after it are checked too and the EARLIEST
  // instant wins.
  const GAP_REACH = 3 * HOUR;
  let best: number | null = null;
  let firstWall: number | null = null;
  for (let i = 0; i <= MAX_DAYS; i++) {
    const dayStart = startDay + i * DAY;
    if (firstWall !== null && dayStart > firstWall + GAP_REACH) break;
    if (!dayMatches(schedule, new Date(dayStart))) continue;
    for (const h of schedule.hours) {
      for (const m of schedule.minutes) {
        const wall = dayStart + h * HOUR + m * MINUTE;
        if (wall < startWall) continue;
        if (firstWall !== null && wall > firstWall + GAP_REACH) break;
        const t = wallToInstant(tz, wall);
        if (t <= afterMs) continue;
        if (firstWall === null) firstWall = wall;
        if (best === null || t < best) best = t;
      }
    }
  }
  return best === null ? null : new Date(best);
}
