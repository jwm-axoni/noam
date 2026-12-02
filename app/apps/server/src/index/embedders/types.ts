import { createHash } from "node:crypto";

/**
 * The batched, async embedder contract behind the passage index's vectors
 * (issue #201). Every adapter keeps the same promises, pinned by
 * `tests/embedder-contract.test.ts`:
 *
 *   - `embed(texts)` returns exactly one vector per text, in order, each of
 *     length `dim` and unit length (cosine similarity == dot product). An
 *     empty batch returns `[]` without any work.
 *   - `id` is the fingerprint `<adapter>:<model>:<dim>`: what a stored vector
 *     records as its `embedder_id`, so vectors of two models never mix.
 *   - `isExternal` says whether text leaves this server. An external adapter's
 *     `model` is the name `egress/policy.ts` checks as a `model:` destination.
 *   - Errors are an {@link EmbedderError} with a fixed code, never the upstream
 *     message or body: a provider error can quote the request, which is page
 *     text.
 */

export type EmbedderAdapter = "hashed" | "local" | "openai";

export interface AsyncEmbedder {
  readonly id: string;
  readonly adapter: EmbedderAdapter;
  readonly model: string;
  readonly dim: number;
  readonly isExternal: boolean;
  /**
   * The most texts one outbound request carries. An external adapter sets it:
   * a caller that checks its settings before each `embed` keeps a batch at or
   * under it, so one check covers one request and no more.
   */
  readonly maxBatchSize?: number;
  embed(texts: string[], opts?: EmbedOptions): Promise<number[][]>;
}

export interface EmbedOptions {
  /**
   * Called once, before the first request carrying the texts: after the URL
   * and DNS/address checks pass and immediately before the transport connects,
   * so a request refused by those checks never runs it. If it throws, nothing
   * is sent. A later connect or TLS failure can still follow it, so it marks a
   * dispatch, not a delivery. An adapter that sends nothing never calls it.
   * What records the egress (`egress/policy.ts mcpQueryEmbedCheck`'s allowed
   * rows) goes here, so no text leaves un-audited.
   */
  beforeSend?: () => Promise<void>;
}

export type EmbedderErrorCode =
  /** 429 from the endpoint: back off, then retry. */
  | "rate_limited"
  /** 5xx, a network failure or a timeout: retry with backoff. */
  | "unavailable"
  /** 401/403: the key is wrong or missing. Not retried until settings change. */
  | "unauthorized"
  /** Another 4xx: the endpoint refused the request (unknown model, input too long). */
  | "bad_request"
  /** The answer was not a list of one vector per text. */
  | "bad_response"
  /** A vector's length is not the configured `dim`. */
  | "dimension_mismatch"
  /** The built-in model's weights are not in the cache and downloading is off. */
  | "model_not_cached"
  /** The built-in model's runtime could not load or run. */
  | "model_failed"
  /** The settings name an endpoint this server will not call. */
  | "invalid_endpoint";

const RETRYABLE: ReadonlySet<EmbedderErrorCode> = new Set(["rate_limited", "unavailable"]);

export class EmbedderError extends Error {
  constructor(
    readonly code: EmbedderErrorCode,
    /** Upstream HTTP status, when there was one. Logged, never returned. */
    readonly status?: number,
  ) {
    super(`embedder: ${code}${status ? ` (${status})` : ""}`);
  }

  get retryable(): boolean {
    return RETRYABLE.has(this.code);
  }
}

/**
 * The normalized identity of an endpoint: lowercased scheme and host, port,
 * and the path without trailing slashes. Two endpoints can serve different
 * weights under one model name, so the endpoint is part of the fingerprint.
 */
export function endpointKey(baseUrl: string): string {
  let norm = baseUrl.trim();
  try {
    const u = new URL(norm);
    norm = `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    /* an unparseable URL is refused elsewhere; hash it as given */
  }
  return createHash("sha256").update(norm).digest("hex").slice(0, 12);
}

/**
 * The fingerprint a vector is stored under: `<adapter>:<model>:<dim>`, and for
 * an endpoint `@<endpointKey>` after it, so a vector of another endpoint never
 * counts as this one's even when the model name and size match.
 */
export function fingerprintOf(adapter: EmbedderAdapter, model: string, dim: number, baseUrl?: string | null): string {
  const base = `${adapter}:${model}:${dim}`;
  return adapter === "openai" && baseUrl ? `${base}@${endpointKey(baseUrl)}` : base;
}

/**
 * Check one batch's answer against the contract and return it unit-normalized.
 * `dim` null takes the first vector's length (an endpoint whose size was not
 * configured); every vector must then match it. Every element must be a finite
 * JS number (never `null`, a string or a boolean, which `Number()` would
 * coerce), and the norm is taken with max-abs scaling, so `1e200` neither
 * overflows to Infinity nor normalizes to zero; an all-zero vector is refused.
 */
export function checkedVectors(raw: unknown, count: number, dim: number | null): number[][] {
  if (!Array.isArray(raw) || raw.length !== count) throw new EmbedderError("bad_response");
  const first = raw[0] as unknown;
  const size = dim ?? (Array.isArray(first) || first instanceof Float32Array || first instanceof Float64Array ? first.length : 0);
  if (size <= 0) throw new EmbedderError("bad_response");
  return raw.map((v) => {
    if (!Array.isArray(v) && !(v instanceof Float32Array) && !(v instanceof Float64Array)) {
      throw new EmbedderError("bad_response");
    }
    if (v.length !== size) throw new EmbedderError("dimension_mismatch");
    const out = new Array<number>(size);
    let maxAbs = 0;
    for (let i = 0; i < size; i++) {
      const x: unknown = v[i];
      if (typeof x !== "number" || !Number.isFinite(x)) throw new EmbedderError("bad_response");
      out[i] = x;
      const a = Math.abs(x);
      if (a > maxAbs) maxAbs = a;
    }
    // A zero vector has no direction: it would match nothing and everything.
    if (maxAbs === 0) throw new EmbedderError("bad_response");
    let sum = 0;
    for (let i = 0; i < size; i++) {
      const y = out[i] / maxAbs;
      sum += y * y;
    }
    // The norm is maxAbs * sqrt(sum), but it is never formed: near MAX_VALUE that
    // product overflows. Dividing by each factor in turn stays in range.
    const scale = Math.sqrt(sum);
    for (let i = 0; i < size; i++) out[i] = out[i] / maxAbs / scale;
    return out;
  });
}
