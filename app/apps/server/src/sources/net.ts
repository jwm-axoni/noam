import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { SourceError } from "./types.js";

/**
 * Outbound HTTP for sources, with an SSRF guard. A source's base URL is
 * admin-supplied, and the server fetching it runs inside someone's cloud
 * network, so every request:
 *   - must be https, carry no credentials in the URL, and stay on the source's
 *     configured ORIGIN (a pagination link pointing elsewhere is refused);
 *   - resolves its host first and is refused if ANY address is private,
 *     loopback, link-local, CGNAT, multicast, documentation or unspecified
 *     (IPv4, IPv6, and IPv4-mapped/NAT64 forms), unless the instance opts in
 *     with SOURCES_ALLOW_PRIVATE_NETWORKS (a self-hosted wiki on the LAN);
 *   - never follows a redirect (`redirect: "manual"`; a 3xx is an error);
 *   - is time-boxed and size-capped.
 *
 * Known limit: the address is checked by a lookup just before `fetch`, which
 * resolves again, so a DNS answer that changes between the two (rebinding) is
 * not covered. Pinning the connection to the checked address needs a custom
 * dispatcher; listed as a follow-up.
 */

export type LookupFn = (host: string) => Promise<Array<{ address: string; family: number }>>;

export const defaultLookup: LookupFn = (host) => dnsLookup(host, { all: true, verbatim: true });

function v4Private(ip: string): boolean {
  const p = ip.split(".").map((x) => Number(x));
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true;
  const [a, b, c] = p;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

export function expandV6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  // Trailing dotted IPv4 → two hextets.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const p = v4[1].split(".").map(Number);
    s = s.slice(0, -v4[1].length) + ((p[0] << 8) | p[1]).toString(16) + ":" + ((p[2] << 8) | p[3]).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const parts = [...head, ...Array(Math.max(0, fill)).fill("0"), ...tail];
  if (parts.length !== 8) return null;
  const out = parts.map((h) => parseInt(h, 16));
  return out.some((x) => !Number.isFinite(x) || x < 0 || x > 0xffff) ? null : out;
}

/** True for any address a source must not reach. Unparseable counts as private. */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return v4Private(ip);
  if (kind !== 6) return true;
  const h = expandV6(ip);
  if (!h) return true;
  const embeddedV4 = () => `${h[6] >> 8}.${h[6] & 255}.${h[7] >> 8}.${h[7] & 255}`;
  if (h.slice(0, 6).every((x) => x === 0)) return true; // ::, ::1, ::a.b.c.d (IPv4-compatible)
  if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) return v4Private(embeddedV4()); // ::ffff:a.b.c.d
  if (h.slice(0, 4).every((x) => x === 0) && h[4] === 0xffff && h[5] === 0) return true; // ::ffff:0:a.b.c.d (SIIT)
  if (h[0] === 0x64 && h[1] === 0xff9b) return true; // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
  if (h[0] === 0x2002) return true; // 6to4 (embeds an IPv4 we cannot vouch for)
  if (h[0] === 0x2001 && h[1] === 0x0000) return true; // Teredo
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // documentation
  if ((h[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((h[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((h[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((h[0] & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/**
 * Validate a configured base URL; returns its origin (no path, no trailing
 * slash). Port 443 only, unless the instance allows private networks (a wiki on
 * the LAN may well listen elsewhere).
 */
export function parseBaseUrl(raw: unknown, allowAnyPort = false): string {
  if (typeof raw !== "string" || raw.length > 2048) {
    throw new SourceError(400, "invalid_base_url", "baseUrl must be an https URL");
  }
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new SourceError(400, "invalid_base_url", "baseUrl must be an https URL");
  }
  if (u.protocol !== "https:") throw new SourceError(400, "invalid_base_url", "baseUrl must use https");
  if (u.username || u.password) {
    throw new SourceError(400, "invalid_base_url", "baseUrl must not carry credentials");
  }
  if (u.port && !allowAnyPort) throw new SourceError(400, "invalid_base_url", "baseUrl must use the default https port");
  return u.origin;
}

/** Refuse a host that resolves to a non-public address (see module doc). */
export async function assertPublicHost(host: string, lookup: LookupFn, allowPrivate: boolean): Promise<void> {
  if (allowPrivate) return;
  const bare = host.replace(/^\[|\]$/g, "");
  let addrs: Array<{ address: string }>;
  if (isIP(bare)) addrs = [{ address: bare }];
  else {
    try {
      addrs = await lookup(bare);
    } catch {
      throw new SourceError(502, "host_unresolvable", "Could not resolve the source's host");
    }
  }
  if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) {
    throw new SourceError(
      400,
      "private_address",
      "The source URL resolves to a private or loopback address, which sources may not reach",
    );
  }
}

/**
 * Read a response body, at most `max` bytes. Streams it and cancels the
 * reader the moment the total passes `max`, so a source that sends far more
 * than the cap (or never stops) costs at most `max` + one chunk of memory.
 */
export async function readCapped(res: Response, max: number): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        throw new SourceError(502, "upstream_too_large", "The source's answer is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export interface GuardedFetchOptions {
  origin: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
}

/** GET a JSON document from `url`, which must be on `opts.origin`. */
export async function guardedGetJson(url: string, env: { fetch: typeof fetch; lookup: LookupFn; allowPrivateNetworks: boolean }, opts: GuardedFetchOptions): Promise<unknown> {
  const u = new URL(url);
  if (
    u.origin !== opts.origin ||
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    (u.port && !env.allowPrivateNetworks)
  ) {
    throw new SourceError(400, "off_origin", "Refused a request outside the source's configured URL");
  }
  await assertPublicHost(u.hostname, env.lookup, env.allowPrivateNetworks);
  let res: Response;
  try {
    res = await env.fetch(u.toString(), {
      method: "GET",
      redirect: "manual",
      headers: { accept: "application/json", ...(opts.headers ?? {}) },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });
  } catch {
    throw new SourceError(502, "upstream_unreachable", "Could not reach the source");
  }
  if (res.status >= 300 && res.status < 400) {
    throw new SourceError(502, "upstream_redirect", "The source answered with a redirect, which is not followed");
  }
  if (res.status === 401 || res.status === 403) {
    throw new SourceError(502, "upstream_auth", "The source refused the credentials");
  }
  if (res.status === 404) throw new SourceError(502, "upstream_not_found", "The source answered 404");
  if (!res.ok) throw new SourceError(502, "upstream_error", "The source answered with an error");
  const max = opts.maxBytes ?? 32 * 1024 * 1024;
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > max) {
    // Refused on the declared size alone: never read a byte of it.
    await res.body?.cancel().catch(() => {});
    throw new SourceError(502, "upstream_too_large", "The source's answer is too large");
  }
  const buf = await readCapped(res, max);
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw new SourceError(502, "upstream_bad_json", "The source did not answer with JSON");
  }
}
