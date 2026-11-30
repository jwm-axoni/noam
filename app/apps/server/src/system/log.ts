import { format } from "node:util";
import { redact, scrubString, serializeError } from "./redact.js";

/**
 * The server's one logger: one JSON object per line on stdout (info, debug)
 * or stderr (warn, error), so Docker, Kubernetes or any log shipper picks it
 * up as is. `LOG_FORMAT=pretty` prints plain text for local dev, `LOG_LEVEL`
 * sets the floor.
 *
 * The rest of the server mostly still calls `console.*` with a "[area]"
 * prefix; `installConsoleBridge()` (called once at startup by `index.ts`)
 * routes those through here too, so every line is structured and secrets are
 * stripped without touching ~90 call sites.
 *
 * Every warn and error is also handed to the problem sink (problems.ts),
 * which groups them for Settings > System > Problems, and the newest lines
 * are kept in a small ring for "Download recent log".
 */

export type LogLevel = "debug" | "info" | "warn" | "error";
const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogRecord {
  t: string;
  level: LogLevel;
  area: string;
  msg: string;
  [field: string]: unknown;
}

type ProblemSink = (rec: LogRecord) => void;
let problemSink: ProblemSink | null = null;
/** Warnings logged before the sink exists (config checks at startup), handed over when it does. */
const early: LogRecord[] = [];
/** problems.ts registers itself here (kept as a hook so the logger has no DB dependency). */
export function setProblemSink(sink: ProblemSink | null): void {
  problemSink = sink;
  if (sink) for (const rec of early.splice(0)) sink(rec);
}

// ── the ring of recent lines ────────────────────────────────────────────────
const RING_MAX = 2000;
const ring: string[] = [];
export function recentLogLines(sinceMs: number): string[] {
  const cutoff = new Date(Date.now() - sinceMs).toISOString();
  return ring.filter((line) => line.slice(6, 30) >= cutoff);
}
/** Test hook. */
export function clearRecentLog(): void {
  ring.length = 0;
}

// The real writers, captured before the console bridge replaces console.*.
let out: (s: string) => void = (s) => process.stdout.write(s);
let err: (s: string) => void = (s) => process.stderr.write(s);
/** Test hook: capture what the logger writes. */
export function setLogWriters(o: ((s: string) => void) | null, e: ((s: string) => void) | null): void {
  out = o ?? ((s) => process.stdout.write(s));
  err = e ?? ((s) => process.stderr.write(s));
}

// Read straight from the environment (not config.ts), so the logger can be
// installed before config.ts runs its own startup checks.
const envLevel = process.env.LOG_LEVEL;
let floor: LogLevel = envLevel === "debug" || envLevel === "warn" || envLevel === "error" ? envLevel : "info";
let pretty = process.env.LOG_FORMAT === "pretty";
export function setLogOptions(opts: { level?: LogLevel; pretty?: boolean }): void {
  if (opts.level) floor = opts.level;
  if (opts.pretty !== undefined) pretty = opts.pretty;
}

export function write(level: LogLevel, area: string, msg: string, fields?: Record<string, unknown>): void {
  const rec: LogRecord = {
    t: new Date().toISOString(),
    level,
    area: area || "server",
    msg: scrubString(msg).slice(0, 2000),
  };
  if (fields) {
    const clean = redact(fields) as Record<string, unknown>;
    for (const [k, v] of Object.entries(clean)) {
      if (k !== "t" && k !== "level" && k !== "area" && k !== "msg" && v !== undefined) rec[k] = v;
    }
  }
  const json = JSON.stringify(rec);
  // `{"t":"` is 6 characters: recentLogLines reads the time straight off the line.
  ring.push(json);
  if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
  if (RANK[level] >= RANK.warn) {
    if (problemSink) {
      try {
        problemSink(rec);
      } catch {
        /* never let the sink break logging */
      }
    } else if (installed && early.length < 50) {
      early.push(rec);
    }
  }
  if (RANK[level] < RANK[floor]) return;
  const line = pretty ? prettyLine(rec) : json;
  (RANK[level] >= RANK.warn ? err : out)(`${line}\n`);
}

function prettyLine(rec: LogRecord): string {
  const { t, level, area, msg, ...rest } = rec;
  const extra = Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : "";
  return `${t.slice(11, 19)} ${level.toUpperCase().padEnd(5)} [${area}] ${msg}${extra}`;
}

export const log = {
  debug: (area: string, msg: string, fields?: Record<string, unknown>) => write("debug", area, msg, fields),
  info: (area: string, msg: string, fields?: Record<string, unknown>) => write("info", area, msg, fields),
  warn: (area: string, msg: string, fields?: Record<string, unknown>) => write("warn", area, msg, fields),
  error: (area: string, msg: string, fields?: Record<string, unknown>) => write("error", area, msg, fields),
};

/**
 * Turn `console.*` arguments into one record: a leading "[area]" becomes the
 * area, Error arguments become a structured `err` (message, code, stack),
 * everything else is formatted into the message like console would.
 */
export function fromConsoleArgs(args: unknown[]): { area: string; msg: string; fields?: Record<string, unknown> } {
  const errors = args.filter((a): a is Error => a instanceof Error);
  const rest = args.filter((a) => !(a instanceof Error));
  let msg = rest.length ? format(...(rest as [unknown, ...unknown[]])) : "";
  let area = "server";
  const m = /^\s*\[([A-Za-z0-9 _.:/-]{1,40})\]\s*/.exec(msg);
  if (m) {
    area = m[1].trim().toLowerCase().replace(/\s+/g, "-");
    msg = msg.slice(m[0].length);
  }
  msg = msg.replace(/[:\s]+$/, "");
  if (!msg && errors[0]) msg = errors[0].message;
  const fields = errors.length ? { err: serializeError(errors[0]) } : undefined;
  return { area: areaAlias(area, msg), msg: msg || "(no message)", fields };
}

/** A few un-prefixed messages the server logs, named by what they are about. */
function areaAlias(area: string, msg: string): string {
  if (area !== "server") return area;
  if (/^indexer/i.test(msg)) return "search";
  if (/^factory/i.test(msg)) return "automations";
  return area;
}

let installed = false;
/** Route console.* through the logger. Idempotent. */
export function installConsoleBridge(): void {
  if (installed) return;
  installed = true;
  const emit = (level: LogLevel) => (...args: unknown[]) => {
    const { area, msg, fields } = fromConsoleArgs(args);
    write(level, area, msg, fields);
  };
  console.debug = emit("debug");
  console.log = emit("info");
  console.info = emit("info");
  console.warn = emit("warn");
  console.error = emit("error");
}
