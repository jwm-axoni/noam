import { Resolver } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import type { LookupFunction } from "node:net";
import { isPrivateAddress, type LookupFn } from "../sources/net.js";

/**
 * Fetch one web image so a pasted `![](https://…)` can be stored in the vault
 * instead of hotlinked. The URL comes from clipboard HTML, i.e. from any page a
 * member copied, and the server fetching it sits inside someone's network, so:
 *
 *   - http or https only, default port only, no credentials in the URL;
 *   - the host is resolved FIRST and refused if ANY address is private,
 *     loopback, link-local (169.254.169.254, the cloud metadata address),
 *     CGNAT, ULA, multicast, documentation or a mapped/NAT64 form of those
 *     (`sources/net.ts isPrivateAddress`, the connected-sources guard);
 *   - the connection is PINNED to the address that passed the check (the
 *     request's `lookup` returns it), so a DNS answer that changes between the
 *     check and the connect (rebinding) cannot point the socket elsewhere. TLS
 *     still verifies the certificate against the hostname;
 *   - redirects are followed by hand, at most `MAX_REDIRECTS`, and every hop
 *     goes through the same checks and pinning;
 *   - one deadline covers the whole chain, and the body is capped while it
 *     streams (a declared Content-Length over the cap is refused unread);
 *   - only raster images are kept, decided by their magic bytes, never by the
 *     server's Content-Type: PNG, JPEG, GIF, WebP, AVIF, BMP. SVG is refused
 *     (it is a document that can carry script).
 *
 * No cookies or auth headers are ever sent. Errors carry a stable `code`.
 */

export const IMAGE_IMPORT_MAX_BYTES = 10 * 1024 * 1024;
export const IMAGE_IMPORT_TIMEOUT_MS = 10_000;
export const MAX_REDIRECTS = 3;
const MAX_URL_LENGTH = 4096;

export class ImageImportError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface PinnedAddress {
  address: string;
  family: number;
}

export interface PinnedResponse {
  status: number;
  /** Lower-cased header names. */
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Buffer>;
  destroy(): void;
}

/** One GET of `url`, connecting ONLY to `pinned`. Injectable for tests. */
export type PinnedGet = (url: URL, pinned: PinnedAddress, signal: AbortSignal) => Promise<PinnedResponse>;

export interface ImageImportDeps {
  lookup: LookupFn;
  get: PinnedGet;
  /** Lift the private-address refusal (tests only; no env switch on purpose). */
  allowPrivate?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
}

export interface ImportedImage {
  bytes: Buffer;
  mime: string;
  ext: string;
}

/** Parse and vet a URL before anything is resolved. */
export function parseImageUrl(raw: unknown): URL {
  if (typeof raw !== "string" || !raw.trim() || raw.length > MAX_URL_LENGTH) {
    throw new ImageImportError(400, "invalid_url", "url must be an http(s) URL");
  }
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new ImageImportError(400, "invalid_url", "url must be an http(s) URL");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new ImageImportError(400, "invalid_url", "url must use http or https");
  }
  if (u.username || u.password) {
    throw new ImageImportError(400, "invalid_url", "url must not carry credentials");
  }
  // WHATWG URL drops a port equal to the scheme default, so any port left is
  // a non-default one (an internal service on :8080, :6379, …).
  if (u.port) throw new ImageImportError(400, "invalid_url", "url must use the default port");
  if (!u.hostname) throw new ImageImportError(400, "invalid_url", "url must name a host");
  return u;
}

/** How long one DNS query may take (per record type, one try). */
const DNS_TIMEOUT_MS = 3_000;

/**
 * DNS through c-ares (`dns.Resolver`), NOT `dns.lookup`: getaddrinfo runs on
 * libuv's 4-thread pool with no timeout, so a few imports aimed at a domain
 * whose DNS never answers would stall fs, crypto and every other lookup in
 * the process. c-ares is off that pool and times out. A and AAAA together.
 */
export const caresLookup: LookupFn = async (host) => {
  const resolver = new Resolver({ timeout: DNS_TIMEOUT_MS, tries: 1 });
  const [v4, v6] = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
  const out = [
    ...(v4.status === "fulfilled" ? v4.value.map((address) => ({ address, family: 4 })) : []),
    ...(v6.status === "fulfilled" ? v6.value.map((address) => ({ address, family: 6 })) : []),
  ];
  if (!out.length) throw new Error("ENOTFOUND");
  return out;
};

/** Resolve `host` and return the address to pin, refusing any private one. */
export async function resolvePublic(
  host: string,
  lookup: LookupFn,
  allowPrivate: boolean,
  signal?: AbortSignal,
): Promise<PinnedAddress> {
  const bare = host.replace(/^\[|\]$/g, "");
  let addrs: Array<{ address: string; family: number }>;
  const kind = isIP(bare);
  if (kind) addrs = [{ address: bare, family: kind }];
  else {
    try {
      addrs = await abortable(lookup(bare), signal);
    } catch (err) {
      if (signal?.aborted) throw new ImageImportError(504, "upstream_timeout", "The image took too long to load");
      if (err instanceof ImageImportError) throw err;
      throw new ImageImportError(502, "host_unresolvable", "Could not resolve the image's host");
    }
  }
  if (!addrs.length) throw new ImageImportError(502, "host_unresolvable", "Could not resolve the image's host");
  if (!allowPrivate && addrs.some((a) => isPrivateAddress(a.address))) {
    throw new ImageImportError(400, "private_address", "The image URL points at a private or internal address");
  }
  // Prefer IPv4: plenty of hosts have no IPv6 route, and every answer passed.
  const pick = addrs.find((a) => a.family === 4) ?? addrs[0];
  return { address: pick.address, family: pick.family === 6 ? 6 : 4 };
}

/** `p`, or a rejection as soon as `signal` aborts (the work itself may run on). */
function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

const IMAGE_TYPES: Array<{ mime: string; ext: string; test: (b: Buffer) => boolean }> = [
  { mime: "image/png", ext: "png", test: (b) => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: "image/jpeg", ext: "jpg", test: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: "image/gif", ext: "gif", test: (b) => b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1")) },
  {
    mime: "image/webp",
    ext: "webp",
    test: (b) => b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
  },
  {
    mime: "image/avif",
    ext: "avif",
    test: (b) => b.length >= 12 && b.subarray(4, 8).toString("latin1") === "ftyp" && /^avi[fs]$/.test(b.subarray(8, 12).toString("latin1")),
  },
  { mime: "image/bmp", ext: "bmp", test: (b) => b.length >= 14 && b[0] === 0x42 && b[1] === 0x4d },
];

/** The raster image type the bytes really are, or null. */
export function sniffImage(bytes: Buffer): { mime: string; ext: string } | null {
  const hit = IMAGE_TYPES.find((t) => t.test(bytes));
  return hit ? { mime: hit.mime, ext: hit.ext } : null;
}

function header(res: PinnedResponse, name: string): string | undefined {
  const v = res.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

async function readBody(res: PinnedResponse, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of res.body) {
      total += chunk.byteLength;
      if (total > max) throw new ImageImportError(413, "image_too_large", "The image is too large to import");
      chunks.push(chunk);
    }
  } finally {
    res.destroy();
  }
  return Buffer.concat(chunks, total);
}

/** Fetch `rawUrl` under every rule in the module doc and return a vetted image. */
export async function fetchRemoteImage(rawUrl: unknown, deps: ImageImportDeps): Promise<ImportedImage> {
  const max = deps.maxBytes ?? IMAGE_IMPORT_MAX_BYTES;
  const signal = AbortSignal.timeout(deps.timeoutMs ?? IMAGE_IMPORT_TIMEOUT_MS);
  let url = parseImageUrl(rawUrl);
  for (let hop = 0; ; hop++) {
    const pinned = await resolvePublic(url.hostname, deps.lookup, !!deps.allowPrivate, signal);
    if (signal.aborted) throw new ImageImportError(504, "upstream_timeout", "The image took too long to load");
    let res: PinnedResponse;
    try {
      res = await deps.get(url, pinned, signal);
    } catch (err) {
      if (err instanceof ImageImportError) throw err;
      if (signal.aborted) throw new ImageImportError(504, "upstream_timeout", "The image took too long to load");
      throw new ImageImportError(502, "upstream_unreachable", "Could not reach the image's server");
    }
    if (res.status >= 300 && res.status < 400) {
      res.destroy();
      const location = header(res, "location");
      if (!location) throw new ImageImportError(502, "upstream_error", "The image's server answered with an error");
      if (hop >= MAX_REDIRECTS) throw new ImageImportError(502, "too_many_redirects", "The image redirected too many times");
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        throw new ImageImportError(502, "upstream_error", "The image's server answered with an error");
      }
      // Same rules for every hop: an https page may not hand us an http://
      // internal name either.
      url = parseImageUrl(next.toString());
      continue;
    }
    if (res.status !== 200) {
      res.destroy();
      throw new ImageImportError(502, "upstream_error", "The image's server answered with an error");
    }
    const declared = Number(header(res, "content-length") ?? "0");
    if (Number.isFinite(declared) && declared > max) {
      res.destroy();
      throw new ImageImportError(413, "image_too_large", "The image is too large to import");
    }
    let bytes: Buffer;
    try {
      bytes = await readBody(res, max);
    } catch (err) {
      if (err instanceof ImageImportError) throw err;
      if (signal.aborted) throw new ImageImportError(504, "upstream_timeout", "The image took too long to load");
      throw new ImageImportError(502, "upstream_unreachable", "Could not reach the image's server");
    }
    if (!bytes.length) throw new ImageImportError(415, "not_an_image", "The URL is not a supported image");
    const type = sniffImage(bytes);
    if (!type) throw new ImageImportError(415, "not_an_image", "The URL is not a supported image");
    return { bytes, ...type };
  }
}

/**
 * The production `PinnedGet`: node's http(s) client with a `lookup` that only
 * ever answers the vetted address. No agent keep-alive (a pooled socket would
 * be reused for a later request without consulting `lookup`), no proxy, no
 * decompression (a gzip bomb cannot inflate past the cap because nothing
 * inflates).
 */
export const pinnedGet: PinnedGet = (url, pinned, signal) =>
  new Promise<PinnedResponse>((resolve, reject) => {
    const lookup: LookupFunction = (_host, opts, cb) => {
      if ((opts as { all?: boolean }).all) {
        (cb as unknown as (e: null, a: PinnedAddress[]) => void)(null, [pinned]);
      } else cb(null, pinned.address, pinned.family);
    };
    const mod = url.protocol === "https:" ? https : http;
    const req = mod.request(
      url,
      {
        method: "GET",
        agent: false,
        lookup,
        signal,
        headers: {
          accept: "image/png,image/jpeg,image/gif,image/webp,image/avif,image/bmp;q=0.9,*/*;q=0.1",
          "accept-encoding": "identity",
          "user-agent": "Noam-image-import/1",
        },
      },
      (res) => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: res,
          destroy: () => res.destroy(),
        });
      },
    );
    req.on("error", reject);
    req.end();
  });

export const defaultImageImportDeps: ImageImportDeps = { lookup: caresLookup, get: pinnedGet };
