import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { caresLookup } from "../../attachments/import-url.js";
import { isLoopbackHost } from "../../http/transport-security.js";
import { expandV6, isPrivateAddress, type LookupFn } from "../../sources/net.js";
import { checkedVectors, EmbedderError, fingerprintOf, type AsyncEmbedder } from "./types.js";

/**
 * An OpenAI-compatible `/embeddings` client: OpenAI itself and most hosted
 * providers, and self-hosted inference servers (vLLM, Ollama, TEI, LiteLLM…)
 * that speak the same API. Text leaves the server, so it is EXTERNAL: the
 * worker sends a managed page only when `egress/policy.ts` approves `model`.
 *
 * Transport rules (docs/SECURITY.md):
 *   - https in production, except plain http to loopback or with
 *     `ALLOW_INSECURE_HTTP=on` for a closed network; never credentials, a query
 *     or a fragment in the URL; never a redirect followed.
 *   - WHERE it may connect is decided on every request from the addresses the
 *     host resolves to, not from its name, and the socket is PINNED to the
 *     address that was checked, so a DNS answer that changes in between (DNS
 *     rebinding) cannot move it:
 *       link-local, cloud metadata (169.254.0.0/16, fe80::/10), unspecified and
 *       multicast addresses, in any spelling (IPv4-mapped IPv6 included):
 *       always refused;
 *       loopback: allowed outside production (a model on the developer's own
 *       machine), in production only with `EMBEDDINGS_ALLOW_PRIVATE_NETWORKS=on`;
 *       private networks (10/8, 172.16/12, 192.168/16, CGNAT, fc00::/7, …):
 *       only with `EMBEDDINGS_ALLOW_PRIVATE_NETWORKS=on`, the switch for a
 *       company's own inference server on its LAN.
 *   - The key is sent only as the bearer header and is never logged or returned.
 */

export interface EndpointRules {
  production: boolean;
  allowInsecureHttp: boolean;
  /** `EMBEDDINGS_ALLOW_PRIVATE_NETWORKS`: a self-hosted endpoint on a private network or loopback. */
  allowPrivateNetworks: boolean;
}

export type AddressClass = "blocked" | "loopback" | "private" | "public";

function v4Class(ip: string): AddressClass {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return "blocked";
  const [a, b] = p;
  if (a === 169 && b === 254) return "blocked"; // link-local, cloud metadata
  if (a === 0 || a >= 224) return "blocked"; // unspecified, multicast, reserved
  if (a === 127) return "loopback";
  return isPrivateAddress(ip) ? "private" : "public";
}

/** What kind of address this is, for the rules above. Unparseable is blocked. */
export function addressClass(ip: string): AddressClass {
  const kind = isIP(ip);
  if (kind === 4) return v4Class(ip);
  if (kind !== 6) return "blocked";
  const h = expandV6(ip);
  if (!h) return "blocked";
  const v4 = () => `${h[6] >> 8}.${h[6] & 255}.${h[7] >> 8}.${h[7] & 255}`;
  if (h.every((x) => x === 0)) return "blocked"; // ::
  if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return "loopback"; // ::1
  if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) return v4Class(v4()); // ::ffff:a.b.c.d
  if (h.slice(0, 6).every((x) => x === 0)) return v4Class(v4()); // ::a.b.c.d (IPv4-compatible)
  if ((h[0] & 0xffc0) === 0xfe80) return "blocked"; // fe80::/10 link-local
  if ((h[0] & 0xff00) === 0xff00) return "blocked"; // multicast
  return isPrivateAddress(ip) ? "private" : "public";
}

/** Why an address may not be reached under these rules, or null. */
export function addressProblem(ip: string, rules: EndpointRules): string | null {
  switch (addressClass(ip)) {
    case "blocked":
      return "link_local_address";
    case "loopback":
      return !rules.production || rules.allowPrivateNetworks ? null : "private_address";
    case "private":
      return rules.allowPrivateNetworks ? null : "private_address";
    case "public":
      return null;
  }
}

/**
 * Why this base URL may not be called, or null. Content-free codes. Checks the
 * URL itself and a host that IS an address (or `localhost`); a name is checked
 * again, by what it resolves to, on every request.
 */
export function endpointProblem(raw: string, rules: EndpointRules): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "invalid_url";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "invalid_url";
  if (url.username || url.password) return "credentials_in_url";
  // `new URL("…/v1#").hash` is "", so the raw text is checked too: a bare `#`
  // or `?` would turn the `/embeddings` appended later into a fragment or query.
  if (url.search || url.hash || /[?#]/.test(raw)) return "invalid_url";
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host)) {
    const problem = addressProblem(host, rules);
    if (problem) return problem;
  } else if (isLoopbackHost(host) && rules.production && !rules.allowPrivateNetworks) {
    return "private_address";
  }
  if (url.protocol === "http:" && rules.production && !rules.allowInsecureHttp && !isLoopbackHost(host)) {
    return "https_required";
  }
  return null;
}

interface Pinned {
  address: string;
  family: 4 | 6;
}

/** Resolve the host and return the one address to connect to; every answer must pass. */
export async function resolveEndpoint(url: URL, rules: EndpointRules, lookup: LookupFn): Promise<Pinned> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const kind = isIP(host);
  let addrs: Array<{ address: string; family: number }>;
  if (kind) addrs = [{ address: host, family: kind }];
  else if (host.toLowerCase() === "localhost" || host.toLowerCase().endsWith(".localhost")) {
    addrs = [{ address: "127.0.0.1", family: 4 }];
  } else {
    try {
      addrs = await lookup(host);
    } catch {
      throw new EmbedderError("unavailable");
    }
  }
  if (addrs.length === 0) throw new EmbedderError("unavailable");
  // Every address the name has must pass, or a second answer could be dialled.
  if (addrs.some((a) => addressProblem(a.address, rules) !== null)) throw new EmbedderError("invalid_endpoint");
  const pick = addrs.find((a) => a.family === 4) ?? addrs[0];
  return { address: pick.address, family: pick.family === 6 ? 6 : 4 };
}

export interface PostRequest {
  url: URL;
  pinned: Pinned;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

/** The answer: its status and its body read up to `MAX_RESPONSE_BYTES`. */
export interface PostResponse {
  status: number;
  text: string;
}

/** Sends one request to exactly the pinned address. Tests inject their own. */
export type PinnedPost = (req: PostRequest) => Promise<PostResponse>;

/** The answer is read up to this many bytes (about 40k float vectors). */
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_CHARS = 24_000;

/**
 * The production transport: node's http(s) client whose `lookup` only ever
 * answers the vetted address (no agent keep-alive, so no pooled socket skips
 * it; no proxy; no redirect follow; TLS still checks the URL's host name).
 */
export const pinnedPost: PinnedPost = (r) =>
  new Promise<PostResponse>((resolve, reject) => {
    const lookup: LookupFunction = (_host, opts, cb) => {
      if ((opts as { all?: boolean }).all) {
        (cb as unknown as (e: null, a: Pinned[]) => void)(null, [r.pinned]);
      } else cb(null, r.pinned.address, r.pinned.family);
    };
    const mod = r.url.protocol === "https:" ? https : http;
    const req = mod.request(
      r.url,
      {
        method: "POST",
        agent: false,
        lookup,
        headers: { ...r.headers, "content-length": Buffer.byteLength(r.body).toString(), "accept-encoding": "identity" },
        signal: AbortSignal.timeout(r.timeoutMs),
      },
      (res) => {
        const parts: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            res.destroy();
            reject(new EmbedderError("bad_response"));
            return;
          }
          parts.push(chunk);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString("utf8") }));
        res.on("error", () => reject(new EmbedderError("unavailable")));
      },
    );
    req.on("error", (err) => reject(err instanceof EmbedderError ? err : new EmbedderError("unavailable")));
    req.end(r.body);
  });

/** A `fetch` as a transport (tests): the address is still resolved and checked first. */
export function fetchPost(doFetch: typeof fetch): PinnedPost {
  return async (r) => {
    const res = await doFetch(r.url.toString(), {
      method: "POST",
      headers: r.headers,
      body: r.body,
      redirect: "manual",
      signal: AbortSignal.timeout(r.timeoutMs),
    });
    let text = "";
    if (res.body) {
      const reader = res.body.getReader();
      const parts: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new EmbedderError("bad_response");
        }
        parts.push(value);
      }
      text = Buffer.concat(parts, total).toString("utf8");
    }
    return { status: res.status, text };
  };
}

export interface OpenAiEmbedderOptions extends Partial<EndpointRules> {
  baseUrl: string;
  model: string;
  apiKey?: string | null;
  /** The vector size. */
  dim: number;
  timeoutMs?: number;
  /** Texts per request. */
  batchSize?: number;
  /** Tests: a fake endpoint (still behind the address checks). */
  fetch?: typeof fetch;
  /** Tests: the transport itself. */
  post?: PinnedPost;
  /** Resolves the host (default: c-ares, A and AAAA, with a timeout). */
  lookup?: LookupFn;
}

function rulesOf(opts: Partial<EndpointRules>): EndpointRules {
  return {
    production: opts.production ?? process.env.NODE_ENV === "production",
    allowInsecureHttp: opts.allowInsecureHttp ?? false,
    allowPrivateNetworks: opts.allowPrivateNetworks ?? false,
  };
}

/** One POST to `<baseUrl>/embeddings`, the vectors in input order, checked against `dim` (null = any one size). */
async function request(
  opts: OpenAiEmbedderOptions,
  texts: string[],
  dim: number | null,
  beforeSend?: () => Promise<void>,
): Promise<number[][]> {
  const rules = rulesOf(opts);
  if (endpointProblem(opts.baseUrl, rules)) throw new EmbedderError("invalid_endpoint");
  const url = new URL(`${opts.baseUrl.replace(/\/+$/, "")}/embeddings`);
  const pinned = await resolveEndpoint(url, rules, opts.lookup ?? caresLookup);
  const post = opts.post ?? (opts.fetch ? fetchPost(opts.fetch) : pinnedPost);
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;
  // Past the URL and DNS/address checks, right before the transport connects:
  // a throw here (the audit failed) sends nothing.
  await beforeSend?.();
  let res: PostResponse;
  try {
    res = await post({
      url,
      pinned,
      headers,
      // An endpoint refuses an empty string; a lone space embeds as "nothing".
      body: JSON.stringify({ model: opts.model, input: texts.map((t) => t.slice(0, MAX_CHARS) || " "), encoding_format: "float" }),
      timeoutMs: opts.timeoutMs ?? 30_000,
    });
  } catch (err) {
    throw err instanceof EmbedderError ? err : new EmbedderError("unavailable");
  }
  if (res.status === 429) throw new EmbedderError("rate_limited", 429);
  if (res.status === 401 || res.status === 403) throw new EmbedderError("unauthorized", res.status);
  if (res.status >= 500) throw new EmbedderError("unavailable", res.status);
  if (res.status >= 400) throw new EmbedderError("bad_request", res.status);
  if (res.status !== 200) throw new EmbedderError("bad_response", res.status);
  let body: unknown;
  try {
    body = JSON.parse(res.text);
  } catch {
    throw new EmbedderError("bad_response");
  }
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data) || data.length !== texts.length) throw new EmbedderError("bad_response");
  const ordered = new Array<unknown>(texts.length);
  for (const d of data as Array<{ index?: unknown; embedding?: unknown }>) {
    const i = d?.index;
    if (typeof i !== "number" || !Number.isInteger(i) || i < 0 || i >= texts.length || ordered[i] !== undefined) {
      throw new EmbedderError("bad_response");
    }
    ordered[i] = d.embedding;
  }
  return checkedVectors(ordered, texts.length, dim);
}

/**
 * Ask the endpoint for one vector of a fixed, content-free text and return its
 * size: how a dimension left unset is learned before anything is stored.
 */
export async function probeDimension(opts: Omit<OpenAiEmbedderOptions, "dim">): Promise<number> {
  const [v] = await request({ ...opts, dim: 0 }, ["Noam embedding dimension check"], null);
  return v.length;
}

export function createOpenAiEmbedder(opts: OpenAiEmbedderOptions): AsyncEmbedder {
  if (!Number.isInteger(opts.dim) || opts.dim <= 0) throw new EmbedderError("bad_request");
  const batchSize = Math.max(1, opts.batchSize ?? 64);
  return {
    id: fingerprintOf("openai", opts.model, opts.dim, opts.baseUrl),
    adapter: "openai",
    model: opts.model,
    dim: opts.dim,
    isExternal: true,
    maxBatchSize: batchSize,
    async embed(texts, embedOpts) {
      const out: number[][] = [];
      // Once, before the first request that actually goes out.
      let beforeSend = embedOpts?.beforeSend;
      for (let i = 0; i < texts.length; i += batchSize) {
        const first = beforeSend;
        beforeSend = undefined;
        out.push(...(await request(opts, texts.slice(i, i + batchSize), opts.dim, first)));
      }
      return out;
    },
  };
}
