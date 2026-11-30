import type { MiddlewareHandler } from "hono";

/**
 * Transport security for the HTTP listener: what the server refuses to start
 * with, and the headers every response carries.
 *
 * Everything a client sends (passwords, session tokens, page text as Yjs
 * updates, MCP calls) rides the one HTTP origin, so whether it is encrypted on
 * the wire is decided by that origin's scheme. TLS itself is terminated in
 * front of this process (a reverse proxy or the platform's edge); the server
 * cannot see it, but it can refuse a public address that is plain http, and it
 * can tell browsers to never come back over http (HSTS).
 */

/** Hosts that never leave the machine, where plain http is not on the wire. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "::1" ||
    /^127(?:\.\d{1,3}){3}$/.test(h)
  );
}

/**
 * Why `publicUrl` (BETTER_AUTH_URL) must not be used in production, or `null`
 * when it is fine. A plain-http public address means passwords and session
 * tokens cross the network in the clear and Better Auth's session cookie is
 * issued without `Secure`, so production refuses it unless the operator opts
 * out explicitly (`ALLOW_INSECURE_HTTP=on`, for a closed lab network).
 * Loopback is always allowed: nothing leaves the machine.
 */
export function publicUrlProblem(
  publicUrl: string,
  opts: { production: boolean; allowInsecureHttp: boolean },
): string | null {
  // Outside production nothing here is fatal: local setups that worked before
  // (even a bare `localhost:3010`) keep working.
  if (!opts.production) return null;
  let parsed: URL;
  try {
    parsed = new URL(publicUrl);
  } catch {
    return `BETTER_AUTH_URL is not a valid URL (got "${publicUrl}")`;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return `BETTER_AUTH_URL must be an http(s) URL (got "${parsed.protocol}")`;
  }
  if (opts.allowInsecureHttp) return null;
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    return (
      `BETTER_AUTH_URL is plain http (${parsed.origin}). In production it must be the https address ` +
      "clients reach, so passwords and session tokens are encrypted in transit. Put the server behind " +
      "TLS (see docs/DEPLOY.md), or set ALLOW_INSECURE_HTTP=on to accept unencrypted traffic on a closed network."
    );
  }
  return null;
}

/**
 * One year. No `includeSubDomains`: Noam does not know the domain layout it is
 * deployed into, and on an apex address that flag would force every other
 * subdomain of the company onto https for a year. A proxy in front can add it.
 */
export const HSTS_VALUE = "max-age=31536000";

/**
 * Baseline headers on every HTTP response, set only where the route did not
 * set its own (the public page `/p/*` keeps its stricter `no-referrer` and its
 * own CSP):
 *
 * - `Strict-Transport-Security` when the public address is https, so a browser
 *   that has reached the server once never falls back to http (a downgrade on a
 *   hostile network). Over plain http it would be ignored, so it is not sent.
 * - `X-Content-Type-Options: nosniff`.
 * - `Referrer-Policy: strict-origin-when-cross-origin`, so a page URL (which can
 *   carry a doc id or a link token) never leaves in a Referer to another site.
 * - `X-Frame-Options: DENY` (clickjacking), except on `/p/*`, whose read-only
 *   page has no controls to trick anyone into pressing.
 *
 * WebSocket upgrades (`/sync`, `/vault-sync`) are answered by the Node server
 * before Hono and never pass through here; they ride the same origin, so the
 * same TLS covers them.
 */
export function securityHeaders(publicUrl: string): MiddlewareHandler {
  let https = false;
  try {
    https = new URL(publicUrl).protocol === "https:";
  } catch {
    https = false;
  }
  return async (c, next) => {
    await next();
    const wanted: [string, string][] = [
      ["X-Content-Type-Options", "nosniff"],
      ["Referrer-Policy", "strict-origin-when-cross-origin"],
    ];
    if (https) wanted.push(["Strict-Transport-Security", HSTS_VALUE]);
    if (!c.req.path.startsWith("/p/")) wanted.push(["X-Frame-Options", "DENY"]);
    const apply = (headers: Headers) => {
      for (const [k, v] of wanted) if (!headers.has(k)) headers.set(k, v);
    };
    try {
      apply(c.res.headers);
    } catch {
      // A Response built elsewhere (e.g. `Response.redirect`) can have
      // immutable headers: copy it once, then set them.
      const res = new Response(c.res.body, c.res);
      apply(res.headers);
      c.res = res;
    }
  };
}
