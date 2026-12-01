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
  embed(texts: string[]): Promise<number[][]>;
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

/** The fingerprint a vector is stored under: `<adapter>:<model>:<dim>`. */
export function fingerprintOf(adapter: EmbedderAdapter, model: string, dim: number): string {
  return `${adapter}:${model}:${dim}`;
}

/**
 * Check one batch's answer against the contract and return it unit-normalized.
 * `dim` null takes the first vector's length (an endpoint whose size was not
 * configured); every vector must then match it.
 */
export function checkedVectors(raw: unknown, count: number, dim: number | null): number[][] {
  if (!Array.isArray(raw) || raw.length !== count) throw new EmbedderError("bad_response");
  const size = dim ?? (Array.isArray(raw[0]) ? raw[0].length : 0);
  if (size <= 0) throw new EmbedderError("bad_response");
  return raw.map((v) => {
    if (!Array.isArray(v) && !(v instanceof Float32Array) && !(v instanceof Float64Array)) {
      throw new EmbedderError("bad_response");
    }
    if (v.length !== size) throw new EmbedderError("dimension_mismatch");
    let sum = 0;
    const out = new Array<number>(size);
    for (let i = 0; i < size; i++) {
      const x = Number(v[i]);
      if (!Number.isFinite(x)) throw new EmbedderError("bad_response");
      out[i] = x;
      sum += x * x;
    }
    const norm = Math.sqrt(sum);
    // A zero vector has no direction: it would match nothing and everything.
    if (norm === 0) throw new EmbedderError("bad_response");
    for (let i = 0; i < size; i++) out[i] /= norm;
    return out;
  });
}
