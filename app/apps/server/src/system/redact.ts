/**
 * Secret stripping for everything the system-health surfaces hand out: log
 * lines, grouped problems, "Copy for support" text and /metrics labels.
 *
 * Two layers. A field whose NAME says it holds a secret (password, token,
 * cookie, authorization, api key, secret, credential, session) is replaced
 * whole. Any string is then scrubbed of what LOOKS like a secret wherever it
 * sits: Noam's own token prefixes (mcp_, svc_, scim_, nmx_), bearer values,
 * JWTs, the userinfo of a URL (postgres://user:pass@host), and long hex or
 * base64 runs. Email addresses are kept in the log (an operator needs them)
 * but taken out of support text (`supportSafe`), which is meant to leave the
 * company.
 *
 * Pure. No page text ever reaches these paths: the logger is only ever given
 * error messages and small structured fields.
 */

const SECRET_KEY = /pass(word)?|secret|token|authori[sz]ation|cookie|api[-_]?key|credential|session|private[-_]?key|signature/i;

const REMOVED = "[removed]";

const PATTERNS: Array<[RegExp, string]> = [
  // URL userinfo: scheme://user:pass@host -> scheme://[removed]@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${REMOVED}@`],
  // Authorization header values.
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REMOVED}`],
  // Noam's own credential prefixes.
  [/\b(mcp|svc|scim|nmx|agt)_[A-Za-z0-9_-]{8,}/g, `$1_${REMOVED}`],
  // JWTs (three base64url parts).
  [/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, REMOVED],
  // Query-string secrets: ?token=..., &key=...
  [/([?&](?:token|key|secret|password|code|sig|signature|access_token)=)[^&\s]+/gi, `$1${REMOVED}`],
  // Long hex or base64-ish runs (40+), e.g. raw keys and hashes.
  [/\b[A-Fa-f0-9]{40,}\b/g, REMOVED],
  // Needs a digit, an upper and a lower case letter, so a long file path is not taken for a key.
  [/(?<![A-Za-z0-9+/])(?=[A-Za-z0-9+/]*\d)(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*[a-z])[A-Za-z0-9+/]{40,}={0,2}/g, REMOVED],
];

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

export function scrubString(s: string): string {
  let out = s;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

/** Scrub a value for the log: secret-named keys removed, every string scrubbed. Depth and size bounded. */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return scrubString(value.length > 4000 ? `${value.slice(0, 4000)}…` : value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (depth >= 4) return "[…]";
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (value instanceof Error) return serializeError(value, depth);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let n = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (++n > 50) break;
      out[k] = SECRET_KEY.test(k) ? REMOVED : redact(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function serializeError(err: Error, depth = 0): Record<string, unknown> {
  const e = err as Error & { code?: unknown; status?: unknown; cause?: unknown };
  const out: Record<string, unknown> = { name: e.name, message: scrubString(String(e.message ?? "")) };
  if (e.code !== undefined) out.code = redact(e.code, depth + 1);
  if (typeof e.status === "number") out.status = e.status;
  if (e.stack) out.stack = scrubString(e.stack.split("\n").slice(0, 12).join("\n"));
  if (e.cause instanceof Error && depth < 2) out.cause = serializeError(e.cause, depth + 1);
  return out;
}

/** Support text leaves the company: emails go too. */
export function supportSafe(s: string): string {
  return scrubString(s).replace(EMAIL, "[email]");
}

/**
 * The grouping key of a problem: area + message with the parts that change
 * every time taken out (emails, ids, numbers, quoted values, paths' ids), so
 * "invitation to a@x.com failed" and "invitation to b@y.com failed" are ONE
 * problem with a count of two.
 */
export function messageShape(message: string): string {
  return scrubString(message)
    .replace(EMAIL, "<email>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\b[A-Za-z0-9]{20,}\b/g, "<id>")
    .replace(/"[^"]{0,200}"|'[^']{0,200}'/g, "<value>")
    .replace(/\d+(\.\d+)?/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}
