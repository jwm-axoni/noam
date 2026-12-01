import { isIP } from "node:net";
import { isLoopbackHost } from "../../http/transport-security.js";
import { checkedVectors, EmbedderError, fingerprintOf, type AsyncEmbedder } from "./types.js";

/**
 * An OpenAI-compatible `/embeddings` client: OpenAI itself and most hosted
 * providers, and self-hosted inference servers (vLLM, Ollama, TEI, LiteLLM…)
 * that speak the same API. Text leaves the server, so it is EXTERNAL: the
 * worker sends a managed page only when `egress/policy.ts` approves `model`.
 *
 * Transport rules, as for the SSO issuer (docs/SECURITY.md): in production the
 * endpoint must be https, except on loopback or with `ALLOW_INSECURE_HTTP=on`
 * for a closed network. Never credentials in the URL, never a link-local
 * address (cloud metadata services), never a redirect followed. The key is
 * sent only as the bearer header and is never logged or returned.
 */

export interface EndpointRules {
  production: boolean;
  allowInsecureHttp: boolean;
}

/** Why this base URL may not be called, or null. Content-free codes. */
export function endpointProblem(raw: string, rules: EndpointRules): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "invalid_url";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "invalid_url";
  if (url.username || url.password) return "credentials_in_url";
  if (url.search || url.hash) return "invalid_url";
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host) && /^(169\.254\.|fe[89ab][0-9a-f]:)/.test(host)) return "link_local_address";
  if (url.protocol === "http:" && rules.production && !rules.allowInsecureHttp && !isLoopbackHost(host)) {
    return "https_required";
  }
  return null;
}

export interface OpenAiEmbedderOptions extends Partial<EndpointRules> {
  baseUrl: string;
  model: string;
  apiKey?: string | null;
  /** The vector size. Null: learn it from the answer (`probeDimension`). */
  dim: number;
  timeoutMs?: number;
  /** Texts per request. */
  batchSize?: number;
  fetch?: typeof fetch;
}

/** The answer is read up to this many bytes (about 40k float vectors). */
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_CHARS = 24_000;

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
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
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(parts, total).toString("utf8");
}

/** One POST to `<baseUrl>/embeddings`, the vectors in input order, checked against `dim` (null = any one size). */
async function request(opts: OpenAiEmbedderOptions, texts: string[], dim: number | null): Promise<number[][]> {
  const problem = endpointProblem(opts.baseUrl, {
    production: opts.production ?? process.env.NODE_ENV === "production",
    allowInsecureHttp: opts.allowInsecureHttp ?? false,
  });
  if (problem) throw new EmbedderError("invalid_endpoint");
  const doFetch = opts.fetch ?? fetch;
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;
  let res: Response;
  try {
    res = await doFetch(`${opts.baseUrl.replace(/\/+$/, "")}/embeddings`, {
      method: "POST",
      headers,
      // An endpoint refuses an empty string; a lone space embeds as "nothing".
      body: JSON.stringify({ model: opts.model, input: texts.map((t) => t.slice(0, MAX_CHARS) || " "), encoding_format: "float" }),
      redirect: "manual",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });
  } catch {
    throw new EmbedderError("unavailable");
  }
  if (res.status === 429) throw new EmbedderError("rate_limited", 429);
  if (res.status === 401 || res.status === 403) throw new EmbedderError("unauthorized", res.status);
  if (res.status >= 500) throw new EmbedderError("unavailable", res.status);
  if (res.status >= 400) throw new EmbedderError("bad_request", res.status);
  if (res.status !== 200) throw new EmbedderError("bad_response", res.status);
  let body: unknown;
  try {
    body = JSON.parse(await readCapped(res));
  } catch (err) {
    throw err instanceof EmbedderError ? err : new EmbedderError("bad_response");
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
    id: fingerprintOf("openai", opts.model, opts.dim),
    adapter: "openai",
    model: opts.model,
    dim: opts.dim,
    isExternal: true,
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += batchSize) {
        out.push(...(await request(opts, texts.slice(i, i + batchSize), opts.dim)));
      }
      return out;
    },
  };
}
